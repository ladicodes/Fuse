import { and, desc, eq, gt, isNull, lt, or, sql } from "drizzle-orm";
import type { AppConfig } from "../../config/env.js";
import type { Database, DbExecutor } from "../../db/client.js";
import { type AgentApiKey, agentApiKeys, agents } from "../../db/schema.js";
import type { Clock } from "../../shared/clock.js";
import { API_KEY_DIGEST_DOMAIN, generateApiKey, parseApiKey } from "../../shared/credentials.js";
import { digestsEqual, keyedDigest } from "../../shared/crypto.js";
import { AppError, notFound, PG_UNIQUE_VIOLATION, pgCode, pgConstraint } from "../../shared/errors.js";
import { type Cursor, paginate } from "../../shared/pagination.js";
import { recordAudit } from "../audit/service.js";
import { loadAuthorizedAgent } from "../agents/service.js";
import type { AgentPrincipal, UserPrincipal } from "../auth/principal.js";

const ACTIVITY_TOUCH_INTERVAL_MS = 60_000;
/** Digest of a fixed dummy key, compared when a prefix is unknown so both paths do an HMAC. */
const DUMMY_DIGEST = "0".repeat(64);

export type ApiKeyStatus = "active" | "expired" | "revoked";

export function apiKeyStatus(key: Pick<AgentApiKey, "revokedAt" | "expiresAt">, now: Date): ApiKeyStatus {
  if (key.revokedAt !== null) return "revoked";
  if (key.expiresAt !== null && now.getTime() >= key.expiresAt.getTime()) return "expired";
  return "active";
}

export interface CreatedApiKey {
  key: AgentApiKey;
  /** The full secret. Returned exactly once, at creation/rotation; never stored or logged. */
  secret: string;
}

/**
 * Agent API credentials (docs/ARCHITECTURE.md §6.2).
 *
 * An API key authenticates an agent to the Fuse API. It does not and cannot authorize an
 * on-chain transfer: every payment additionally requires the agent's delegated Ed25519
 * signature and passes the on-chain policy checks (Part 2). Revoking a key therefore stops
 * API access but does NOT revoke on-chain delegation.
 */
export class ApiKeyService {
  public constructor(
    private readonly db: Database,
    private readonly config: AppConfig,
    private readonly clock: Clock,
  ) {}

  public async create(
    actor: UserPrincipal,
    agentId: string,
    input: { name: string; expiresAt?: Date | undefined },
    requestId: string,
  ): Promise<CreatedApiKey> {
    return this.db.transaction(async (tx) => {
      // Locking the agent row serializes concurrent issuance, so the active-key cap holds.
      const agent = await loadAuthorizedAgent(tx, actor, agentId, "api_keys:issue", true);
      if (agent.status !== "active") {
        throw new AppError("CONFLICT", "Cannot issue API keys to a disabled agent");
      }
      const now = this.clock.now();
      this.assertFutureExpiry(input.expiresAt, now);
      const [count] = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(agentApiKeys)
        .where(and(eq(agentApiKeys.agentId, agentId), activeAt(now)));
      if ((count?.count ?? 0) >= this.config.apiKeys.maxActivePerAgent) {
        throw new AppError(
          "API_KEY_LIMIT_REACHED",
          `An agent may have at most ${String(this.config.apiKeys.maxActivePerAgent)} active API keys; revoke one first`,
        );
      }
      const created = await this.insertKey(tx, {
        agentId,
        organizationId: agent.organizationId,
        name: input.name,
        createdByUserId: actor.userId,
        createdAt: now,
        expiresAt: input.expiresAt ?? null,
        rotatedFromKeyId: null,
      });
      await recordAudit(tx, {
        organizationId: agent.organizationId,
        actor: { type: "user", id: actor.userId },
        action: "api_key.created",
        resourceType: "api_key",
        resourceId: created.key.id,
        requestId,
        metadata: { agentId, keyPrefix: created.key.keyPrefix, expiresAt: created.key.expiresAt?.toISOString() ?? null },
      });
      return created;
    });
  }

  public async list(
    actor: UserPrincipal,
    agentId: string,
    options: { limit: number; cursor?: Cursor | undefined },
  ): Promise<{ items: AgentApiKey[]; nextCursor: string | null }> {
    await loadAuthorizedAgent(this.db, actor, agentId, "api_keys:read");
    const { cursor, limit } = options;
    const rows = await this.db
      .select()
      .from(agentApiKeys)
      .where(
        and(
          eq(agentApiKeys.agentId, agentId),
          cursor === undefined
            ? undefined
            : or(
                lt(agentApiKeys.createdAt, cursor.createdAt),
                and(eq(agentApiKeys.createdAt, cursor.createdAt), lt(agentApiKeys.id, cursor.id)),
              ),
        ),
      )
      .orderBy(desc(agentApiKeys.createdAt), desc(agentApiKeys.id))
      .limit(limit + 1);
    return paginate(rows, limit, (row) => ({ createdAt: row.createdAt, id: row.id }));
  }

  /**
   * Rotation issues a successor key and retires the old one: immediately (grace 0, default) or
   * after a bounded grace period during which both keys work. A key can be rotated only once
   * (UNIQUE rotated_from_key_id), so concurrent rotations cannot fork a key into two successors.
   */
  public async rotate(
    actor: UserPrincipal,
    agentId: string,
    keyId: string,
    input: { gracePeriodSeconds: number; expiresAt?: Date | undefined; name?: string | undefined },
    requestId: string,
  ): Promise<CreatedApiKey & { previous: AgentApiKey }> {
    return this.db.transaction(async (tx) => {
      const agent = await loadAuthorizedAgent(tx, actor, agentId, "api_keys:issue", true);
      if (agent.status !== "active") {
        throw new AppError("CONFLICT", "Cannot rotate API keys of a disabled agent");
      }
      const old = await this.loadKeyForUpdate(tx, agentId, keyId);
      const now = this.clock.now();
      if (apiKeyStatus(old, now) !== "active") {
        throw new AppError("API_KEY_NOT_ACTIVE", "Only active API keys can be rotated");
      }
      const [successor] = await tx
        .select({ id: agentApiKeys.id })
        .from(agentApiKeys)
        .where(eq(agentApiKeys.rotatedFromKeyId, old.id));
      if (successor !== undefined) {
        throw new AppError("CONFLICT", "This API key has already been rotated (it is in its grace period)");
      }
      this.assertFutureExpiry(input.expiresAt, now);
      const created = await this.insertKey(tx, {
        agentId,
        organizationId: agent.organizationId,
        name: input.name ?? old.name,
        createdByUserId: actor.userId,
        createdAt: now,
        expiresAt: input.expiresAt ?? null,
        rotatedFromKeyId: old.id,
      });
      const retirement =
        input.gracePeriodSeconds === 0
          ? { revokedAt: now, revokedByUserId: actor.userId, revocationReason: "rotated" as const }
          : {
              expiresAt: new Date(
                Math.min(old.expiresAt?.getTime() ?? Number.POSITIVE_INFINITY, now.getTime() + input.gracePeriodSeconds * 1000),
              ),
            };
      const [previous] = await tx.update(agentApiKeys).set(retirement).where(eq(agentApiKeys.id, old.id)).returning();
      if (previous === undefined) {
        throw notFound("API key");
      }
      await recordAudit(tx, {
        organizationId: agent.organizationId,
        actor: { type: "user", id: actor.userId },
        action: "api_key.rotated",
        resourceType: "api_key",
        resourceId: old.id,
        requestId,
        metadata: {
          agentId,
          previousKeyPrefix: old.keyPrefix,
          newKeyId: created.key.id,
          newKeyPrefix: created.key.keyPrefix,
          gracePeriodSeconds: input.gracePeriodSeconds,
        },
      });
      return { ...created, previous };
    });
  }

  /** Idempotent: revoking an already-revoked key returns it unchanged. */
  public async revoke(actor: UserPrincipal, agentId: string, keyId: string, requestId: string): Promise<AgentApiKey> {
    return this.db.transaction(async (tx) => {
      const agent = await loadAuthorizedAgent(tx, actor, agentId, "api_keys:revoke", true);
      const key = await this.loadKeyForUpdate(tx, agentId, keyId);
      if (key.revokedAt !== null) {
        return key;
      }
      const [revoked] = await tx
        .update(agentApiKeys)
        .set({ revokedAt: this.clock.now(), revokedByUserId: actor.userId, revocationReason: "manual" })
        .where(eq(agentApiKeys.id, key.id))
        .returning();
      if (revoked === undefined) {
        throw notFound("API key");
      }
      await recordAudit(tx, {
        organizationId: agent.organizationId,
        actor: { type: "user", id: actor.userId },
        action: "api_key.revoked",
        resourceType: "api_key",
        resourceId: key.id,
        requestId,
        metadata: { agentId, keyPrefix: key.keyPrefix },
      });
      return revoked;
    });
  }

  /**
   * Authenticates an agent API key. Order matters:
   * 1. Parse the format (no DB access for garbage).
   * 2. Look up by public prefix and compare the keyed digest in constant time.
   * 3. Only after the secret is proven, report specific states (revoked / expired / disabled):
   *    those details are disclosed only to a holder of the real key.
   */
  public async authenticate(token: string): Promise<AgentPrincipal> {
    const parsed = parseApiKey(token);
    if (parsed === null) {
      throw new AppError("INVALID_CREDENTIALS", "Invalid API key");
    }
    const presentedDigest = keyedDigest(this.config.apiKeys.pepper, token, API_KEY_DIGEST_DOMAIN);
    const [row] = await this.db
      .select({ key: agentApiKeys, agentStatus: agents.status })
      .from(agentApiKeys)
      .innerJoin(agents, and(eq(agents.id, agentApiKeys.agentId), eq(agents.organizationId, agentApiKeys.organizationId)))
      .where(eq(agentApiKeys.keyPrefix, parsed.prefix));
    const previous = this.config.apiKeys.previousPepper;
    // Pepper rotation: keys issued under the previous pepper keep working until rotated/revoked.
    const matches =
      digestsEqual(presentedDigest, row?.key.keyDigest ?? DUMMY_DIGEST) ||
      (previous !== undefined && digestsEqual(keyedDigest(previous, token, API_KEY_DIGEST_DOMAIN), row?.key.keyDigest ?? DUMMY_DIGEST));
    if (row === undefined || !matches) {
      throw new AppError("INVALID_CREDENTIALS", "Invalid API key");
    }
    const now = this.clock.now();
    const status = apiKeyStatus(row.key, now);
    if (status === "revoked") {
      throw new AppError("API_KEY_REVOKED", "API key has been revoked");
    }
    if (status === "expired") {
      throw new AppError("API_KEY_EXPIRED", "API key has expired");
    }
    if (row.agentStatus !== "active") {
      throw new AppError("AGENT_DISABLED", "Agent is disabled for API access");
    }
    await this.touch(row.key, now);
    return { type: "agent", agentId: row.key.agentId, organizationId: row.key.organizationId, apiKeyId: row.key.id };
  }

  // ---------------------------------------------------------------- internals

  private async insertKey(
    tx: DbExecutor,
    values: Omit<typeof agentApiKeys.$inferInsert, "keyPrefix" | "keyDigest">,
  ): Promise<CreatedApiKey> {
    // A 12-char [a-z0-9] prefix collides with negligible probability; retry defensively. Each
    // attempt runs in a SAVEPOINT so a unique violation does not abort the outer transaction.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const generated = generateApiKey();
      try {
        const [key] = await tx.transaction((savepoint) =>
          savepoint
            .insert(agentApiKeys)
            .values({
              ...values,
              keyPrefix: generated.prefix,
              keyDigest: keyedDigest(this.config.apiKeys.pepper, generated.token, API_KEY_DIGEST_DOMAIN),
            })
            .returning(),
        );
        if (key === undefined) {
          throw new Error("api key insert returned no row");
        }
        return { key, secret: generated.token };
      } catch (error) {
        const constraint = pgConstraint(error);
        if (pgCode(error) === PG_UNIQUE_VIOLATION && constraint === "agent_api_keys_rotated_from_unique") {
          throw new AppError("CONFLICT", "This API key has already been rotated");
        }
        if (pgCode(error) === PG_UNIQUE_VIOLATION && constraint === "agent_api_keys_prefix_unique" && attempt < 2) {
          continue;
        }
        throw error;
      }
    }
    throw new Error("unreachable: api key prefix generation exhausted retries");
  }

  private async loadKeyForUpdate(tx: DbExecutor, agentId: string, keyId: string): Promise<AgentApiKey> {
    const [key] = await tx
      .select()
      .from(agentApiKeys)
      .where(and(eq(agentApiKeys.id, keyId), eq(agentApiKeys.agentId, agentId)))
      .for("update");
    if (key === undefined) {
      throw notFound("API key");
    }
    return key;
  }

  private assertFutureExpiry(expiresAt: Date | undefined, now: Date): void {
    if (expiresAt !== undefined && expiresAt.getTime() <= now.getTime() + 60_000) {
      throw new AppError("VALIDATION_ERROR", "expiresAt must be at least one minute in the future", [
        { path: "body.expiresAt", message: "must be at least one minute in the future" },
      ]);
    }
  }

  /** Throttled activity tracking: at most one write per key/agent per minute. */
  private async touch(key: AgentApiKey, now: Date): Promise<void> {
    const threshold = new Date(now.getTime() - ACTIVITY_TOUCH_INTERVAL_MS);
    if (key.lastUsedAt !== null && key.lastUsedAt.getTime() > threshold.getTime()) {
      return;
    }
    await this.db
      .update(agentApiKeys)
      .set({ lastUsedAt: now })
      .where(and(eq(agentApiKeys.id, key.id), or(isNull(agentApiKeys.lastUsedAt), lt(agentApiKeys.lastUsedAt, threshold))));
    await this.db
      .update(agents)
      .set({ lastObservedAt: now })
      .where(and(eq(agents.id, key.agentId), or(isNull(agents.lastObservedAt), lt(agents.lastObservedAt, threshold))));
  }
}

function activeAt(now: Date) {
  return and(isNull(agentApiKeys.revokedAt), or(isNull(agentApiKeys.expiresAt), gt(agentApiKeys.expiresAt, now)));
}
