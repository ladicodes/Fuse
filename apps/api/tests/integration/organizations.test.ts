import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addMember, call, createHarness, createOrganization, type Harness, seedTenants, signIn } from "../helpers/harness.js";
import { createTestDatabase, type TestDatabase } from "../helpers/test-db.js";

describe("organizations, memberships and roles (real PostgreSQL)", () => {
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

  it("creates an organization with the creator as owner and lists only the caller's organizations", async () => {
    const user = await signIn(h.app);
    const created = await call(h.app, "POST", "/api/v1/organizations", { token: user.token, body: { name: "  Fresh Co  " } });
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({ name: "Fresh Co", role: "owner" });
    const list = await call(h.app, "GET", "/api/v1/organizations", { token: user.token });
    expect(list.body.data.map((org: { id: string }) => org.id)).toEqual([created.body.data.id]);
  });

  it("validates organization names", async () => {
    for (const name of ["", "   ", "x".repeat(101)]) {
      const response = await call(h.app, "POST", "/api/v1/organizations", { token: t.owner.token, body: { name } });
      expect(response.status).toBe(400);
    }
  });

  it("returns the caller's role with the organization", async () => {
    const asOwner = await call(h.app, "GET", `/api/v1/organizations/${t.orgId}`, { token: t.owner.token });
    expect(asOwner.body.data.role).toBe("owner");
    const asOperator = await call(h.app, "GET", `/api/v1/organizations/${t.orgId}`, { token: t.operator.token });
    expect(asOperator.body.data.role).toBe("operator");
  });

  it("hides other organizations entirely (404, not 403)", async () => {
    for (const [method, url, body] of [
      ["GET", `/api/v1/organizations/${t.orgId}`, undefined],
      ["PATCH", `/api/v1/organizations/${t.orgId}`, { name: "pwned" }],
      ["GET", `/api/v1/organizations/${t.orgId}/members`, undefined],
      ["POST", `/api/v1/organizations/${t.orgId}/members`, { walletAddress: t.outsider.wallet.address, role: "owner" }],
      ["GET", `/api/v1/organizations/${t.orgId}/audit-events`, undefined],
    ] as const) {
      const response = await call(h.app, method, url, { token: t.outsider.token, ...(body === undefined ? {} : { body }) });
      expect(response.status, `${method} ${url}`).toBe(404);
      expect(response.body.error.code).toBe("NOT_FOUND");
    }
    // Non-existent organizations look identical.
    const missing = await call(h.app, "GET", "/api/v1/organizations/00000000-0000-4000-8000-000000000000", { token: t.outsider.token });
    expect(missing.status).toBe(404);
  });

  it("restricts organization updates and member management to owners", async () => {
    const rename = await call(h.app, "PATCH", `/api/v1/organizations/${t.orgId}`, { token: t.operator.token, body: { name: "x" } });
    expect(rename.status).toBe(403);
    expect(rename.body.error.code).toBe("FORBIDDEN");
    const someone = await signIn(h.app);
    const add = await call(h.app, "POST", `/api/v1/organizations/${t.orgId}/members`, {
      token: t.operator.token,
      body: { walletAddress: someone.wallet.address, role: "operator" },
    });
    expect(add.status).toBe(403);
    // An operator cannot promote themselves.
    const promote = await call(h.app, "PATCH", `/api/v1/organizations/${t.orgId}/members/${t.operator.userId}`, {
      token: t.operator.token,
      body: { role: "owner" },
    });
    expect(promote.status).toBe(403);
    const ownerRename = await call(h.app, "PATCH", `/api/v1/organizations/${t.orgId}`, { token: t.owner.token, body: { name: "Tenant A2" } });
    expect(ownerRename.status).toBe(200);
  });

  it("lets operators read members", async () => {
    const members = await call(h.app, "GET", `/api/v1/organizations/${t.orgId}/members`, { token: t.operator.token });
    expect(members.status).toBe(200);
    expect(members.body.data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ userId: t.owner.userId, role: "owner", primaryWallet: t.owner.wallet.address }),
        expect.objectContaining({ userId: t.operator.userId, role: "operator" }),
      ]),
    );
  });

  it("adds members by verified wallet only, rejecting unknown wallets and duplicates", async () => {
    const orgId = await createOrganization(h.app, t.owner.token, "Membership Co");
    const stranger = await call(h.app, "POST", `/api/v1/organizations/${orgId}/members`, {
      token: t.owner.token,
      body: { walletAddress: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin", role: "operator" },
    });
    expect(stranger.status).toBe(404);
    const member = await signIn(h.app);
    await addMember(h.app, t.owner.token, orgId, member, "operator");
    const duplicate = await call(h.app, "POST", `/api/v1/organizations/${orgId}/members`, {
      token: t.owner.token,
      body: { walletAddress: member.wallet.address, role: "owner" },
    });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error.code).toBe("MEMBER_ALREADY_EXISTS");
    // The new member now sees the organization.
    const visible = await call(h.app, "GET", `/api/v1/organizations/${orgId}`, { token: member.token });
    expect(visible.body.data.role).toBe("operator");
  });

  it("never lets an organization lose its last owner", async () => {
    const owner = await signIn(h.app);
    const orgId = await createOrganization(h.app, owner.token, "Solo Co");
    const demote = await call(h.app, "PATCH", `/api/v1/organizations/${orgId}/members/${owner.userId}`, {
      token: owner.token,
      body: { role: "operator" },
    });
    expect(demote.status).toBe(409);
    expect(demote.body.error.code).toBe("LAST_OWNER");
    const remove = await call(h.app, "DELETE", `/api/v1/organizations/${orgId}/members/${owner.userId}`, { token: owner.token });
    expect(remove.body.error.code).toBe("LAST_OWNER");
  });

  it("keeps at least one owner when two owners demote each other concurrently", async () => {
    const a = await signIn(h.app);
    const b = await signIn(h.app);
    const orgId = await createOrganization(h.app, a.token, "Race Co");
    await addMember(h.app, a.token, orgId, b, "owner");
    const [x, y] = await Promise.all([
      call(h.app, "PATCH", `/api/v1/organizations/${orgId}/members/${b.userId}`, { token: a.token, body: { role: "operator" } }),
      call(h.app, "PATCH", `/api/v1/organizations/${orgId}/members/${a.userId}`, { token: b.token, body: { role: "operator" } }),
    ]);
    const statuses = [x.status, y.status].sort();
    // Serialized by the organization row lock: one succeeds; the other is then either
    // rejected as LAST_OWNER or FORBIDDEN (its caller was just demoted).
    expect(statuses[0]).toBe(200);
    expect([403, 409]).toContain(statuses[1]);
    const owners = await db.handle.sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM organization_memberships WHERE organization_id = ${orgId} AND role = 'owner'
    `;
    expect(owners[0]?.count).toBe(1);
  });

  it("removes members, revoking their access immediately", async () => {
    const owner = await signIn(h.app);
    const member = await signIn(h.app);
    const orgId = await createOrganization(h.app, owner.token, "Removal Co");
    await addMember(h.app, owner.token, orgId, member, "operator");
    expect((await call(h.app, "GET", `/api/v1/organizations/${orgId}`, { token: member.token })).status).toBe(200);
    const removed = await call(h.app, "DELETE", `/api/v1/organizations/${orgId}/members/${member.userId}`, { token: owner.token });
    expect(removed.status).toBe(200);
    expect((await call(h.app, "GET", `/api/v1/organizations/${orgId}`, { token: member.token })).status).toBe(404);
  });

  it("records organization activity in a tenant-scoped, paginated audit log", async () => {
    const owner = await signIn(h.app);
    const orgId = await createOrganization(h.app, owner.token, "Audit Co");
    for (let i = 0; i < 3; i += 1) {
      await call(h.app, "PATCH", `/api/v1/organizations/${orgId}`, { token: owner.token, body: { name: `Audit Co ${String(i)}` } });
    }
    const page1 = await call(h.app, "GET", `/api/v1/organizations/${orgId}/audit-events?limit=2`, { token: owner.token });
    expect(page1.status).toBe(200);
    expect(page1.body.data).toHaveLength(2);
    expect(page1.body.meta.nextCursor).toEqual(expect.any(String));
    const page2 = await call(h.app, "GET", `/api/v1/organizations/${orgId}/audit-events?limit=2&cursor=${page1.body.meta.nextCursor as string}`, {
      token: owner.token,
    });
    expect(page2.body.data).toHaveLength(2);
    expect(page2.body.meta.nextCursor).toBeNull();
    const actions = [...page1.body.data, ...page2.body.data].map((event: { action: string }) => event.action);
    expect(actions).toEqual(["organization.updated", "organization.updated", "organization.updated", "organization.created"]);
    const bad = await call(h.app, "GET", `/api/v1/organizations/${orgId}/audit-events?cursor=garbage`, { token: owner.token });
    expect(bad.status).toBe(400);
  });
});
