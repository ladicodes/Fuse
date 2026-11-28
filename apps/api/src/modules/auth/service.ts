import { randomUUID } from "node:crypto";
import { and, eq, isNull, ne, sql } from "drizzle-orm";
import type { AppConfig } from "../../config/env.js";
import type { Database, DbExecutor } from "../../db/client.js";
import {
  type Agent,
  agents,
  organizationMemberships,
  organizations,
  type User,
  type UserWallet,
  type WalletChallenge,
  userSessions,
  userWallets,
  users,
  walletChallenges,
} from "../../db/schema.js";
import type { Clock } from "../../shared/clock.js";
import { generateSessionToken, isWellFormedSessionToken, SESSION_DIGEST_DOMAIN } from "../../shared/credentials.js";
import { keyedDigest, randomBase58 } from "../../shared/crypto.js";
import { AppError, notFound, PG_UNIQUE_VIOLATION, pgCode } from "../../shared/errors.js";
import { recordAudit } from "../audit/service.js";
import { requireOrganizationPermission } from "../organizations/service.js";
import { buildChallengeMessage, type WalletChallengeAction } from "./challenge-message.js";
import type { UserPrincipal } from "./principal.js";
import { verifyWalletSignature } from "./signature.js";

const SESSION_TOUCH_INTERVAL_MS = 60_000;

export interface IssuedChallenge {
  challengeId: string;
  action: WalletChallengeAction;
  address: string;
  message: string;
  nonce: string;
  issuedAt: Date;
  expiresAt: Date;
}

export interface IssuedSession {
  token: string;
  sessionId: string;
  expiresAt: Date;
  user: User;
  isNewUser: boolean;
}

export interface CurrentUser {
  user: User;
  wallets: UserWallet[];
  memberships: { organizationId: string; organizationName: string; role: "owner" | "operator" }[];
  session: { id: string; walletAddress: string; expiresAt: Date };
}

/**
 * Wallet-based authentication (docs/ARCHITECTURE.md §6.1, THREAT_MODEL §5.1).
 *
 * Challenge lifecycle:
 *   issue  -> server builds and stores the exact message; returns it with the challenge id.
 *   verify -> (1) atomically consume the challenge in its own committed statement, so it is
 *             single-use even if verification then fails or a replay races it;
 *             (2) check expiry, action, bound principal and the Ed25519 signature against the
 *             stored message; (3) apply the effect (session / wallet link / signer binding)
 *             in a separate transaction together with its audit event.
 */
export class AuthService {
  public constructor(
    private readonly db: Database,
    private readonly config: AppConfig,
    private readonly clock: Clock,
  ) {}

  // ---------------------------------------------------------------- challenges

  public async issueChallenge(input: {
    action: WalletChallengeAction;
    address: string;
    actor?: UserPrincipal | undefined;
    agentId?: string | undefined;
    requestId: string;
  }): Promise<IssuedChallenge> {
    const { action, address } = input;
    let userId: string | undefined;
    let agent: Agent | undefined;

    if (action === "link_wallet" || action === "associate_agent_key") {
      if (input.actor === undefined) {
        throw new AppError("UNAUTHENTICATED", "A user session is required for this action");
      }
      userId = input.actor.userId;
    }
    if (action === "associate_agent_key") {
      if (input.agentId === undefined || userId === undefined) {
        throw new Error("associate_agent_key requires agentId and actor");
      }
      agent = await this.loadAgentForSignerBinding(this.db, userId, input.agentId, false);
    }
    // Early, user-friendly conflict detection. Authoritative checks are repeated at verify time.
    await this.assertAddressAvailable(this.db, action, address, userId, agent?.id);

    const challengeId = randomUUID();
    // 24 random bytes -> ~33 base58 characters (alphanumeric, as SIWS requires).
    const nonce = randomBase58(24);
    const issuedAt = this.clock.now();
    const expiresAt = new Date(issuedAt.getTime() + this.config.auth.walletChallengeTtlSeconds * 1000);
    const message = buildChallengeMessage({
      challengeId,
      action,
      domain: this.config.auth.domain,
      uri: this.config.auth.uri,
      chainId: this.config.auth.chainId,
      address,
      nonce,
      issuedAt,
      expiresAt,
      userId,
      agentId: agent?.id,
      organizationId: agent?.organizationId,
    });
    await this.db.insert(walletChallenges).values({
      id: challengeId,
      action,
      address,
      nonce,
      domain: this.config.auth.domain,
      uri: this.config.auth.uri,
      chainId: this.config.auth.chainId,
      message,
      userId: userId ?? null,
      agentId: agent?.id ?? null,
      issuedAt,
      expiresAt,
    });
    return { challengeId, action, address, message, nonce, issuedAt, expiresAt };
  }

  /**
   * Consumes a challenge and validates it. Throws on any failure; the challenge stays consumed.
   * Exposed for the agent signer-binding flow, which applies its own effect.
   */
  public async consumeAndVerify(input: {
    challengeId: string;
    signature: string;
    expectedAction: WalletChallengeAction;
    actor?: UserPrincipal | undefined;
    requestId: string;
  }): Promise<WalletChallenge> {
    const now = this.clock.now();
    const [consumed] = await this.db
      .update(walletChallenges)
      .set({ consumedAt: now })
      .where(and(eq(walletChallenges.id, input.challengeId), isNull(walletChallenges.consumedAt)))
      .returning();

    if (consumed === undefined) {
      const [existing] = await this.db
        .select({ id: walletChallenges.id })
        .from(walletChallenges)
        .where(eq(walletChallenges.id, input.challengeId));
      const code = existing === undefined ? "CHALLENGE_NOT_FOUND" : "CHALLENGE_ALREADY_USED";
      await this.auditVerifyFailure(input, code);
      throw new AppError(
        code,
        code === "CHALLENGE_NOT_FOUND" ? "Wallet challenge not found" : "Wallet challenge has already been used",
      );
    }

    const fail = async (code: "CHALLENGE_EXPIRED" | "CHALLENGE_NOT_FOUND" | "CHALLENGE_PRINCIPAL_MISMATCH" | "INVALID_SIGNATURE", message: string) => {
      await this.auditVerifyFailure(input, code, consumed.address);
      return new AppError(code, message);
    };

    if (consumed.action !== input.expectedAction) {
      // A challenge issued for one purpose can never complete another.
      throw await fail("CHALLENGE_NOT_FOUND", "Wallet challenge not found for this action");
    }
    if (now.getTime() >= consumed.expiresAt.getTime()) {
      throw await fail("CHALLENGE_EXPIRED", "Wallet challenge has expired; request a new one");
    }
    if (consumed.userId !== null && consumed.userId !== input.actor?.userId) {
      throw await fail("CHALLENGE_PRINCIPAL_MISMATCH", "Wallet challenge was issued to a different user");
    }
    // Defense in depth: the stored message must still bind this deployment's domain and cluster.
    if (consumed.domain !== this.config.auth.domain || consumed.chainId !== this.config.auth.chainId) {
      throw await fail("CHALLENGE_NOT_FOUND", "Wallet challenge was issued for a different domain or cluster");
    }
    const valid = await verifyWalletSignature(consumed.address, consumed.message, input.signature);
    if (!valid) {
      throw await fail("INVALID_SIGNATURE", "Signature does not verify for this challenge");
    }
    return consumed;
  }

  // ---------------------------------------------------------------- sign-in

  public async signIn(input: { challengeId: string; signature: string; requestId: string }): Promise<IssuedSession> {
    const challenge = await this.consumeAndVerify({ ...input, expectedAction: "sign_in" });
    const address = challenge.address;

    const run = () =>
      this.db.transaction(async (tx) => {
        await lockKeyMaterial(tx, address);
        await this.assertNotAgentSignerKey(tx, address);
        const [existing] = await tx
          .select({ user: users })
          .from(userWallets)
          .innerJoin(users, eq(users.id, userWallets.userId))
          .where(eq(userWallets.address, address));
        let user = existing?.user;
        const isNewUser = user === undefined;
        if (user === undefined) {
          const [created] = await tx.insert(users).values({}).returning();
          if (created === undefined) {
            throw new Error("user insert returned no row");
          }
          user = created;
          await tx.insert(userWallets).values({
            userId: user.id,
            address,
            isPrimary: true,
            verificationChallengeId: challenge.id,
            verifiedAt: this.clock.now(),
          });
          await recordAudit(tx, {
            actor: { type: "user", id: user.id },
            action: "user.created",
            resourceType: "user",
            resourceId: user.id,
            requestId: input.requestId,
            metadata: { walletAddress: address },
          });
        }
        const session = await this.createSession(tx, user.id, address);
        await recordAudit(tx, {
          actor: { type: "user", id: user.id },
          action: "auth.signed_in",
          resourceType: "session",
          resourceId: session.sessionId,
          requestId: input.requestId,
          metadata: { walletAddress: address },
        });
        return { ...session, user, isNewUser };
      });

    try {
      return await run();
    } catch (error) {
      // Two concurrent first sign-ins for the same wallet: the loser retries and finds the user.
      if (pgCode(error) === PG_UNIQUE_VIOLATION) {
        return run();
      }
      throw error;
    }
  }

  // ---------------------------------------------------------------- wallet linking

  public async linkWallet(input: {
    actor: UserPrincipal;
    challengeId: string;
    signature: string;
    requestId: string;
  }): Promise<UserWallet> {
    const challenge = await this.consumeAndVerify({ ...input, expectedAction: "link_wallet" });
    return this.db.transaction(async (tx) => {
      await lockKeyMaterial(tx, challenge.address);
      await this.assertAddressAvailable(tx, "link_wallet", challenge.address, input.actor.userId, undefined);
      try {
        const [wallet] = await tx
          .insert(userWallets)
          .values({
            userId: input.actor.userId,
            address: challenge.address,
            isPrimary: false,
            verificationChallengeId: challenge.id,
            verifiedAt: this.clock.now(),
          })
          .returning();
        if (wallet === undefined) {
          throw new Error("wallet insert returned no row");
        }
        await recordAudit(tx, {
          actor: { type: "user", id: input.actor.userId },
          action: "wallet.linked",
          resourceType: "wallet",
          resourceId: wallet.id,
          requestId: input.requestId,
          metadata: { walletAddress: wallet.address },
        });
        return wallet;
      } catch (error) {
        if (pgCode(error) === PG_UNIQUE_VIOLATION) {
          throw new AppError("WALLET_ALREADY_LINKED", "This wallet is already linked to a Fuse user");
        }
        throw error;
      }
    });
  }

  // ---------------------------------------------------------------- agent signer key binding

  /**
   * Binds a delegated signer public key to an agent after proof of possession. This records an
   * association only; it grants NO on-chain authority (that requires the vault owner, Part 2).
   */
  public async bindAgentSignerKey(input: {
    actor: UserPrincipal;
    agentId: string;
    challengeId: string;
    signature: string;
    requestId: string;
  }): Promise<Agent> {
    const challenge = await this.consumeAndVerify({ ...input, expectedAction: "associate_agent_key" });
    if (challenge.agentId !== input.agentId) {
      throw new AppError("CHALLENGE_NOT_FOUND", "Wallet challenge was issued for a different agent");
    }
    return this.db.transaction(async (tx) => {
      await lockKeyMaterial(tx, challenge.address);
      // Re-authorize at verify time: the caller's role may have changed since the challenge.
      const agent = await this.loadAgentForSignerBinding(tx, input.actor.userId, input.agentId, true);
      await this.assertAddressAvailable(tx, "associate_agent_key", challenge.address, input.actor.userId, agent.id);
      const previousKey = agent.publicKey;
      try {
        const [updated] = await tx
          .update(agents)
          .set({ publicKey: challenge.address, publicKeyVerifiedAt: this.clock.now() })
          .where(eq(agents.id, agent.id))
          .returning();
        if (updated === undefined) {
          throw notFound("Agent");
        }
        await recordAudit(tx, {
          organizationId: agent.organizationId,
          actor: { type: "user", id: input.actor.userId },
          action: "agent.signer_key_bound",
          resourceType: "agent",
          resourceId: agent.id,
          requestId: input.requestId,
          metadata: { publicKey: challenge.address, previousPublicKey: previousKey },
        });
        return updated;
      } catch (error) {
        if (pgCode(error) === PG_UNIQUE_VIOLATION) {
          throw new AppError("PUBLIC_KEY_IN_USE", "This public key is already bound to another agent");
        }
        throw error;
      }
    });
  }

  // ---------------------------------------------------------------- sessions

  public async authenticateSession(token: string): Promise<UserPrincipal> {
    if (!isWellFormedSessionToken(token)) {
      throw new AppError("INVALID_CREDENTIALS", "Invalid session token");
    }
    const digest = keyedDigest(this.config.auth.sessionTokenPepper, token, SESSION_DIGEST_DOMAIN);
    // Lookup by keyed digest: equality on a 256-bit HMAC is not a useful timing oracle.
    let [session] = await this.db.select().from(userSessions).where(eq(userSessions.tokenDigest, digest));
    const previous = this.config.auth.previousSessionTokenPepper;
    if (session === undefined && previous !== undefined) {
      // Pepper rotation: sessions issued under the previous pepper stay valid until they expire.
      [session] = await this.db.select().from(userSessions).where(eq(userSessions.tokenDigest, keyedDigest(previous, token, SESSION_DIGEST_DOMAIN)));
    }
    if (session === undefined) {
      throw new AppError("INVALID_CREDENTIALS", "Invalid session token");
    }
    const now = this.clock.now();
    if (session.revokedAt !== null || now.getTime() >= session.expiresAt.getTime()) {
      throw new AppError("SESSION_EXPIRED", "Session has expired or was revoked; sign in again");
    }
    if (session.lastUsedAt === null || now.getTime() - session.lastUsedAt.getTime() > SESSION_TOUCH_INTERVAL_MS) {
      await this.db.update(userSessions).set({ lastUsedAt: now }).where(eq(userSessions.id, session.id));
    }
    return { type: "user", userId: session.userId, sessionId: session.id, walletAddress: session.walletAddress };
  }

  /**
   * Housekeeping: deletes expired/revoked sessions and expired challenges after a retention
   * window, in bounded batches. Challenges that prove a linked wallet are kept (FK evidence).
   */
  public async purgeExpired(retentionDays = 7, batch = 1000): Promise<{ sessions: number; challenges: number }> {
    const cutoff = new Date(this.clock.now().getTime() - retentionDays * 86_400_000).toISOString();
    const sessions = await this.db.execute(sql`
      DELETE FROM ${userSessions} WHERE id IN (
        SELECT id FROM ${userSessions} WHERE ${userSessions.expiresAt} < ${cutoff}::timestamptz OR ${userSessions.revokedAt} < ${cutoff}::timestamptz LIMIT ${batch}
      ) RETURNING id`);
    const challenges = await this.db.execute(sql`
      DELETE FROM ${walletChallenges} WHERE id IN (
        SELECT c.id FROM ${walletChallenges} c WHERE c.expires_at < ${cutoff}::timestamptz
          AND NOT EXISTS (SELECT 1 FROM user_wallets w WHERE w.verification_challenge_id = c.id)
        LIMIT ${batch}
      ) RETURNING id`);
    return { sessions: sessions.length, challenges: challenges.length };
  }

  public async logout(actor: UserPrincipal, requestId: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx
        .update(userSessions)
        .set({ revokedAt: this.clock.now() })
        .where(and(eq(userSessions.id, actor.sessionId), isNull(userSessions.revokedAt)));
      await recordAudit(tx, {
        actor: { type: "user", id: actor.userId },
        action: "auth.signed_out",
        resourceType: "session",
        resourceId: actor.sessionId,
        requestId,
      });
    });
  }

  public async currentUser(actor: UserPrincipal): Promise<CurrentUser> {
    const [user] = await this.db.select().from(users).where(eq(users.id, actor.userId));
    const [session] = await this.db.select().from(userSessions).where(eq(userSessions.id, actor.sessionId));
    if (user === undefined || session === undefined) {
      throw new AppError("INVALID_CREDENTIALS", "Session no longer valid");
    }
    const wallets = await this.db.select().from(userWallets).where(eq(userWallets.userId, actor.userId)).orderBy(userWallets.createdAt);
    const memberships = await this.db
      .select({
        organizationId: organizationMemberships.organizationId,
        organizationName: organizations.name,
        role: organizationMemberships.role,
      })
      .from(organizationMemberships)
      .innerJoin(organizations, eq(organizations.id, organizationMemberships.organizationId))
      .where(eq(organizationMemberships.userId, actor.userId))
      .orderBy(organizations.createdAt);
    return {
      user,
      wallets,
      memberships,
      session: { id: session.id, walletAddress: session.walletAddress, expiresAt: session.expiresAt },
    };
  }

  public async updateProfile(actor: UserPrincipal, displayName: string | null, requestId: string): Promise<User> {
    return this.db.transaction(async (tx) => {
      const [user] = await tx.update(users).set({ displayName }).where(eq(users.id, actor.userId)).returning();
      if (user === undefined) {
        throw notFound("User");
      }
      await recordAudit(tx, {
        actor: { type: "user", id: actor.userId },
        action: "user.profile_updated",
        resourceType: "user",
        resourceId: actor.userId,
        requestId,
        metadata: { displayName },
      });
      return user;
    });
  }

  // ---------------------------------------------------------------- internals

  private async createSession(tx: DbExecutor, userId: string, walletAddress: string): Promise<Omit<IssuedSession, "user" | "isNewUser">> {
    const token = generateSessionToken();
    const createdAt = this.clock.now();
    const expiresAt = new Date(createdAt.getTime() + this.config.auth.sessionTtlSeconds * 1000);
    const [session] = await tx
      .insert(userSessions)
      .values({
        userId,
        walletAddress,
        tokenDigest: keyedDigest(this.config.auth.sessionTokenPepper, token, SESSION_DIGEST_DOMAIN),
        createdAt,
        expiresAt,
      })
      .returning({ id: userSessions.id });
    if (session === undefined) {
      throw new Error("session insert returned no row");
    }
    return { token, sessionId: session.id, expiresAt };
  }

  private async loadAgentForSignerBinding(db: DbExecutor, userId: string, agentId: string, lock: boolean): Promise<Agent> {
    const query = db.select().from(agents).where(eq(agents.id, agentId));
    const [agent] = lock ? await query.for("update") : await query;
    if (agent === undefined) {
      throw notFound("Agent");
    }
    await requireOrganizationPermission(db, userId, agent.organizationId, "agents:bind_signer_key", {
      lock,
      resource: "Agent",
    });
    return agent;
  }

  /**
   * Human wallets and agent signer keys are disjoint sets (THREAT_MODEL §5.3): an agent key must
   * never also be an owner/operator wallet, otherwise a compromised agent would hold human
   * authority. Also rejects addresses already claimed by someone else.
   */
  private async assertAddressAvailable(
    db: DbExecutor,
    action: WalletChallengeAction,
    address: string,
    userId: string | undefined,
    agentId: string | undefined,
  ): Promise<void> {
    if (action === "sign_in") {
      await this.assertNotAgentSignerKey(db, address);
      return;
    }
    const [wallet] = await db.select({ userId: userWallets.userId }).from(userWallets).where(eq(userWallets.address, address));
    if (action === "link_wallet") {
      if (wallet !== undefined) {
        throw new AppError(
          "WALLET_ALREADY_LINKED",
          wallet.userId === userId ? "This wallet is already linked to your account" : "This wallet is already linked to a Fuse user",
        );
      }
      await this.assertNotAgentSignerKey(db, address);
      return;
    }
    // associate_agent_key
    if (wallet !== undefined) {
      throw new AppError("PUBLIC_KEY_IN_USE", "A human user wallet cannot be used as an agent signer key");
    }
    const [other] = await db
      .select({ id: agents.id })
      .from(agents)
      .where(agentId === undefined ? eq(agents.publicKey, address) : and(eq(agents.publicKey, address), ne(agents.id, agentId)));
    if (other !== undefined) {
      throw new AppError("PUBLIC_KEY_IN_USE", "This public key is already bound to another agent");
    }
  }

  private async assertNotAgentSignerKey(db: DbExecutor, address: string): Promise<void> {
    const [agent] = await db.select({ id: agents.id }).from(agents).where(eq(agents.publicKey, address));
    if (agent !== undefined) {
      throw new AppError("PUBLIC_KEY_IN_USE", "This address is registered as an agent signer key and cannot be used as a user wallet");
    }
  }

  private async auditVerifyFailure(
    input: { challengeId: string; expectedAction: WalletChallengeAction; actor?: UserPrincipal | undefined; requestId: string },
    reason: string,
    address?: string,
  ): Promise<void> {
    await recordAudit(this.db, {
      actor: input.actor === undefined ? { type: "anonymous" } : { type: "user", id: input.actor.userId },
      action: "auth.challenge_rejected",
      outcome: "failure",
      resourceType: "wallet_challenge",
      resourceId: input.challengeId,
      requestId: input.requestId,
      metadata: { reason, action: input.expectedAction, ...(address === undefined ? {} : { walletAddress: address }) },
    });
  }
}

/**
 * Serializes every operation that claims an address as a user wallet or an agent signer key, so
 * the cross-table disjointness check cannot be raced (two tables cannot share one UNIQUE index).
 */
async function lockKeyMaterial(tx: DbExecutor, address: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`fuse:key-material:${address}`}, 0))`);
}
