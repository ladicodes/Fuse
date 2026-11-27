import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { call, createAgent, createHarness, type Harness, seedTenants, signIn } from "../helpers/harness.js";
import { createTestDatabase, type TestDatabase } from "../helpers/test-db.js";
import { createTestWallet, type TestWallet } from "../helpers/wallet.js";

describe("agent registry (real PostgreSQL)", () => {
  let db: TestDatabase;
  let h: Harness;
  let t: Awaited<ReturnType<typeof seedTenants>>;

  beforeAll(async () => {
    db = await createTestDatabase();
    h = await createHarness(db);
    t = await seedTenants(h.app);
  });
  afterAll(async () => {
    await h.close();
    await db.drop();
  });

  async function bindSignerKey(token: string, agentId: string, signer: TestWallet) {
    const challenge = await call(h.app, "POST", `/api/v1/agents/${agentId}/signer-key/challenge`, {
      token,
      body: { publicKey: signer.address },
    });
    if (challenge.status !== 201) return challenge;
    return call(h.app, "POST", `/api/v1/agents/${agentId}/signer-key/verify`, {
      token,
      body: { challengeId: challenge.body.data.challengeId, signature: await signer.signMessage(challenge.body.data.message) },
    });
  }

  it("registers an agent with no public key and no on-chain authority", async () => {
    const response = await call(h.app, "POST", "/api/v1/agents", {
      token: t.owner.token,
      body: { organizationId: t.orgId, name: "pricing-bot", description: "Buys market data", metadata: { team: "quant", tier: 2 } },
    });
    expect(response.status).toBe(201);
    expect(response.body.data).toMatchObject({
      organizationId: t.orgId,
      name: "pricing-bot",
      description: "Buys market data",
      publicKey: null,
      status: "active",
      metadata: { team: "quant", tier: 2 },
      onChainAuthority: "not_delegated",
      lastObservedAt: null,
    });
  });

  it("lets operators register agents but not in other organizations", async () => {
    const own = await call(h.app, "POST", "/api/v1/agents", { token: t.operator.token, body: { organizationId: t.orgId, name: "op-agent" } });
    expect(own.status).toBe(201);
    const foreign = await call(h.app, "POST", "/api/v1/agents", {
      token: t.operator.token,
      body: { organizationId: t.outsiderOrgId, name: "intruder" },
    });
    expect(foreign.status).toBe(404);
  });

  it("enforces case-insensitive unique names per organization", async () => {
    await createAgent(h.app, t.owner.token, t.orgId, "Unique-Name");
    const duplicate = await call(h.app, "POST", "/api/v1/agents", { token: t.owner.token, body: { organizationId: t.orgId, name: "unique-name" } });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error.code).toBe("AGENT_NAME_TAKEN");
    // Same name in another tenant is independent.
    await createAgent(h.app, t.outsider.token, t.outsiderOrgId, "Unique-Name");
  });

  it("validates agent input including bounded metadata", async () => {
    const cases = [
      { organizationId: t.orgId, name: "" },
      { organizationId: t.orgId, name: "ok", description: "x".repeat(1001) },
      { organizationId: t.orgId, name: "ok", metadata: { "bad key!": 1 } },
      { organizationId: t.orgId, name: "ok", metadata: { nested: { a: 1 } } },
      { organizationId: t.orgId, name: "ok", metadata: Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`k${String(i)}`, i])) },
      { organizationId: "not-a-uuid", name: "ok" },
    ];
    for (const body of cases) {
      const response = await call(h.app, "POST", "/api/v1/agents", { token: t.owner.token, body });
      expect(response.status, JSON.stringify(body).slice(0, 80)).toBe(400);
    }
  });

  it("lists agents with keyset pagination and status filtering", async () => {
    const owner = await signIn(h.app);
    const orgResponse = await call(h.app, "POST", "/api/v1/organizations", { token: owner.token, body: { name: "Paging Co" } });
    const orgId = orgResponse.body.data.id as string;
    const ids: string[] = [];
    for (let i = 0; i < 5; i += 1) ids.push(await createAgent(h.app, owner.token, orgId, `agent-${String(i)}`));
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const query: string = `/api/v1/agents?organizationId=${orgId}&limit=2${cursor === null ? "" : `&cursor=${cursor}`}`;
      const page = await call(h.app, "GET", query, { token: owner.token });
      expect(page.status).toBe(200);
      seen.push(...page.body.data.map((agent: { id: string }) => agent.id));
      cursor = page.body.meta.nextCursor;
    } while (cursor !== null);
    expect(seen).toEqual([...ids].reverse());

    await call(h.app, "PATCH", `/api/v1/agents/${ids[0]!}`, { token: owner.token, body: { status: "disabled" } });
    const disabled = await call(h.app, "GET", `/api/v1/agents?organizationId=${orgId}&status=disabled`, { token: owner.token });
    expect(disabled.body.data.map((agent: { id: string }) => agent.id)).toEqual([ids[0]]);
  });

  it("isolates agents across organizations on every endpoint", async () => {
    const outsiderAgent = t.outsiderAgentId;
    const signer = await createTestWallet();
    const attempts = [
      call(h.app, "GET", `/api/v1/agents/${outsiderAgent}`, { token: t.owner.token }),
      call(h.app, "PATCH", `/api/v1/agents/${outsiderAgent}`, { token: t.owner.token, body: { name: "hijacked" } }),
      call(h.app, "GET", `/api/v1/agents?organizationId=${t.outsiderOrgId}`, { token: t.owner.token }),
      call(h.app, "POST", `/api/v1/agents/${outsiderAgent}/signer-key/challenge`, { token: t.owner.token, body: { publicKey: signer.address } }),
      call(h.app, "GET", `/api/v1/agents/${outsiderAgent}/api-keys`, { token: t.owner.token }),
      call(h.app, "POST", `/api/v1/agents/${outsiderAgent}/api-keys`, { token: t.owner.token, body: { name: "steal" } }),
    ];
    for (const response of await Promise.all(attempts)) {
      expect(response.status).toBe(404);
      expect(response.body.error.code).toBe("NOT_FOUND");
    }
    const unchanged = await call(h.app, "GET", `/api/v1/agents/${outsiderAgent}`, { token: t.outsider.token });
    expect(unchanged.body.data.name).toBe("outsider-agent");
  });

  it("updates agent metadata and requires at least one field", async () => {
    const agentId = await createAgent(h.app, t.owner.token, t.orgId, "patch-me");
    const updated = await call(h.app, "PATCH", `/api/v1/agents/${agentId}`, {
      token: t.operator.token,
      body: { description: "updated", metadata: { env: "staging" } },
    });
    expect(updated.status).toBe(200);
    expect(updated.body.data).toMatchObject({ description: "updated", metadata: { env: "staging" } });
    expect(new Date(updated.body.data.updatedAt).getTime()).toBeGreaterThanOrEqual(new Date(updated.body.data.createdAt).getTime());
    const empty = await call(h.app, "PATCH", `/api/v1/agents/${agentId}`, { token: t.owner.token, body: {} });
    expect(empty.status).toBe(400);
  });

  it("lets operators disable an agent but only owners re-enable it", async () => {
    const agentId = await createAgent(h.app, t.owner.token, t.orgId, "containment");
    const disabled = await call(h.app, "PATCH", `/api/v1/agents/${agentId}`, { token: t.operator.token, body: { status: "disabled" } });
    expect(disabled.status).toBe(200);
    expect(disabled.body.data.status).toBe("disabled");
    const operatorEnable = await call(h.app, "PATCH", `/api/v1/agents/${agentId}`, { token: t.operator.token, body: { status: "active" } });
    expect(operatorEnable.status).toBe(403);
    const ownerEnable = await call(h.app, "PATCH", `/api/v1/agents/${agentId}`, { token: t.owner.token, body: { status: "active" } });
    expect(ownerEnable.body.data.status).toBe("active");
  });

  describe("delegated signer key association (proof of possession)", () => {
    it("binds a public key only after the key signs the challenge", async () => {
      const agentId = await createAgent(h.app, t.owner.token, t.orgId, "signer-agent");
      const signer = await createTestWallet();
      const challenge = await call(h.app, "POST", `/api/v1/agents/${agentId}/signer-key/challenge`, {
        token: t.owner.token,
        body: { publicKey: signer.address },
      });
      expect(challenge.status).toBe(201);
      expect(challenge.body.data.message).toContain(`urn:fuse:agent:${agentId}`);
      expect(challenge.body.data.message).toContain("does not grant spending authority");

      const forged = await call(h.app, "POST", `/api/v1/agents/${agentId}/signer-key/verify`, {
        token: t.owner.token,
        body: { challengeId: challenge.body.data.challengeId, signature: await t.owner.wallet.signMessage(challenge.body.data.message) },
      });
      expect(forged.body.error.code).toBe("INVALID_SIGNATURE");

      const bound = await bindSignerKey(t.owner.token, agentId, signer);
      expect(bound.status).toBe(200);
      expect(bound.body.data).toMatchObject({ publicKey: signer.address, onChainAuthority: "not_delegated" });
      expect(bound.body.data.publicKeyVerifiedAt).toEqual(expect.any(String));
    });

    it("restricts key binding to owners", async () => {
      const agentId = await createAgent(h.app, t.owner.token, t.orgId, "owner-only-binding");
      const response = await bindSignerKey(t.operator.token, agentId, await createTestWallet());
      expect(response.status).toBe(403);
    });

    it("rejects a key already bound to another agent", async () => {
      const signer = await createTestWallet();
      const first = await createAgent(h.app, t.owner.token, t.orgId, "first-holder");
      const second = await createAgent(h.app, t.owner.token, t.orgId, "second-holder");
      expect((await bindSignerKey(t.owner.token, first, signer)).status).toBe(200);
      const conflict = await bindSignerKey(t.owner.token, second, signer);
      expect(conflict.status).toBe(409);
      expect(conflict.body.error.code).toBe("PUBLIC_KEY_IN_USE");
      // Not even another tenant can claim it.
      const foreign = await bindSignerKey(t.outsider.token, t.outsiderAgentId, signer);
      expect(foreign.body.error.code).toBe("PUBLIC_KEY_IN_USE");
    });

    it("keeps human wallets and agent signer keys disjoint", async () => {
      const agentId = await createAgent(h.app, t.owner.token, t.orgId, "disjoint-agent");
      // An owner's own wallet must never become an agent key (agent would hold human authority).
      const ownWallet = await bindSignerKey(t.owner.token, agentId, t.owner.wallet);
      expect(ownWallet.status).toBe(409);
      expect(ownWallet.body.error.code).toBe("PUBLIC_KEY_IN_USE");

      // And an agent key can never be used to sign in as a human.
      const signer = await createTestWallet();
      expect((await bindSignerKey(t.owner.token, agentId, signer)).status).toBe(200);
      const signInAttempt = await call(h.app, "POST", "/api/v1/auth/wallet/challenge", { body: { address: signer.address } });
      expect(signInAttempt.status).toBe(409);
      expect(signInAttempt.body.error.code).toBe("PUBLIC_KEY_IN_USE");
    });

    it("rejects a challenge issued for one agent being completed on another", async () => {
      const a = await createAgent(h.app, t.owner.token, t.orgId, "agent-a-swap");
      const b = await createAgent(h.app, t.owner.token, t.orgId, "agent-b-swap");
      const signer = await createTestWallet();
      const challenge = await call(h.app, "POST", `/api/v1/agents/${a}/signer-key/challenge`, { token: t.owner.token, body: { publicKey: signer.address } });
      const response = await call(h.app, "POST", `/api/v1/agents/${b}/signer-key/verify`, {
        token: t.owner.token,
        body: { challengeId: challenge.body.data.challengeId, signature: await signer.signMessage(challenge.body.data.message) },
      });
      expect(response.status).toBe(401);
      const agentB = await call(h.app, "GET", `/api/v1/agents/${b}`, { token: t.owner.token });
      expect(agentB.body.data.publicKey).toBeNull();
    });

    it("re-authorizes at verify time: a demoted owner cannot complete a binding", async () => {
      const coOwner = await signIn(h.app);
      await call(h.app, "POST", `/api/v1/organizations/${t.orgId}/members`, {
        token: t.owner.token,
        body: { walletAddress: coOwner.wallet.address, role: "owner" },
      });
      const agentId = await createAgent(h.app, t.owner.token, t.orgId, "reauth-agent");
      const signer = await createTestWallet();
      const challenge = await call(h.app, "POST", `/api/v1/agents/${agentId}/signer-key/challenge`, {
        token: coOwner.token,
        body: { publicKey: signer.address },
      });
      expect(challenge.status).toBe(201);
      await call(h.app, "PATCH", `/api/v1/organizations/${t.orgId}/members/${coOwner.userId}`, { token: t.owner.token, body: { role: "operator" } });
      const response = await call(h.app, "POST", `/api/v1/agents/${agentId}/signer-key/verify`, {
        token: coOwner.token,
        body: { challengeId: challenge.body.data.challengeId, signature: await signer.signMessage(challenge.body.data.message) },
      });
      expect(response.status).toBe(403);
    });
  });
});
