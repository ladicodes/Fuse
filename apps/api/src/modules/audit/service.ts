import { and, desc, eq, lt, or } from "drizzle-orm";
import type { DbExecutor } from "../../db/client.js";
import { type AuditEvent, auditEvents } from "../../db/schema.js";
import { type Cursor, paginate } from "../../shared/pagination.js";
import { redactValue } from "../../shared/redact.js";
import type { AuditActor } from "../auth/principal.js";

export interface AuditEntry {
  organizationId?: string | null;
  actor: AuditActor;
  action: string;
  resourceType?: string;
  resourceId?: string;
  outcome?: "success" | "failure";
  requestId?: string;
  metadata?: Record<string, unknown>;
}

/**
 * Records an audit event. Call it with the same transaction handle as the state change it
 * describes, so the event and the change commit or roll back together.
 * Metadata is redacted before storage; never pass credentials, but redaction is a backstop.
 */
export async function recordAudit(db: DbExecutor, entry: AuditEntry): Promise<void> {
  await db.insert(auditEvents).values({
    organizationId: entry.organizationId ?? null,
    actorType: entry.actor.type,
    actorId: entry.actor.type === "user" || entry.actor.type === "agent" ? entry.actor.id : null,
    action: entry.action,
    resourceType: entry.resourceType ?? null,
    resourceId: entry.resourceId ?? null,
    outcome: entry.outcome ?? "success",
    requestId: entry.requestId ?? null,
    metadata: (redactValue(entry.metadata ?? {}) as Record<string, unknown>),
  });
}

export async function listOrganizationAuditEvents(
  db: DbExecutor,
  organizationId: string,
  options: { limit: number; cursor?: Cursor | undefined },
): Promise<{ items: AuditEvent[]; nextCursor: string | null }> {
  const { cursor, limit } = options;
  const rows = await db
    .select()
    .from(auditEvents)
    .where(
      and(
        eq(auditEvents.organizationId, organizationId),
        cursor === undefined
          ? undefined
          : or(
              lt(auditEvents.occurredAt, cursor.createdAt),
              and(eq(auditEvents.occurredAt, cursor.createdAt), lt(auditEvents.id, cursor.id)),
            ),
      ),
    )
    .orderBy(desc(auditEvents.occurredAt), desc(auditEvents.id))
    .limit(limit + 1);
  return paginate(rows, limit, (row) => ({ createdAt: row.occurredAt, id: row.id }));
}
