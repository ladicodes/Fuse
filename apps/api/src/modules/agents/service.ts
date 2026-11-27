import { and, desc, eq, lt, or } from "drizzle-orm";
import type { Database, DbExecutor } from "../../db/client.js";
import { type Agent, agents } from "../../db/schema.js";
import { AppError, notFound, PG_UNIQUE_VIOLATION, pgCode, pgConstraint } from "../../shared/errors.js";
import { type Cursor, paginate } from "../../shared/pagination.js";
import type { Metadata } from "../../shared/schemas.js";
import { recordAudit } from "../audit/service.js";
import type { UserPrincipal } from "../auth/principal.js";
import type { Permission } from "../organizations/permissions.js";
import { requireOrganizationPermission } from "../organizations/service.js";

export interface CreateAgentInput {
  organizationId: string;
  name: string;
  description?: string | null | undefined;
  metadata?: Metadata | undefined;
}

export interface UpdateAgentInput {
  name?: string | undefined;
  description?: string | null | undefined;
  metadata?: Metadata | undefined;
  status?: "active" | "disabled" | undefined;
}

/**
 * Agent registry. Registering or updating an agent here grants NO on-chain authority: delegated
 * spending is created only by a vault-owner-signed Solana transaction (Part 2). `status` controls
 * off-chain API access only.
 */
export class AgentService {
  public constructor(private readonly db: Database) {}

  public async create(actor: UserPrincipal, input: CreateAgentInput, requestId: string): Promise<Agent> {
    return this.db.transaction(async (tx) => {
      await requireOrganizationPermission(tx, actor.userId, input.organizationId, "agents:create", { lock: true });
      let agent: Agent | undefined;
      try {
        [agent] = await tx
          .insert(agents)
          .values({
            organizationId: input.organizationId,
            name: input.name,
            description: input.description ?? null,
            metadata: input.metadata ?? {},
            createdByUserId: actor.userId,
          })
          .returning();
      } catch (error) {
        throw mapAgentWriteError(error);
      }
      if (agent === undefined) {
        throw new Error("agent insert returned no row");
      }
      await recordAudit(tx, {
        organizationId: agent.organizationId,
        actor: { type: "user", id: actor.userId },
        action: "agent.created",
        resourceType: "agent",
        resourceId: agent.id,
        requestId,
        metadata: { name: agent.name },
      });
      return agent;
    });
  }

  public async list(
    actor: UserPrincipal,
    organizationId: string,
    options: { limit: number; cursor?: Cursor | undefined; status?: "active" | "disabled" | undefined },
  ): Promise<{ items: Agent[]; nextCursor: string | null }> {
    await requireOrganizationPermission(this.db, actor.userId, organizationId, "agents:read");
    const { cursor, limit } = options;
    const rows = await this.db
      .select()
      .from(agents)
      .where(
        and(
          eq(agents.organizationId, organizationId),
          options.status === undefined ? undefined : eq(agents.status, options.status),
          cursor === undefined
            ? undefined
            : or(lt(agents.createdAt, cursor.createdAt), and(eq(agents.createdAt, cursor.createdAt), lt(agents.id, cursor.id))),
        ),
      )
      .orderBy(desc(agents.createdAt), desc(agents.id))
      .limit(limit + 1);
    return paginate(rows, limit, (row) => ({ createdAt: row.createdAt, id: row.id }));
  }

  public async get(actor: UserPrincipal, agentId: string): Promise<Agent> {
    return loadAuthorizedAgent(this.db, actor, agentId, "agents:read");
  }

  public async update(actor: UserPrincipal, agentId: string, input: UpdateAgentInput, requestId: string): Promise<Agent> {
    return this.db.transaction(async (tx) => {
      const current = await loadAuthorizedAgent(tx, actor, agentId, "agents:update", true);
      if (input.status !== undefined && input.status !== current.status) {
        // Disabling is a containment action (operators may do it); re-enabling restores
        // capability and is owner-only.
        await requireOrganizationPermission(
          tx,
          actor.userId,
          current.organizationId,
          input.status === "disabled" ? "agents:disable" : "agents:enable",
          { lock: true, resource: "Agent" },
        );
      }
      const changes: Partial<typeof agents.$inferInsert> = {};
      if (input.name !== undefined && input.name !== current.name) changes.name = input.name;
      if (input.description !== undefined && input.description !== current.description) changes.description = input.description;
      if (input.metadata !== undefined) changes.metadata = input.metadata;
      if (input.status !== undefined && input.status !== current.status) changes.status = input.status;
      if (Object.keys(changes).length === 0) {
        return current;
      }
      let updated: Agent | undefined;
      try {
        [updated] = await tx.update(agents).set(changes).where(eq(agents.id, agentId)).returning();
      } catch (error) {
        throw mapAgentWriteError(error);
      }
      if (updated === undefined) {
        throw notFound("Agent");
      }
      await recordAudit(tx, {
        organizationId: current.organizationId,
        actor: { type: "user", id: actor.userId },
        action: changes.status === undefined ? "agent.updated" : changes.status === "disabled" ? "agent.disabled" : "agent.enabled",
        resourceType: "agent",
        resourceId: agentId,
        requestId,
        metadata: { changedFields: Object.keys(changes) },
      });
      return updated;
    });
  }

  /** For agent-principal endpoints: an agent can only ever read itself. */
  public async getSelf(agentId: string, organizationId: string): Promise<Agent> {
    const [agent] = await this.db
      .select()
      .from(agents)
      .where(and(eq(agents.id, agentId), eq(agents.organizationId, organizationId)));
    if (agent === undefined) {
      throw notFound("Agent");
    }
    return agent;
  }
}

/**
 * Loads an agent and enforces that the caller may access it. Agents outside the caller's
 * organizations are reported as NOT_FOUND (no cross-tenant existence oracle).
 */
export async function loadAuthorizedAgent(
  db: DbExecutor,
  actor: UserPrincipal,
  agentId: string,
  permission: Permission,
  lock = false,
): Promise<Agent> {
  const query = db.select().from(agents).where(eq(agents.id, agentId));
  const [agent] = lock ? await query.for("update") : await query;
  if (agent === undefined) {
    throw notFound("Agent");
  }
  await requireOrganizationPermission(db, actor.userId, agent.organizationId, permission, { lock, resource: "Agent" });
  return agent;
}

function mapAgentWriteError(error: unknown): unknown {
  if (pgCode(error) === PG_UNIQUE_VIOLATION && pgConstraint(error) === "agents_organization_name_unique") {
    return new AppError("AGENT_NAME_TAKEN", "An agent with this name already exists in the organization");
  }
  return error;
}
