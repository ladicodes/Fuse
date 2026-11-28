import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agentApiKeys, agents } from "../../src/db/schema.js";
import { call, createAgent, createApiKey, createHarness, type Harness, seedTenants } from "../helpers/harness.js";
import { createTestDatabase, type TestDatabase } from "../helpers/test-db.js";

describe("agent API keys (real PostgreSQL)", () => {
  let db: TestDatabase;
  let h: Harness;
  let t: Awaited<ReturnType<typeof seedTenants>>;

  const agentMe = (secret: string) => call(h.app, "GET", "/api/v1/agent/me", { token: secret });

  beforeAll(async () => {
    db = await createTestDatabase();
    h = await createHarness(db, { API_KEY_MAX_ACTIVE_PER_AGENT: "3" });
    t = await seedTenants(h.app);
  });
  afterAll(async () => {
    await h.close();
    await db.drop();
  });

  it("creates a key, shows the secret exactly once and stores only a keyed digest", async () => {
    const response = await call(h.app, "POST", `/api/v1/agents/${t.agentId}/api-keys`, { token: t.owner.token, body: { name: "prod" } });
    expect(response.status).toBe(201);
    expect(response.headers["cache-control"]).toBe("no-store");
    const { apiKey, secret } = response.body.data;
    expect(secret).toMatch(/^fuse_ak_[a-z0-9]{12}_/);
    expect(secret.startsWith(`fuse_ak_${apiKey.keyPrefix as string}_`)).toBe(true);
    expect(apiKey).toMatchObject({ name: "prod", status: "active", expiresAt: null, revokedAt: null });
    expect(apiKey).not.toHaveProperty("keyDigest");

    const list = await call(h.app, "GET", `/api/v1/agents/${t.agentId}/api-keys`, { token: t.owner.token });
    expect(JSON.stringify(list.body)).not.toContain(secret);
    expect(JSON.stringify(list.body)).not.toContain("Digest");

    const [row] = await db.handle.db.select().from(agentApiKeys).where(eq(agentApiKeys.id, apiKey.id));
    expect(row?.keyDigest).toMatch(/^[0-9a-f]{64}$/);
    const everything = await db.handle.sql`SELECT * FROM agent_api_keys`;
    expect(JSON.stringify(everything)).not.toContain(secret.split("_").pop());
    await call(h.app, "DELETE", `/api/v1/agents/${t.agentId}/api-keys/${apiKey.id as string}`, { token: t.owner.token });
  });

  it("authenticates the agent, scoped to itself, and records activity", async () => {
    const key = await createApiKey(h.app, t.owner.token, t.agentId);
    const me = await agentMe(key.secret);
    expect(me.status).toBe(200);
    expect(me.body.data.agent.id).toBe(t.agentId);
    expect(me.body.data.apiKeyId).toBe(key.id);
    const [agentRow] = await db.handle.db.select().from(agents).where(eq(agents.id, t.agentId));
    expect(agentRow?.lastObservedAt).not.toBeNull();
    const [keyRow] = await db.handle.db.select().from(agentApiKeys).where(eq(agentApiKeys.id, key.id));
    expect(keyRow?.lastUsedAt).not.toBeNull();
    await call(h.app, "DELETE", `/api/v1/agents/${t.agentId}/api-keys/${key.id}`, { token: t.owner.token });
  });

  it("cannot use an agent key to administer anything", async () => {
    const key = await createApiKey(h.app, t.owner.token, t.agentId);
    for (const [method, url, body] of [
      ["GET", "/api/v1/auth/me", undefined],
      ["GET", `/api/v1/agents/${t.agentId}`, undefined],
      ["PATCH", `/api/v1/agents/${t.agentId}`, { status: "active" }],
      ["POST", `/api/v1/agents/${t.agentId}/api-keys`, { name: "self-issued" }],
      ["POST", `/api/v1/agents/${t.agentId}/api-keys/${key.id}/rotate`, {}],
      ["DELETE", `/api/v1/agents/${t.agentId}/api-keys/${key.id}`, undefined],
      ["GET", "/api/v1/organizations", undefined],
    ] as const) {
      const response = await call(h.app, method, url, { token: key.secret, ...(body === undefined ? {} : { body }) });
      expect(response.status, `${method} ${url}`).toBe(403);
      expect(response.body.error.code).toBe("WRONG_PRINCIPAL_TYPE");
    }
    await call(h.app, "DELETE", `/api/v1/agents/${t.agentId}/api-keys/${key.id}`, { token: t.owner.token });
  });

  it("rejects unknown, tampered and wrong-pepper keys uniformly", async () => {
    const key = await createApiKey(h.app, t.owner.token, t.agentId);
    const prefix = key.secret.slice(0, "fuse_ak_".length + 13);
    const tampered = `${prefix}${"1".repeat(43)}`;
    for (const candidate of [tampered, "fuse_ak_zzzzzzzzzzzz_1111111111111111111111111111111111111111111", "fuse_ak_garbage"]) {
      const response = await agentMe(candidate);
      expect(response.status).toBe(401);
      expect(response.body.error.code).toBe("INVALID_CREDENTIALS");
    }
    await call(h.app, "DELETE", `/api/v1/agents/${t.agentId}/api-keys/${key.id}`, { token: t.owner.token });
  });

  it("rejects user session tokens on agent endpoints", async () => {
    const response = await agentMe(t.owner.token);
    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe("WRONG_PRINCIPAL_TYPE");
  });

  it("expires keys at their expiry time", async () => {
    const expiresAt = new Date(h.clock.now().getTime() + 3600_000).toISOString();
    const key = await createApiKey(h.app, t.owner.token, t.agentId, { name: "short-lived", expiresAt });
    expect((await agentMe(key.secret)).status).toBe(200);
    h.clock.set(new Date(expiresAt));
    const expired = await agentMe(key.secret);
    expect(expired.status).toBe(401);
    expect(expired.body.error.code).toBe("API_KEY_EXPIRED");
    const list = await call(h.app, "GET", `/api/v1/agents/${t.agentId}/api-keys`, { token: t.owner.token });
    expect(list.body.data.find((k: { id: string }) => k.id === key.id).status).toBe("expired");
  });

  it("rejects expiry timestamps in the past or too close to now", async () => {
    for (const expiresAt of [new Date(h.clock.now().getTime() - 1000).toISOString(), new Date(h.clock.now().getTime() + 10_000).toISOString(), "tomorrow"]) {
      const response = await call(h.app, "POST", `/api/v1/agents/${t.agentId}/api-keys`, { token: t.owner.token, body: { name: "x", expiresAt } });
      expect(response.status).toBe(400);
    }
  });

  it("revokes keys immediately and idempotently", async () => {
    const key = await createApiKey(h.app, t.owner.token, t.agentId);
    const revoke = await call(h.app, "DELETE", `/api/v1/agents/${t.agentId}/api-keys/${key.id}`, { token: t.operator.token });
    expect(revoke.status).toBe(200);
    expect(revoke.body.data).toMatchObject({ status: "revoked", revocationReason: "manual" });
    const response = await agentMe(key.secret);
    expect(response.status).toBe(401);
    expect(response.body.error.code).toBe("API_KEY_REVOKED");
    const again = await call(h.app, "DELETE", `/api/v1/agents/${t.agentId}/api-keys/${key.id}`, { token: t.owner.token });
    expect(again.status).toBe(200);
    expect(again.body.data.revokedAt).toBe(revoke.body.data.revokedAt);
  });

  it("rotates with immediate revocation by default", async () => {
    const key = await createApiKey(h.app, t.owner.token, t.agentId, { name: "rotating" });
    const rotated = await call(h.app, "POST", `/api/v1/agents/${t.agentId}/api-keys/${key.id}/rotate`, { token: t.owner.token, body: {} });
    expect(rotated.status).toBe(201);
    const { apiKey, secret, previous } = rotated.body.data;
    expect(apiKey).toMatchObject({ name: "rotating", status: "active", rotatedFromKeyId: key.id });
    expect(previous).toMatchObject({ id: key.id, status: "revoked", revocationReason: "rotated" });
    expect(secret).not.toBe(key.secret);
    expect((await agentMe(key.secret)).body.error.code).toBe("API_KEY_REVOKED");
    expect((await agentMe(secret)).status).toBe(200);
    // A rotated (revoked) key cannot be rotated again.
    const twice = await call(h.app, "POST", `/api/v1/agents/${t.agentId}/api-keys/${key.id}/rotate`, { token: t.owner.token, body: {} });
    expect(twice.status).toBe(409);
    expect(twice.body.error.code).toBe("API_KEY_NOT_ACTIVE");
    await call(h.app, "DELETE", `/api/v1/agents/${t.agentId}/api-keys/${apiKey.id as string}`, { token: t.owner.token });
  });

  it("rotates with a bounded grace period during which both keys work", async () => {
    const key = await createApiKey(h.app, t.owner.token, t.agentId, { name: "graceful" });
    const rotated = await call(h.app, "POST", `/api/v1/agents/${t.agentId}/api-keys/${key.id}/rotate`, {
      token: t.owner.token,
      body: { gracePeriodSeconds: 600 },
    });
    expect(rotated.status).toBe(201);
    expect(rotated.body.data.previous.status).toBe("active");
    expect((await agentMe(key.secret)).status).toBe(200);
    expect((await agentMe(rotated.body.data.secret)).status).toBe(200);
    // Rotating the old key again during its grace period would fork it into two successors.
    const fork = await call(h.app, "POST", `/api/v1/agents/${t.agentId}/api-keys/${key.id}/rotate`, { token: t.owner.token, body: {} });
    expect(fork.status).toBe(409);
    h.clock.advanceSeconds(601);
    expect((await agentMe(key.secret)).body.error.code).toBe("API_KEY_EXPIRED");
    expect((await agentMe(rotated.body.data.secret)).status).toBe(200);
    await call(h.app, "DELETE", `/api/v1/agents/${t.agentId}/api-keys/${rotated.body.data.apiKey.id as string}`, { token: t.owner.token });
  });

  it("produces exactly one successor under concurrent rotation", async () => {
    const key = await createApiKey(h.app, t.owner.token, t.agentId, { name: "contended" });
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        call(h.app, "POST", `/api/v1/agents/${t.agentId}/api-keys/${key.id}/rotate`, { token: t.owner.token, body: { gracePeriodSeconds: 60 } }),
      ),
    );
    expect(results.filter((result) => result.status === 201)).toHaveLength(1);
    expect(results.filter((result) => result.status === 409)).toHaveLength(4);
    const successors = await db.handle.db.select().from(agentApiKeys).where(eq(agentApiKeys.rotatedFromKeyId, key.id));
    expect(successors).toHaveLength(1);
    await call(h.app, "DELETE", `/api/v1/agents/${t.agentId}/api-keys/${key.id}`, { token: t.owner.token });
    await call(h.app, "DELETE", `/api/v1/agents/${t.agentId}/api-keys/${successors[0]!.id}`, { token: t.owner.token });
  });

  it("restricts issuance and rotation to owners; operators can list and revoke", async () => {
    const create = await call(h.app, "POST", `/api/v1/agents/${t.agentId}/api-keys`, { token: t.operator.token, body: { name: "op" } });
    expect(create.status).toBe(403);
    const key = await createApiKey(h.app, t.owner.token, t.agentId);
    const rotate = await call(h.app, "POST", `/api/v1/agents/${t.agentId}/api-keys/${key.id}/rotate`, { token: t.operator.token, body: {} });
    expect(rotate.status).toBe(403);
    expect((await call(h.app, "GET", `/api/v1/agents/${t.agentId}/api-keys`, { token: t.operator.token })).status).toBe(200);
    expect((await call(h.app, "DELETE", `/api/v1/agents/${t.agentId}/api-keys/${key.id}`, { token: t.operator.token })).status).toBe(200);
  });

  it("prevents cross-organization and cross-agent key management", async () => {
    const key = await createApiKey(h.app, t.owner.token, t.agentId);
    const otherAgent = await createAgent(h.app, t.owner.token, t.orgId, "key-confusion");
    // keyId of agent A addressed under agent B
    const confused = await call(h.app, "DELETE", `/api/v1/agents/${otherAgent}/api-keys/${key.id}`, { token: t.owner.token });
    expect(confused.status).toBe(404);
    // outsider cannot revoke, rotate or list
    for (const [method, url] of [
      ["DELETE", `/api/v1/agents/${t.agentId}/api-keys/${key.id}`],
      ["POST", `/api/v1/agents/${t.agentId}/api-keys/${key.id}/rotate`],
      ["GET", `/api/v1/agents/${t.agentId}/api-keys`],
    ] as const) {
      const response = await call(h.app, method, url, { token: t.outsider.token, ...(method === "POST" ? { body: {} } : {}) });
      expect(response.status, `${method} ${url}`).toBe(404);
    }
    expect((await agentMe(key.secret)).status).toBe(200);
    await call(h.app, "DELETE", `/api/v1/agents/${t.agentId}/api-keys/${key.id}`, { token: t.owner.token });
  });

  it("caps active keys per agent, including under concurrent creation", async () => {
    const agentId = await createAgent(h.app, t.owner.token, t.orgId, "capped");
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) => call(h.app, "POST", `/api/v1/agents/${agentId}/api-keys`, { token: t.owner.token, body: { name: `k${String(i)}` } })),
    );
    expect(results.filter((result) => result.status === 201)).toHaveLength(3);
    const rejected = results.filter((result) => result.status === 409);
    expect(rejected).toHaveLength(3);
    expect(rejected.every((result) => result.body.error.code === "API_KEY_LIMIT_REACHED")).toBe(true);
    // Revoking one frees a slot.
    const first = results.find((result) => result.status === 201)!.body.data.apiKey.id as string;
    await call(h.app, "DELETE", `/api/v1/agents/${agentId}/api-keys/${first}`, { token: t.owner.token });
    expect((await call(h.app, "POST", `/api/v1/agents/${agentId}/api-keys`, { token: t.owner.token, body: { name: "again" } })).status).toBe(201);
  });

  it("stops API access for a disabled agent without touching its keys, and refuses new keys", async () => {
    const agentId = await createAgent(h.app, t.owner.token, t.orgId, "to-disable");
    const key = await createApiKey(h.app, t.owner.token, agentId);
    await call(h.app, "PATCH", `/api/v1/agents/${agentId}`, { token: t.operator.token, body: { status: "disabled" } });
    const response = await agentMe(key.secret);
    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe("AGENT_DISABLED");
    const issue = await call(h.app, "POST", `/api/v1/agents/${agentId}/api-keys`, { token: t.owner.token, body: { name: "x" } });
    expect(issue.status).toBe(409);
    await call(h.app, "PATCH", `/api/v1/agents/${agentId}`, { token: t.owner.token, body: { status: "active" } });
    expect((await agentMe(key.secret)).status).toBe(200);
  });

  it("audits key lifecycle events with prefixes only, never secrets", async () => {
    const key = await createApiKey(h.app, t.owner.token, t.agentId, { name: "audited" });
    const rotated = await call(h.app, "POST", `/api/v1/agents/${t.agentId}/api-keys/${key.id}/rotate`, { token: t.owner.token, body: {} });
    const audit = await call(h.app, "GET", `/api/v1/organizations/${t.orgId}/audit-events?limit=100`, { token: t.owner.token });
    const serialized = JSON.stringify(audit.body);
    expect(serialized).not.toContain(key.secret);
    expect(serialized).not.toContain(rotated.body.data.secret);
    const actions = audit.body.data.map((event: { action: string }) => event.action);
    expect(actions).toEqual(expect.arrayContaining(["api_key.created", "api_key.rotated", "api_key.revoked"]));
    await call(h.app, "DELETE", `/api/v1/agents/${t.agentId}/api-keys/${rotated.body.data.apiKey.id as string}`, { token: t.owner.token });
  });
});
