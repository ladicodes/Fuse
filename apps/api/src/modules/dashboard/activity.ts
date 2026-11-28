import type { AuditEvent } from "../../db/schema.js";

/** Audit actions surfaced in the activity feed (everything else stays in the audit log only). */
export const ACTIVITY_ACTIONS = [
  "agent.created",
  "agent.signer_key_bound",
  "agent.disabled",
  "agent.enabled",
  "api_key.created",
  "api_key.revoked",
  "api_key.rotated",
  "vault.creation_prepared",
  "admin_transaction.prepared",
  "admin_transaction.confirmed",
  "admin_transaction.failed",
  "admin_transaction.expired",
  "payment.prepared",
  "payment.submitted",
  "payment.confirmed",
  "payment.blocked",
  "payment.failed",
  "payment.expired",
  "chain.direct_payment_observed",
  "chain.direct_payment_rejected",
  "security.incident_opened",
  "security.incident_acknowledged",
  "security.incident_resolved",
  "security.settings_updated",
  "emergency.agent_stop",
] as const;

const ADMIN_KIND_TYPES: Record<string, string> = {
  create_vault: "vault_created",
  deposit: "deposit",
  withdraw: "withdrawal",
  pause_vault: "vault_paused",
  resume_vault: "vault_resumed",
  delegate_agent: "delegation_granted",
  update_policy: "policy_updated",
  pause_agent: "agent_paused_onchain",
  resume_agent: "agent_resumed_onchain",
  revoke_agent: "agent_revoked_onchain",
};

const CONTAINMENT_KINDS = new Set(["pause_vault", "pause_agent", "revoke_agent"]);

export type ActivityCategory = "agent" | "credential" | "vault" | "policy" | "payment" | "security" | "emergency";

/**
 * Maps an audit event to a feed item. `effective` is true ONLY for observed outcomes: an admin
 * transaction counts as effective when Fuse observed it confirmed — a prepared pause/revoke is
 * reported as `emergency_action_prepared` with effective=false.
 */
export function activityView(event: Pick<AuditEvent, "id" | "occurredAt" | "action" | "actorType" | "actorId" | "resourceType" | "resourceId" | "outcome" | "metadata">) {
  const metadata = event.metadata;
  const kind = typeof metadata.kind === "string" ? metadata.kind : null;
  let type: string;
  let category: ActivityCategory;
  let effective: boolean | null = null;
  switch (event.action) {
    case "admin_transaction.confirmed":
      type = (kind !== null ? ADMIN_KIND_TYPES[kind] : undefined) ?? "admin_transaction_confirmed";
      category = kind === "update_policy" || kind === "delegate_agent" ? "policy" : kind !== null && CONTAINMENT_KINDS.has(kind) ? "emergency" : "vault";
      effective = true;
      break;
    case "admin_transaction.prepared":
      type = kind !== null && CONTAINMENT_KINDS.has(kind) ? "emergency_action_prepared" : "owner_transaction_prepared";
      category = kind !== null && CONTAINMENT_KINDS.has(kind) ? "emergency" : "vault";
      effective = false;
      break;
    case "admin_transaction.failed":
    case "admin_transaction.expired":
      type = "owner_transaction_not_applied";
      category = "vault";
      effective = false;
      break;
    case "agent.disabled":
      type = "agent_api_access_suspended";
      category = "emergency";
      effective = true;
      break;
    case "emergency.agent_stop":
      type = "emergency_stop";
      category = "emergency";
      break;
    default: {
      const [prefix, rest] = event.action.split(".", 2) as [string, string];
      type = `${prefix === "chain" ? "" : `${prefix}_`}${rest}`.replace(/^_/, "");
      category =
        prefix === "agent" ? "agent" : prefix === "api_key" ? "credential" : prefix === "payment" || prefix === "chain" ? "payment" : prefix === "security" ? "security" : prefix === "vault" ? "vault" : "agent";
    }
  }
  return {
    id: event.id,
    occurredAt: event.occurredAt.toISOString(),
    type,
    category,
    action: event.action,
    outcome: event.outcome,
    effective,
    actor: { type: event.actorType, id: event.actorId },
    resource: { type: event.resourceType, id: event.resourceId },
    details: pickDetails(metadata),
  };
}

const DETAIL_KEYS = ["kind", "amount", "vaultId", "agentId", "reason", "blockedBy", "recipient", "signature", "state", "type", "severity", "origin", "stage", "onchainAction", "revokedKeys", "transactionRequestId", "recipientTokenAccount", "programError"] as const;

function pickDetails(metadata: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of DETAIL_KEYS) if (metadata[key] !== undefined) out[key] = metadata[key];
  return out;
}
