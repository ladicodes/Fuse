import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { call, createApiKey, createHarness, type Harness, seedTenants } from "../helpers/harness.js";
import { createTestDatabase, type TestDatabase } from "../helpers/test-db.js";

/**
 * End-to-end leak test: run real flows (sign-in, key issuance, rotation, use, misuse) with
 * info-level logging captured, then assert no bearer secret appears in any log line or in
 * any database column outside the digests.
 */
describe("secret redaction across logs and storage (real PostgreSQL)", () => {
  let db: TestDatabase;
  let h: Harness;

  beforeAll(async () => {
    db = await createTestDatabase();
    h = await createHarness(db);
  });
  afterAll(async () => {
    await h.close();
    await db.drop();
  });

  it("never writes API keys or session tokens to logs or plaintext columns", async () => {
    const t = await seedTenants(h.app);
    const key = await createApiKey(h.app, t.owner.token, t.agentId);
    const rotated = await call(h.app, "POST", `/api/v1/agents/${t.agentId}/api-keys/${key.id}/rotate`, { token: t.owner.token, body: {} });
    const newSecret = rotated.body.data.secret as string;

    // Normal use, misuse (secret in query string and wrong endpoints), and failures.
    await call(h.app, "GET", "/api/v1/agent/me", { token: newSecret });
    await call(h.app, "GET", `/api/v1/agent/me?api_key=${newSecret}`);
    await call(h.app, "GET", `/api/v1/auth/me?token=${t.owner.token}`);
    await call(h.app, "GET", "/api/v1/auth/me", { token: newSecret });
    await call(h.app, "GET", "/api/v1/agent/me", { token: key.secret });
    await call(h.app, "POST", "/api/v1/organizations", { token: t.owner.token, body: { name: newSecret.slice(0, 90) } });

    const logs = h.logs.text();
    expect(h.logs.lines.length).toBeGreaterThan(20);
    for (const secret of [key.secret, newSecret, t.owner.token, t.operator.token, t.outsider.token]) {
      expect(logs).not.toContain(secret);
      // The random part alone must not appear either.
      expect(logs).not.toContain(secret.slice(-30));
    }
    expect(logs).toContain("fuse_ak_[REDACTED]");
    expect(logs).not.toMatch(/"authorization"/i);

    const keys = await db.handle.sql`SELECT row_to_json(k)::text AS row FROM agent_api_keys k`;
    const sessions = await db.handle.sql`SELECT row_to_json(s)::text AS row FROM user_sessions s`;
    // Includes the organization.created event whose name contained a pasted secret: audit
    // metadata redaction must have scrubbed it.
    const audit = await db.handle.sql`SELECT row_to_json(a)::text AS row FROM audit_events a`;
    const stored = [...keys, ...sessions, ...audit].map((row) => String(row["row"])).join("\n");
    expect(stored).toContain("fuse_ak_[REDACTED]");
    for (const secret of [key.secret, newSecret, t.owner.token]) {
      expect(stored).not.toContain(secret.slice(-30));
    }
  });
});
