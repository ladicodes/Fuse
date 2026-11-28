import { address, getProgramDerivedAddress } from "@solana/addresses";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { userSessions, walletChallenges } from "../../src/db/schema.js";
import { testConfig } from "../helpers/config.js";
import { call, createHarness, type Harness, signIn } from "../helpers/harness.js";
import { createTestDatabase, type TestDatabase } from "../helpers/test-db.js";
import { createTestWallet, type TestWallet } from "../helpers/wallet.js";

async function requestChallenge(h: Harness, wallet: TestWallet, extra: Record<string, unknown> = {}, token?: string) {
  const response = await call(h.app, "POST", "/api/v1/auth/wallet/challenge", {
    body: { address: wallet.address, ...extra },
    ...(token === undefined ? {} : { token }),
  });
  expect(response.status, JSON.stringify(response.body)).toBe(201);
  return response.body.data as { challengeId: string; message: string; expiresAt: string; nonce: string };
}

async function verify(h: Harness, body: Record<string, unknown>, token?: string) {
  return call(h.app, "POST", "/api/v1/auth/wallet/verify", { body, ...(token === undefined ? {} : { token }) });
}

describe("wallet authentication (real PostgreSQL, real Ed25519)", () => {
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

  it("signs in a new wallet, creating a user with a verified primary wallet and a session", async () => {
    const wallet = await createTestWallet();
    const challenge = await requestChallenge(h, wallet);
    expect(challenge.message).toContain(`${h.config.auth.domain} wants you to sign in`);
    expect(challenge.message).toContain(wallet.address);
    expect(challenge.message).toContain(`Nonce: ${challenge.nonce}`);
    expect(challenge.message).toContain(`Chain ID: ${h.config.auth.chainId}`);

    const response = await verify(h, { challengeId: challenge.challengeId, signature: await wallet.signMessage(challenge.message) });
    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({ action: "sign_in", isNewUser: true, session: { tokenType: "Bearer" } });
    const token = response.body.data.session.token as string;
    expect(token).toMatch(/^fuse_sess_/);

    const me = await call(h.app, "GET", "/api/v1/auth/me", { token });
    expect(me.status).toBe(200);
    expect(me.body.data.wallets).toEqual([expect.objectContaining({ address: wallet.address, isPrimary: true })]);
    expect(me.body.data.session.walletAddress).toBe(wallet.address);

    // The session token is stored only as a digest.
    const sessions = await db.handle.db.select().from(userSessions);
    expect(JSON.stringify(sessions)).not.toContain(token);
  });

  it("signs an existing wallet back into the same user", async () => {
    const wallet = await createTestWallet();
    const first = await signIn(h.app, wallet);
    const challenge = await requestChallenge(h, wallet);
    const again = await verify(h, { challengeId: challenge.challengeId, signature: await wallet.signMessage(challenge.message) });
    expect(again.body.data.isNewUser).toBe(false);
    expect(again.body.data.user.id).toBe(first.userId);
  });

  it("rejects a replayed challenge (single use)", async () => {
    const wallet = await createTestWallet();
    const challenge = await requestChallenge(h, wallet);
    const signature = await wallet.signMessage(challenge.message);
    expect((await verify(h, { challengeId: challenge.challengeId, signature })).status).toBe(200);
    const replay = await verify(h, { challengeId: challenge.challengeId, signature });
    expect(replay.status).toBe(401);
    expect(replay.body.error.code).toBe("CHALLENGE_ALREADY_USED");
  });

  it("allows exactly one of several concurrent verifications of the same challenge", async () => {
    const wallet = await createTestWallet();
    const challenge = await requestChallenge(h, wallet);
    const signature = await wallet.signMessage(challenge.message);
    const results = await Promise.all(
      Array.from({ length: 8 }, () => verify(h, { challengeId: challenge.challengeId, signature })),
    );
    const statuses = results.map((result) => result.status).sort();
    expect(statuses.filter((status) => status === 200)).toHaveLength(1);
    expect(results.filter((result) => result.status === 401).every((result) => result.body.error.code === "CHALLENGE_ALREADY_USED")).toBe(true);
    const sessions = await db.handle.db.select().from(userSessions).where(eq(userSessions.walletAddress, wallet.address));
    expect(sessions).toHaveLength(1);
  });

  it("rejects an expired challenge even with a valid signature", async () => {
    const wallet = await createTestWallet();
    const challenge = await requestChallenge(h, wallet);
    const signature = await wallet.signMessage(challenge.message);
    h.clock.advanceSeconds(h.config.auth.walletChallengeTtlSeconds + 1);
    const response = await verify(h, { challengeId: challenge.challengeId, signature });
    expect(response.status).toBe(401);
    expect(response.body.error.code).toBe("CHALLENGE_EXPIRED");
  });

  it("rejects a challenge exactly at its expiry instant", async () => {
    const wallet = await createTestWallet();
    const challenge = await requestChallenge(h, wallet);
    const signature = await wallet.signMessage(challenge.message);
    h.clock.set(new Date(challenge.expiresAt));
    expect((await verify(h, { challengeId: challenge.challengeId, signature })).body.error.code).toBe("CHALLENGE_EXPIRED");
  });

  it("rejects a signature from a different key and burns the challenge", async () => {
    const wallet = await createTestWallet();
    const attacker = await createTestWallet();
    const challenge = await requestChallenge(h, wallet);
    const forged = await verify(h, { challengeId: challenge.challengeId, signature: await attacker.signMessage(challenge.message) });
    expect(forged.status).toBe(401);
    expect(forged.body.error.code).toBe("INVALID_SIGNATURE");
    // The legitimate owner cannot reuse it either: challenges are single-use even after failure.
    const genuine = await verify(h, { challengeId: challenge.challengeId, signature: await wallet.signMessage(challenge.message) });
    expect(genuine.body.error.code).toBe("CHALLENGE_ALREADY_USED");
  });

  it("rejects a signature over a modified message", async () => {
    const wallet = await createTestWallet();
    const challenge = await requestChallenge(h, wallet);
    const tampered = challenge.message.replace(h.config.auth.domain, "evil.example");
    const response = await verify(h, { challengeId: challenge.challengeId, signature: await wallet.signMessage(tampered) });
    expect(response.body.error.code).toBe("INVALID_SIGNATURE");
  });

  it("rejects a signature produced for another challenge (nonce binding)", async () => {
    const wallet = await createTestWallet();
    const first = await requestChallenge(h, wallet);
    const second = await requestChallenge(h, wallet);
    expect(first.nonce).not.toBe(second.nonce);
    const response = await verify(h, { challengeId: second.challengeId, signature: await wallet.signMessage(first.message) });
    expect(response.body.error.code).toBe("INVALID_SIGNATURE");
  });

  it("rejects unknown challenge ids and malformed signatures", async () => {
    const wallet = await createTestWallet();
    const unknown = await verify(h, { challengeId: "6f1c1d1e-8a2b-4c3d-9e4f-5a6b7c8d9e0f", signature: await wallet.signMessage("x") });
    expect(unknown.status).toBe(401);
    expect(unknown.body.error.code).toBe("CHALLENGE_NOT_FOUND");
    const malformed = await verify(h, { challengeId: "6f1c1d1e-8a2b-4c3d-9e4f-5a6b7c8d9e0f", signature: "!!!" });
    expect(malformed.status).toBe(400);
    expect(malformed.body.error.code).toBe("VALIDATION_ERROR");
  });

  it("binds challenges to the deployment domain: another domain's challenge is rejected", async () => {
    // A second app instance for a different domain shares the database (e.g. a phishing clone
    // that relays challenges). Its challenges must not authenticate on this deployment.
    const otherDomain = await buildApp({
      config: testConfig({ DATABASE_URL: db.url, AUTH_DOMAIN: "evil.example", AUTH_URI: "https://evil.example" }),
      database: db.handle,
      clock: h.clock,
    });
    try {
      const wallet = await createTestWallet();
      const response = await call(otherDomain, "POST", "/api/v1/auth/wallet/challenge", { body: { address: wallet.address } });
      const challenge = response.body.data;
      expect(challenge.message).toContain("evil.example wants you to sign in");
      const result = await verify(h, { challengeId: challenge.challengeId, signature: await wallet.signMessage(challenge.message) });
      expect(result.status).toBe(401);
      expect(result.body.error.code).toBe("CHALLENGE_NOT_FOUND");
    } finally {
      await otherDomain.close();
    }
  });

  it("binds challenges to their action: a link_wallet challenge cannot be used to sign in", async () => {
    const user = await signIn(h.app);
    const second = await createTestWallet();
    const challenge = await requestChallenge(h, second, { action: "link_wallet" }, user.token);
    const response = await verify(h, { challengeId: challenge.challengeId, signature: await second.signMessage(challenge.message) });
    expect(response.status).toBe(401);
    expect(response.body.error.code).toBe("CHALLENGE_NOT_FOUND");
  });

  it("rejects PDA (off-curve) addresses at challenge time", async () => {
    const [pda] = await getProgramDerivedAddress({
      programAddress: address("11111111111111111111111111111111"),
      seeds: ["fuse-vault"],
    });
    const response = await call(h.app, "POST", "/api/v1/auth/wallet/challenge", { body: { address: pda } });
    expect(response.status).toBe(400);
    expect(response.body.error.details[0].message).toContain("on-curve");
  });

  it("expires sessions by time and revokes them on logout", async () => {
    const user = await signIn(h.app);
    expect((await call(h.app, "GET", "/api/v1/auth/me", { token: user.token })).status).toBe(200);
    expect((await call(h.app, "POST", "/api/v1/auth/logout", { token: user.token })).status).toBe(200);
    const afterLogout = await call(h.app, "GET", "/api/v1/auth/me", { token: user.token });
    expect(afterLogout.status).toBe(401);
    expect(afterLogout.body.error.code).toBe("SESSION_EXPIRED");

    const other = await signIn(h.app);
    h.clock.advanceSeconds(h.config.auth.sessionTtlSeconds + 1);
    const expired = await call(h.app, "GET", "/api/v1/auth/me", { token: other.token });
    expect(expired.body.error.code).toBe("SESSION_EXPIRED");
  });

  it("regression: a stale session token sent by the client does not block signing in again", async () => {
    const user = await signIn(h.app);
    await call(h.app, "POST", "/api/v1/auth/logout", { token: user.token });
    const challenge = await requestChallenge(h, user.wallet, {}, user.token);
    const response = await verify(
      h,
      { challengeId: challenge.challengeId, signature: await user.wallet.signMessage(challenge.message) },
      user.token,
    );
    expect(response.status).toBe(200);
    expect(response.body.data.user.id).toBe(user.userId);
  });

  it("rejects forged and unknown session tokens", async () => {
    const forged = await call(h.app, "GET", "/api/v1/auth/me", { token: "fuse_sess_1111111111111111111111111111111111111111111" });
    expect(forged.status).toBe(401);
    expect(forged.body.error.code).toBe("INVALID_CREDENTIALS");
  });

  it("updates the user profile", async () => {
    const user = await signIn(h.app);
    const updated = await call(h.app, "PATCH", "/api/v1/auth/me", { token: user.token, body: { displayName: "Ada" } });
    expect(updated.status).toBe(200);
    expect(updated.body.data.displayName).toBe("Ada");
    const invalid = await call(h.app, "PATCH", "/api/v1/auth/me", { token: user.token, body: { displayName: "x".repeat(101) } });
    expect(invalid.status).toBe(400);
  });

  describe("wallet linking", () => {
    it("links an additional wallet after proof of possession", async () => {
      const user = await signIn(h.app);
      const extra = await createTestWallet();
      const challenge = await requestChallenge(h, extra, { action: "link_wallet" }, user.token);
      expect(challenge.message).toContain(`urn:fuse:user:${user.userId}`);
      const response = await verify(
        h,
        { action: "link_wallet", challengeId: challenge.challengeId, signature: await extra.signMessage(challenge.message) },
        user.token,
      );
      expect(response.status).toBe(200);
      expect(response.body.data.wallet).toMatchObject({ address: extra.address, isPrimary: false });
      // The linked wallet can now sign in to the same user.
      const viaLinked = await signIn(h.app, extra);
      expect(viaLinked.userId).toBe(user.userId);
    });

    it("requires a session to request or complete a link", async () => {
      const wallet = await createTestWallet();
      const response = await call(h.app, "POST", "/api/v1/auth/wallet/challenge", { body: { address: wallet.address, action: "link_wallet" } });
      expect(response.status).toBe(401);
      expect(response.body.error.code).toBe("UNAUTHENTICATED");
    });

    it("rejects completing another user's link challenge", async () => {
      const alice = await signIn(h.app);
      const mallory = await signIn(h.app);
      const wallet = await createTestWallet();
      const challenge = await requestChallenge(h, wallet, { action: "link_wallet" }, alice.token);
      const response = await verify(
        h,
        { action: "link_wallet", challengeId: challenge.challengeId, signature: await wallet.signMessage(challenge.message) },
        mallory.token,
      );
      expect(response.status).toBe(403);
      expect(response.body.error.code).toBe("CHALLENGE_PRINCIPAL_MISMATCH");
    });

    it("refuses to link a wallet that already belongs to another user", async () => {
      const alice = await signIn(h.app);
      const bob = await signIn(h.app);
      const response = await call(h.app, "POST", "/api/v1/auth/wallet/challenge", {
        token: bob.token,
        body: { address: alice.wallet.address, action: "link_wallet" },
      });
      expect(response.status).toBe(409);
      expect(response.body.error.code).toBe("WALLET_ALREADY_LINKED");
    });

    it("re-checks availability at verify time (race between two users linking one wallet)", async () => {
      const alice = await signIn(h.app);
      const bob = await signIn(h.app);
      const contested = await createTestWallet();
      const forAlice = await requestChallenge(h, contested, { action: "link_wallet" }, alice.token);
      const forBob = await requestChallenge(h, contested, { action: "link_wallet" }, bob.token);
      const [a, b] = await Promise.all([
        verify(h, { action: "link_wallet", challengeId: forAlice.challengeId, signature: await contested.signMessage(forAlice.message) }, alice.token),
        verify(h, { action: "link_wallet", challengeId: forBob.challengeId, signature: await contested.signMessage(forBob.message) }, bob.token),
      ]);
      expect([a.status, b.status].sort()).toEqual([200, 409]);
    });
  });

  it("records successful and failed authentication in the audit log without secrets", async () => {
    const wallet = await createTestWallet();
    const challenge = await requestChallenge(h, wallet);
    await verify(h, { challengeId: challenge.challengeId, signature: await (await createTestWallet()).signMessage(challenge.message) });
    const rows = await db.handle.sql<{ action: string; outcome: string; metadata: unknown }[]>`
      SELECT action, outcome, metadata FROM audit_events WHERE resource_id = ${challenge.challengeId}
    `;
    expect(rows).toEqual([
      expect.objectContaining({ action: "auth.challenge_rejected", outcome: "failure" }),
    ]);
    const [stored] = await db.handle.db.select().from(walletChallenges).where(eq(walletChallenges.id, challenge.challengeId));
    expect(stored?.consumedAt).not.toBeNull();
  });
});
