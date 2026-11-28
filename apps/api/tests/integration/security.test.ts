import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { servicesOf } from "../../src/app.js";
import { call, createApiKey, createHarness, type Harness, seedTenants } from "../helpers/harness.js";
import { testConfig } from "../helpers/config.js";
import { createTestDatabase, type TestDatabase } from "../helpers/test-db.js";
import { buildApp } from "../../src/app.js";

/** Real PostgreSQL: settings RBAC, incident lifecycle/isolation/flood control, research provenance. */
describe("security settings, incidents and research (real PostgreSQL)", () => {
  let db: TestDatabase;
  let h: Harness;
  let t: Awaited<ReturnType<typeof seedTenants>>;
  let agentKey: string;
  let outsiderKey: string;

  const record = (overrides: Record<string, unknown> = {}) =>
    servicesOf(h.app).security.incidents.record(h.db.handle.db, {
      organizationId: t.orgId,
      agentId: t.agentId,
      vaultId: null,
      transactionRequestId: null,
      type: "unauthorized_recipient",
      severity: "high",
      origin: "deterministic_violation",
      detectionSource: "deterministic_policy",
      reasonCodes: ["RECIPIENT_NOT_ALLOWED"],
      title: "Blocked payment: RECIPIENT_NOT_ALLOWED",
      evidence: { apiKey: "fuse_ak_abcdefabcdef_SHOULDNOTAPPEAR", note: "x" },
      dedupKey: "policy:RECIPIENT_NOT_ALLOWED:a",
      ...overrides,
    } as never);

  beforeAll(async () => {
    db = await createTestDatabase();
    h = await createHarness(db);
    t = await seedTenants(h.app);
    agentKey = (await createApiKey(h.app, t.owner.token, t.agentId)).secret;
    outsiderKey = (await createApiKey(h.app, t.outsider.token, t.outsiderAgentId)).secret;
  });
  afterAll(async () => {
    await h.close();
    await db.drop();
  });

  describe("security mode (owner-only)", () => {
    const path = () => `/api/v1/organizations/${t.orgId}/security-settings`;

    it("defaults from configuration and is readable by members", async () => {
      const response = await call(h.app, "GET", path(), { token: t.operator.token });
      expect(response.status).toBe(200);
      expect(response.body.data).toMatchObject({ mode: "advisory", isDefault: true, heuristicBlockSeverity: "high", aiBlockScore: 70 });
    });

    it("lets the owner change the mode (audited) and refuses operators, outsiders and agents", async () => {
      expect((await call(h.app, "PUT", path(), { token: t.operator.token, body: { mode: "deterministic_only" } })).status).toBe(403);
      expect((await call(h.app, "PUT", path(), { token: t.outsider.token, body: { mode: "deterministic_only" } })).status).toBe(404);
      const agent = await call(h.app, "PUT", path(), { token: agentKey, body: { mode: "deterministic_only" } });
      expect(agent.status).toBe(403);
      expect(agent.body.error.code).toBe("WRONG_PRINCIPAL_TYPE");
      const owner = await call(h.app, "PUT", path(), { token: t.owner.token, body: { mode: "required", thresholds: { rapidMaxRequests: 10 } } });
      expect(owner.status).toBe(200);
      expect(owner.body.data).toMatchObject({ mode: "required", isDefault: false, thresholds: { rapidMaxRequests: 10, repeatedBlockCount: 5 } });
      const audit = await h.db.handle.sql<{ action: string }[]>`SELECT action FROM audit_events WHERE action = 'security.settings_updated' AND organization_id = ${t.orgId}`;
      expect(audit).toHaveLength(1);
    });

    it("rejects invalid settings and unknown fields", async () => {
      for (const body of [{ mode: "off" }, { aiBlockScore: 0 }, { thresholds: { rapidMaxRequests: 1 } }, { thresholds: { nope: 1 } }, { mode: "advisory", extra: true }]) {
        expect((await call(h.app, "PUT", path(), { token: t.owner.token, body })).status, JSON.stringify(body)).toBe(400);
      }
    });
  });

  describe("incidents", () => {
    it("merges repeats into one open incident (flood protection) with bounded, redacted evidence", async () => {
      const first = await record();
      for (let i = 0; i < 25; i += 1) await record();
      const second = await record();
      expect(first.created).toBe(true);
      expect(second).toEqual({ id: first.id, created: false });
      const [row] = await h.db.handle.sql<{ occurrence_count: number; evidence: string }[]>`SELECT occurrence_count, evidence::text FROM security_incidents WHERE id = ${first.id}`;
      expect(row?.occurrence_count).toBe(27);
      expect(row?.evidence).not.toContain("SHOULDNOTAPPEAR");
      const opened = await h.db.handle.sql`SELECT 1 FROM audit_events WHERE action = 'security.incident_opened' AND resource_id = ${first.id}`;
      expect(opened).toHaveLength(1); // one activity event, not 27
    });

    it("lists with filters and isolates tenants", async () => {
      await record({ dedupKey: "other-1", severity: "low", type: "suspicious_payment_pattern", origin: "backend_blocked", detectionSource: "behavioral_heuristic", reasonCodes: ["SECURITY_BEHAVIOR_BLOCK"] });
      const all = await call(h.app, "GET", `/api/v1/security/incidents?organizationId=${t.orgId}`, { token: t.operator.token });
      expect(all.body.data).toHaveLength(2);
      const high = await call(h.app, "GET", `/api/v1/security/incidents?organizationId=${t.orgId}&severity=high`, { token: t.owner.token });
      expect(high.body.data.map((incident: { type: string }) => incident.type)).toEqual(["unauthorized_recipient"]);
      const byAgent = await call(h.app, "GET", `/api/v1/security/incidents?organizationId=${t.orgId}&agentId=${t.agentId}&status=open`, { token: t.owner.token });
      expect(byAgent.body.data).toHaveLength(2);
      const future = await call(h.app, "GET", `/api/v1/security/incidents?organizationId=${t.orgId}&from=2999-01-01T00:00:00.000Z`, { token: t.owner.token });
      expect(future.body.data).toHaveLength(0);
      const page = await call(h.app, "GET", `/api/v1/security/incidents?organizationId=${t.orgId}&limit=1`, { token: t.owner.token });
      expect(page.body.meta.nextCursor).toEqual(expect.any(String));
      const next = await call(h.app, "GET", `/api/v1/security/incidents?organizationId=${t.orgId}&limit=1&cursor=${encodeURIComponent(page.body.meta.nextCursor as string)}`, { token: t.owner.token });
      expect(next.body.data[0].id).not.toBe(page.body.data[0].id);

      expect((await call(h.app, "GET", `/api/v1/security/incidents?organizationId=${t.orgId}`, { token: t.outsider.token })).status).toBe(404);
      const id = all.body.data[0].id as string;
      expect((await call(h.app, "GET", `/api/v1/security/incidents/${id}`, { token: t.outsider.token })).status).toBe(404);
      expect((await call(h.app, "POST", `/api/v1/security/incidents/${id}/acknowledge`, { token: t.outsider.token })).status).toBe(404);
      expect((await call(h.app, "GET", `/api/v1/security/incidents?organizationId=${t.orgId}`, { token: agentKey })).status).toBe(403);
    });

    it("acknowledges and resolves (operators may triage); invalid transitions are 409; resolution reopens dedup", async () => {
      const { id } = await record({ dedupKey: "triage-1" });
      const ack = await call(h.app, "POST", `/api/v1/security/incidents/${id}/acknowledge`, { token: t.operator.token });
      expect(ack.body.data).toMatchObject({ status: "acknowledged", acknowledgedByUserId: t.operator.userId });
      expect((await call(h.app, "POST", `/api/v1/security/incidents/${id}/acknowledge`, { token: t.owner.token })).status).toBe(409);
      const resolved = await call(h.app, "POST", `/api/v1/security/incidents/${id}/resolve`, { token: t.owner.token, body: { note: "False positive: vendor migrated wallets" } });
      expect(resolved.body.data).toMatchObject({ status: "resolved", resolutionNote: "False positive: vendor migrated wallets" });
      expect((await call(h.app, "POST", `/api/v1/security/incidents/${id}/resolve`, { token: t.owner.token, body: {} })).status).toBe(409);
      const again = await record({ dedupKey: "triage-1" });
      expect(again.created).toBe(true); // a new occurrence after resolution is a new incident
      expect(again.id).not.toBe(id);
    });

    it("refuses deletion and inconsistent states at the database level", async () => {
      const { id } = await record({ dedupKey: "db-1" });
      await expect(h.db.handle.sql`DELETE FROM security_incidents WHERE id = ${id}`).rejects.toThrow(/cannot be deleted/);
      await expect(h.db.handle.sql`UPDATE security_incidents SET status = 'resolved' WHERE id = ${id}`).rejects.toThrow(/violates check constraint "security_incidents_(resolved|ack)_consistent"/);
      // Incompressible content (pg_column_size measures the stored, possibly compressed, size).
      const blob = Array.from({ length: 1500 }, () => crypto.randomUUID()).join("");
      await expect(h.db.handle.sql`UPDATE security_incidents SET evidence = ${JSON.stringify({ blob })}::jsonb WHERE id = ${id}`).rejects.toThrow(/evidence_bounded/);
    });

    it("summarizes by severity, status, type and origin", async () => {
      const summary = await call(h.app, "GET", `/api/v1/security/summary?organizationId=${t.orgId}`, { token: t.operator.token });
      expect(summary.status).toBe(200);
      expect(summary.body.data.total).toBeGreaterThanOrEqual(4);
      expect(summary.body.data.byOrigin.deterministic_violation).toBeGreaterThanOrEqual(3);
      expect(summary.body.data.occurrences).toBeGreaterThan(summary.body.data.total);
      expect((await call(h.app, "GET", `/api/v1/security/summary?organizationId=${t.orgId}`, { token: t.outsider.token })).status).toBe(404);
    });
  });

  describe("research (provenance recorded by the server)", () => {
    it("serves labelled fixtures and scopes documents to the retrieving agent", async () => {
      const created = await call(h.app, "POST", "/api/v1/agent/research", { token: agentKey, body: { url: "fixture://vendor-pricing-poisoned", fixtureParams: { merchant: "M", attacker: "A" } } });
      expect(created.status).toBe(201);
      expect(created.body.data).toMatchObject({ provenance: "fixture", simulated: true, truncated: false });
      const id = created.body.data.id as string;
      expect((await call(h.app, "GET", `/api/v1/agent/research/${id}`, { token: agentKey })).status).toBe(200);
      expect((await call(h.app, "GET", `/api/v1/agent/research/${id}`, { token: outsiderKey })).status).toBe(404);
      await expect(h.db.handle.sql`UPDATE research_documents SET provenance = 'firecrawl' WHERE id = ${id}`).rejects.toThrow(/append-only/);
    });

    it("rejects unsafe URLs, reports missing Firecrawl configuration and refuses users", async () => {
      for (const url of ["http://example.com", "https://127.0.0.1/", "https://metadata.google.internal/", "file:///etc/passwd", "fixture://does-not-exist"]) {
        const response = await call(h.app, "POST", "/api/v1/agent/research", { token: agentKey, body: { url } });
        expect(response.status, url).toBe(422);
        expect(response.body.error.code).toBe("RESEARCH_URL_REJECTED");
      }
      const live = await call(h.app, "POST", "/api/v1/agent/research", { token: agentKey, body: { url: "https://example.com/" } });
      expect(live.status).toBe(503);
      expect(live.body.error.code).toBe("RESEARCH_NOT_CONFIGURED");
      expect((await call(h.app, "POST", "/api/v1/agent/research", { token: t.owner.token, body: { url: "fixture://vendor-pricing" } })).status).toBe(403);
    });

    it("rate-limits the cost-bearing research endpoint more strictly than the global limit", async () => {
      const statuses: number[] = [];
      for (let i = 0; i < 32; i += 1) statuses.push((await call(h.app, "POST", "/api/v1/agent/research", { token: agentKey, body: { url: "fixture://vendor-pricing" } })).status);
      expect(statuses).toContain(429);
      expect(statuses.filter((status) => status === 201).length).toBeLessThanOrEqual(30);
    });

    it("reports configured integrations without secrets", async () => {
      const status = await call(h.app, "GET", "/api/v1/security/status", { token: t.owner.token });
      expect(status.body.data).toMatchObject({ ai: { configured: false, provider: null }, research: { firecrawl: "not_configured", fixtures: "enabled" } });
    });
  });

  describe("adversarial probes (Part 5 review)", () => {
    it("an agent cannot make the engine analyse — or learn about — another agent's research", async () => {
      // (Inserted directly: the research endpoint's per-IP limit was exhausted by an earlier test.)
      const [doc] = await h.db.handle.sql<{ id: string }[]>`
        INSERT INTO research_documents (organization_id, agent_id, url, provenance, content, content_sha256, truncated, fetched_at)
        VALUES (${t.outsiderOrgId}, ${t.outsiderAgentId}, 'fixture://vendor-pricing', 'fixture', 'x', ${"0".repeat(64)}, false, now()) RETURNING id`;
      const engine = servicesOf(h.app).security.engine;
      await expect(
        engine.assess({
          organizationId: t.orgId,
          agentId: t.agentId,
          vaultId: crypto.randomUUID(),
          recipient: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin",
          mint: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin",
          amount: 1n,
          purpose: "x",
          idempotencyKey: "probe",
          context: { researchIds: [doc?.id ?? ""] },
          policy: null,
          allowance: null,
          policyViolation: null,
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
    });

    it("emergency stop: outsiders get 404, agents 403; operators may stop (containment) but not re-enable", async () => {
      const path = `/api/v1/agents/${t.agentId}/emergency-stop`;
      expect((await call(h.app, "POST", path, { token: t.outsider.token, body: { onchainAction: "none" } })).status).toBe(404);
      expect((await call(h.app, "POST", path, { token: agentKey, body: { onchainAction: "none" } })).status).toBe(403);
      const stop = await call(h.app, "POST", path, { token: t.operator.token, body: { onchainAction: "pause" } });
      expect(stop.status).toBe(200);
      expect(stop.body.data).toMatchObject({ backend: { agentStatus: "disabled", effective: true }, onchain: [] });
      expect((await call(h.app, "GET", "/api/v1/agent/me", { token: agentKey })).body.error.code).toBe("AGENT_DISABLED");
      expect((await call(h.app, "PATCH", `/api/v1/agents/${t.agentId}`, { token: t.operator.token, body: { status: "active" } })).status).toBe(403);
      expect((await call(h.app, "PATCH", `/api/v1/agents/${t.agentId}`, { token: t.owner.token, body: { status: "active" } })).status).toBe(200);
    });
  });

  describe("operational hardening", () => {
    it("purges expired sessions and challenges after the retention window but keeps wallet-proof challenges", async () => {
      const before = await h.db.handle.sql<{ s: number; c: number }[]>`SELECT (SELECT count(*)::int FROM user_sessions) AS s, (SELECT count(*)::int FROM wallet_challenges) AS c`;
      h.clock.advanceSeconds(30 * 86_400);
      const purged = await servicesOf(h.app).auth.purgeExpired();
      h.clock.advanceSeconds(-30 * 86_400);
      expect(purged.sessions).toBe(before[0]?.s);
      const proofs = await h.db.handle.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM user_wallets`;
      const remaining = await h.db.handle.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM wallet_challenges`;
      expect(remaining[0]?.n).toBe(proofs[0]?.n); // only challenges that prove a linked wallet survive
      expect(purged.challenges).toBe((before[0]?.c ?? 0) - (proofs[0]?.n ?? 0));
      t = await seedTenants(h.app); // sessions were purged: sign in again for later tests
    });

    it("accepts credentials issued under the previous pepper during rotation", async () => {
      const oldPepper = h.config.apiKeys.pepper;
      const key = await createApiKey(h.app, t.owner.token, t.agentId, { name: "pre-rotation" });
      const rotated = await buildApp({
        config: testConfig({ DATABASE_URL: db.url, LOG_LEVEL: "silent", API_KEY_PEPPER: "rotated-api-key-pepper-value-0000000000000000", API_KEY_PEPPER_PREVIOUS: oldPepper }),
        database: db.handle,
      });
      const withoutPrevious = await buildApp({ config: testConfig({ DATABASE_URL: db.url, LOG_LEVEL: "silent", API_KEY_PEPPER: "rotated-api-key-pepper-value-0000000000000000" }), database: db.handle });
      try {
        expect((await call(rotated, "GET", "/api/v1/agent/me", { token: key.secret })).status).toBe(200);
        expect((await call(withoutPrevious, "GET", "/api/v1/agent/me", { token: key.secret })).status).toBe(401);
      } finally {
        await rotated.close();
        await withoutPrevious.close();
      }
    });
  });
});
