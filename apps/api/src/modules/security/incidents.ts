import { and, count, desc, eq, gte, inArray, lt, lte, or, sql } from "drizzle-orm";
import type { IncidentType, Severity } from "@fuse/shared";
import type { Database, DbExecutor } from "../../db/client.js";
import {
  type INCIDENT_ORIGIN_VALUES,
  INCIDENT_SEVERITY_VALUES,
  type INCIDENT_SOURCE_VALUES,
  type INCIDENT_STATUS_VALUES,
  type SecurityIncident,
  securityIncidents,
  type TransactionRequest,
  transactionRequests,
} from "../../db/schema.js";
import type { Clock } from "../../shared/clock.js";
import { AppError, notFound } from "../../shared/errors.js";
import { type Cursor, paginate } from "../../shared/pagination.js";
import { redactValue, scrubUntrusted } from "../../shared/redact.js";
import { recordAudit } from "../audit/service.js";
import type { UserPrincipal } from "../auth/principal.js";
import { requireOrganizationPermission } from "../organizations/service.js";
import type { Assessment } from "./engine.js";
import { POLICY_SIGNAL_MAP } from "./signals.js";

export type IncidentOrigin = (typeof INCIDENT_ORIGIN_VALUES)[number];
export type IncidentSourceValue = (typeof INCIDENT_SOURCE_VALUES)[number];
export type IncidentStatus = (typeof INCIDENT_STATUS_VALUES)[number];

export interface NewIncident {
  organizationId: string;
  agentId: string | null;
  vaultId: string | null;
  transactionRequestId: string | null;
  type: IncidentType;
  severity: Severity;
  origin: IncidentOrigin;
  detectionSource: IncidentSourceValue;
  reasonCodes: string[];
  title: string;
  evidence: Record<string, unknown>;
  /** Merges repeats into one open incident (flood protection). */
  dedupKey: string;
  observedSignature?: string | null;
}

const MAX_EVIDENCE_BYTES = 6000;
const INJECTION_CODES = new Set(["PROMPT_INJECTION_PATTERN", "PAYMENT_REDIRECTION_INSTRUCTION", "AMOUNT_ESCALATION_INSTRUCTION", "SECURITY_BYPASS_REQUEST", "CONTENT_SOURCED_RECIPIENT", "UNEXPECTED_RECIPIENT_CHANGE", "AI_PROMPT_INJECTION", "AI_SUSPICIOUS_RECIPIENT_CHANGE", "AI_SECURITY_BYPASS_ATTEMPT"]);

/** Redacts credentials/key material and bounds evidence size (truncating deterministically). */
export function boundEvidence(evidence: Record<string, unknown>): Record<string, unknown> {
  const scrub = (value: unknown): unknown => {
    if (typeof value === "string") return scrubUntrusted(value).slice(0, 500);
    if (Array.isArray(value)) return value.slice(0, 20).map(scrub);
    if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).slice(0, 40).map(([key, entry]) => [key, scrub(entry)]));
    return typeof value === "bigint" ? value.toString() : value;
  };
  const redacted = scrub(redactValue(JSON.parse(JSON.stringify(evidence, (_key, value: unknown) => (typeof value === "bigint" ? value.toString() : value))))) as Record<string, unknown>;
  const serialized = JSON.stringify(redacted);
  if (Buffer.byteLength(serialized, "utf8") <= MAX_EVIDENCE_BYTES) return redacted;
  return { truncated: true, summary: serialized.slice(0, MAX_EVIDENCE_BYTES - 200) };
}

export interface IncidentFilters {
  organizationId: string;
  severity?: Severity | undefined;
  status?: IncidentStatus | undefined;
  type?: IncidentType | undefined;
  agentId?: string | undefined;
  vaultId?: string | undefined;
  from?: Date | undefined;
  to?: Date | undefined;
  limit: number;
  cursor?: Cursor | undefined;
}

export class IncidentService {
  public constructor(
    private readonly db: Database,
    private readonly clock: Clock,
  ) {}

  /**
   * Creates an incident or merges it into the open one with the same dedup key. Emits an audit
   * event only when a NEW incident is opened (the activity feed reads audit events).
   */
  public async record(db: DbExecutor, incident: NewIncident): Promise<{ id: string; created: boolean }> {
    const now = this.clock.now();
    const values = {
      ...incident,
      reasonCodes: [...new Set(incident.reasonCodes)].slice(0, 16),
      title: incident.title.slice(0, 200),
      evidence: boundEvidence(incident.evidence),
      dedupKey: incident.dedupKey.slice(0, 300),
      observedSignature: incident.observedSignature ?? null,
      firstSeenAt: now,
      lastSeenAt: now,
      createdAt: now,
    };
    const [row] = await db
      .insert(securityIncidents)
      .values(values)
      .onConflictDoUpdate({
        target: [securityIncidents.organizationId, securityIncidents.dedupKey],
        targetWhere: sql`${securityIncidents.status} <> 'resolved'`,
        set: {
          occurrenceCount: sql`${securityIncidents.occurrenceCount} + 1`,
          lastSeenAt: now,
          evidence: values.evidence,
          transactionRequestId: values.transactionRequestId,
          observedSignature: values.observedSignature,
        },
      })
      .returning({ id: securityIncidents.id, created: sql<boolean>`(xmax = 0)` });
    if (row === undefined) throw new Error("incident upsert returned no row");
    if (row.created) {
      await recordAudit(db, {
        organizationId: incident.organizationId,
        actor: { type: "system" },
        action: "security.incident_opened",
        outcome: "success",
        resourceType: "security_incident",
        resourceId: row.id,
        metadata: { type: incident.type, severity: incident.severity, origin: incident.origin, agentId: incident.agentId, vaultId: incident.vaultId, transactionRequestId: incident.transactionRequestId },
      });
    }
    return row;
  }

  /** Incidents implied by a security assessment of a persisted request. */
  public async recordForAssessment(db: DbExecutor, request: TransactionRequest, assessment: Assessment): Promise<void> {
    const base = { organizationId: request.organizationId, agentId: request.agentId, vaultId: request.vaultId, transactionRequestId: request.id };
    const evidence = {
      request: { amount: request.amount, recipient: request.recipient, mint: request.mint, purpose: request.purpose, state: request.state },
      mode: assessment.mode,
      decision: assessment.decision,
      blockingReasons: assessment.blockingReasons,
      signals: assessment.signals.map((signal) => ({ code: signal.code, kind: signal.kind, severity: signal.severity, source: signal.source, evidence: signal.evidence })),
      ai: { availability: assessment.ai.availability, provider: assessment.ai.provider, live: assessment.ai.live, riskScore: assessment.ai.result?.riskScore ?? null, recommendation: assessment.ai.result?.recommendation ?? null, explanation: assessment.ai.result?.explanation ?? null },
      inputs: assessment.inputs,
      enforcement: assessment.blockedBy === "policy" ? "guaranteed: the Solana program rejects this payment for any submitter" : assessment.decision === "block" ? "backend only: a direct on-chain submission within policy would not be stopped by this block" : "not blocked",
    };
    const simulated = assessment.inputs.simulatedInputs;
    const signalCodes = assessment.signals.map((signal) => signal.code);

    if (assessment.blockedBy === "policy" && assessment.reasonCode !== null) {
      const mapped = POLICY_SIGNAL_MAP[assessment.reasonCode as keyof typeof POLICY_SIGNAL_MAP] as (typeof POLICY_SIGNAL_MAP)[keyof typeof POLICY_SIGNAL_MAP] | undefined;
      if (mapped !== undefined && mapped.incident !== null) {
        await this.record(db, {
          ...base,
          type: mapped.incident,
          severity: mapped.severity,
          origin: "deterministic_violation",
          detectionSource: "deterministic_policy",
          reasonCodes: [assessment.reasonCode],
          title: `Blocked payment: ${assessment.reasonCode}`,
          evidence,
          dedupKey: `policy:${assessment.reasonCode}:${request.agentId}:${request.vaultId}`,
        });
      }
    } else if (assessment.decision === "block" && assessment.reasonCode !== null) {
      const injection = signalCodes.some((code) => INJECTION_CODES.has(code));
      const type: IncidentType =
        assessment.blockedBy === "ai_unavailable" ? "security_analysis_unavailable" : assessment.blockedBy === "ai" ? (injection ? "potential_prompt_injection" : "ai_flagged_payment") : injection ? "potential_prompt_injection" : "suspicious_payment_pattern";
      const source: IncidentSourceValue = assessment.blockedBy === "ai" || assessment.blockedBy === "ai_unavailable" ? "ai_analysis" : signalCodes.some((code) => INJECTION_CODES.has(code)) ? "contextual_scanner" : "behavioral_heuristic";
      await this.record(db, {
        ...base,
        type,
        severity: type === "security_analysis_unavailable" ? "medium" : "high",
        origin: simulated ? "simulated_demonstration" : "backend_blocked",
        detectionSource: source,
        reasonCodes: [assessment.reasonCode, ...signalCodes.filter((code) => code !== assessment.reasonCode)].slice(0, 16),
        title: simulated ? `Blocked payment (controlled demonstration content): ${assessment.reasonCode}` : `Blocked payment: ${assessment.reasonCode}`,
        evidence,
        dedupKey: `security:${type}:${request.agentId}:${request.vaultId}:${request.recipient}`,
      });
    } else if (assessment.decision === "allow" && assessment.ai.result !== null && (assessment.ai.result.recommendation === "BLOCK" || assessment.ai.result.riskLevel === "HIGH" || assessment.ai.result.riskLevel === "CRITICAL")) {
      // Advisory: AI flagged the payment but did not (and may not) block it.
      await this.record(db, {
        ...base,
        type: "ai_flagged_payment",
        severity: assessment.ai.result.riskLevel === "CRITICAL" ? "high" : "medium",
        origin: simulated ? "simulated_demonstration" : "ai_flagged",
        detectionSource: "ai_analysis",
        reasonCodes: signalCodes.filter((code) => code.startsWith("AI_")).length > 0 ? signalCodes.filter((code) => code.startsWith("AI_")) : ["AI_FLAGGED"],
        title: "AI flagged a payment that was allowed (advisory mode)",
        evidence,
        dedupKey: `advisory:${request.agentId}:${request.vaultId}:${request.recipient}`,
      });
    }

    if (signalCodes.includes("REPEATED_BLOCKED_ATTEMPTS")) {
      await this.record(db, {
        ...base,
        type: "repeated_rejected_attempts",
        severity: "high",
        origin: assessment.blockedBy === "policy" ? "deterministic_violation" : "backend_blocked",
        detectionSource: "behavioral_heuristic",
        reasonCodes: ["REPEATED_BLOCKED_ATTEMPTS"],
        title: "Repeated rejected payment attempts by this agent",
        evidence: { signals: assessment.signals.filter((signal) => signal.code === "REPEATED_BLOCKED_ATTEMPTS").map((signal) => signal.evidence) },
        dedupKey: `repeated:${request.agentId}`,
      });
    }
  }

  /** Simulation predicted an on-chain rejection (advisory signal; nothing was signed). */
  public async recordSimulationRejection(db: DbExecutor, request: TransactionRequest, reason: string, simulation: Record<string, unknown>): Promise<void> {
    const mapped = (POLICY_SIGNAL_MAP as Record<string, (typeof POLICY_SIGNAL_MAP)[keyof typeof POLICY_SIGNAL_MAP] | undefined>)[reason];
    await this.record(db, {
      organizationId: request.organizationId,
      agentId: request.agentId,
      vaultId: request.vaultId,
      transactionRequestId: request.id,
      type: mapped !== undefined && mapped.incident !== null && reason !== "SIMULATION_FAILED" ? mapped.incident : "simulation_failure",
      severity: mapped?.severity === "high" ? "high" : "low",
      origin: reason === "SIMULATION_FAILED" ? "backend_blocked" : "deterministic_violation",
      detectionSource: "simulation",
      reasonCodes: [reason],
      title: `Simulation predicted an on-chain rejection: ${reason}`,
      evidence: { request: { amount: request.amount, recipient: request.recipient }, simulation },
      dedupKey: `simulation:${reason}:${request.agentId}:${request.vaultId}`,
    });
  }

  /**
   * A transaction OBSERVED on-chain as failed. Only observed transactions are recorded —
   * Fuse never fabricates incidents for transactions it did not see.
   */
  public async recordOnchainFailure(
    db: DbExecutor,
    input: { organizationId: string; agentId: string | null; vaultId: string; transactionRequestId: string | null; signature: string; slot: bigint; programError: { code: number; name: string; reason: string | null } | null; origin: "fuse" | "direct" },
  ): Promise<void> {
    const reason = input.programError?.reason ?? input.programError?.name ?? "ONCHAIN_FAILURE";
    const mapped = (POLICY_SIGNAL_MAP as Record<string, (typeof POLICY_SIGNAL_MAP)[keyof typeof POLICY_SIGNAL_MAP] | undefined>)[reason];
    await this.record(db, {
      organizationId: input.organizationId,
      agentId: input.agentId,
      vaultId: input.vaultId,
      transactionRequestId: input.transactionRequestId,
      type: "onchain_payment_failure",
      severity: input.origin === "direct" && mapped !== undefined && mapped.severity === "high" ? "high" : "medium",
      origin: "onchain_failure",
      detectionSource: "onchain_observation",
      reasonCodes: [reason],
      title: input.origin === "direct" ? `Direct on-chain payment rejected by the program: ${reason}` : `Payment failed on-chain: ${reason}`,
      evidence: { signature: input.signature, slot: input.slot.toString(), programError: input.programError, submittedVia: input.origin === "direct" ? "direct (bypassed the Fuse API)" : "Fuse API" },
      dedupKey: `onchain:${input.origin}:${reason}:${input.agentId ?? "unknown"}:${input.vaultId}`,
      observedSignature: input.signature,
    });
  }

  // ------------------------------------------------------------------ reads & triage

  public async list(actor: UserPrincipal, filters: IncidentFilters) {
    await requireOrganizationPermission(this.db, actor.userId, filters.organizationId, "security:read");
    const { cursor, limit } = filters;
    const rows = await this.db
      .select({ incident: securityIncidents, requestState: transactionRequests.state })
      .from(securityIncidents)
      .leftJoin(transactionRequests, eq(transactionRequests.id, securityIncidents.transactionRequestId))
      .where(
        and(
          eq(securityIncidents.organizationId, filters.organizationId),
          filters.severity === undefined ? undefined : eq(securityIncidents.severity, filters.severity),
          filters.status === undefined ? undefined : eq(securityIncidents.status, filters.status),
          filters.type === undefined ? undefined : eq(securityIncidents.type, filters.type),
          filters.agentId === undefined ? undefined : eq(securityIncidents.agentId, filters.agentId),
          filters.vaultId === undefined ? undefined : eq(securityIncidents.vaultId, filters.vaultId),
          filters.from === undefined ? undefined : gte(securityIncidents.lastSeenAt, filters.from),
          filters.to === undefined ? undefined : lte(securityIncidents.lastSeenAt, filters.to),
          cursor === undefined ? undefined : or(lt(securityIncidents.lastSeenAt, cursor.createdAt), and(eq(securityIncidents.lastSeenAt, cursor.createdAt), lt(securityIncidents.id, cursor.id))),
        ),
      )
      .orderBy(desc(securityIncidents.lastSeenAt), desc(securityIncidents.id))
      .limit(limit + 1);
    return paginate(rows, limit, (row) => ({ createdAt: row.incident.lastSeenAt, id: row.incident.id }));
  }

  public async get(actor: UserPrincipal, id: string) {
    const [row] = await this.db
      .select({ incident: securityIncidents, requestState: transactionRequests.state })
      .from(securityIncidents)
      .leftJoin(transactionRequests, eq(transactionRequests.id, securityIncidents.transactionRequestId))
      .where(eq(securityIncidents.id, id));
    if (row === undefined) throw notFound("Incident");
    await requireOrganizationPermission(this.db, actor.userId, row.incident.organizationId, "security:read", { resource: "Incident" });
    return row;
  }

  public async acknowledge(actor: UserPrincipal, id: string, requestId: string) {
    const { incident } = await this.get(actor, id);
    await requireOrganizationPermission(this.db, actor.userId, incident.organizationId, "security:triage", { resource: "Incident" });
    if (incident.status !== "open") throw new AppError("INVALID_STATE", `Incident is ${incident.status}`);
    await this.db.transaction(async (tx) => {
      const updated = await tx
        .update(securityIncidents)
        .set({ status: "acknowledged", acknowledgedAt: this.clock.now(), acknowledgedByUserId: actor.userId })
        .where(and(eq(securityIncidents.id, id), eq(securityIncidents.status, "open")))
        .returning({ id: securityIncidents.id });
      if (updated.length === 0) throw new AppError("INVALID_STATE", "Incident changed concurrently");
      await this.audit(tx, actor, incident, "security.incident_acknowledged", requestId, {});
    });
    return this.get(actor, id);
  }

  public async resolve(actor: UserPrincipal, id: string, note: string | undefined, requestId: string) {
    const { incident } = await this.get(actor, id);
    await requireOrganizationPermission(this.db, actor.userId, incident.organizationId, "security:triage", { resource: "Incident" });
    if (incident.status === "resolved") throw new AppError("INVALID_STATE", "Incident is already resolved");
    await this.db.transaction(async (tx) => {
      const updated = await tx
        .update(securityIncidents)
        .set({ status: "resolved", resolvedAt: this.clock.now(), resolvedByUserId: actor.userId, resolutionNote: note ?? null })
        .where(and(eq(securityIncidents.id, id), inArray(securityIncidents.status, ["open", "acknowledged"])))
        .returning({ id: securityIncidents.id });
      if (updated.length === 0) throw new AppError("INVALID_STATE", "Incident changed concurrently");
      await this.audit(tx, actor, incident, "security.incident_resolved", requestId, { note: note === undefined ? null : note.slice(0, 200) });
    });
    return this.get(actor, id);
  }

  /** Aggregates in SQL (no per-row reads). */
  public async summary(organizationId: string, range: { from?: Date | undefined; to?: Date | undefined }) {
    const where = and(
      eq(securityIncidents.organizationId, organizationId),
      range.from === undefined ? undefined : gte(securityIncidents.lastSeenAt, range.from),
      range.to === undefined ? undefined : lte(securityIncidents.lastSeenAt, range.to),
    );
    const grouped = await this.db
      .select({ severity: securityIncidents.severity, status: securityIncidents.status, type: securityIncidents.type, origin: securityIncidents.origin, incidents: count(), occurrences: sql<string>`sum(${securityIncidents.occurrenceCount})` })
      .from(securityIncidents)
      .where(where)
      .groupBy(securityIncidents.severity, securityIncidents.status, securityIncidents.type, securityIncidents.origin);
    const zero = () => Object.fromEntries(INCIDENT_SEVERITY_VALUES.map((value) => [value, 0])) as Record<Severity, number>;
    const bySeverity = zero();
    const openBySeverity = zero();
    const byStatus: Record<string, number> = { open: 0, acknowledged: 0, resolved: 0 };
    const byType: Record<string, number> = {};
    const byOrigin: Record<string, number> = {};
    let occurrences = 0;
    for (const row of grouped) {
      bySeverity[row.severity] += row.incidents;
      if (row.status !== "resolved") openBySeverity[row.severity] += row.incidents;
      byStatus[row.status] = (byStatus[row.status] ?? 0) + row.incidents;
      byType[row.type] = (byType[row.type] ?? 0) + row.incidents;
      byOrigin[row.origin] = (byOrigin[row.origin] ?? 0) + row.incidents;
      occurrences += Number(row.occurrences);
    }
    return { total: Object.values(byStatus).reduce((a, b) => a + b, 0), occurrences, bySeverity, unresolvedBySeverity: openBySeverity, byStatus, byType, byOrigin };
  }

  private async audit(db: DbExecutor, actor: UserPrincipal, incident: SecurityIncident, action: string, requestId: string, metadata: Record<string, unknown>) {
    await recordAudit(db, {
      organizationId: incident.organizationId,
      actor: { type: "user", id: actor.userId },
      action,
      outcome: "success",
      resourceType: "security_incident",
      resourceId: incident.id,
      requestId,
      metadata: { ...metadata, type: incident.type, severity: incident.severity },
    });
  }
}

/** Payment outcome of the related request, so the UI never conflates "flagged" with "lost". */
export function paymentOutcome(state: string | null): "blocked" | "confirmed" | "pending" | "failed" | "expired" | "unknown" | null {
  if (state === null) return null;
  switch (state) {
    case "BLOCKED":
      return "blocked";
    case "CONFIRMED":
      return "confirmed";
    case "FAILED":
      return "failed";
    case "EXPIRED":
      return "expired";
    case "UNKNOWN":
      return "unknown";
    default:
      return "pending";
  }
}

export function incidentView(row: { incident: SecurityIncident; requestState: string | null }) {
  const incident = row.incident;
  return {
    id: incident.id,
    organizationId: incident.organizationId,
    agentId: incident.agentId,
    vaultId: incident.vaultId,
    transactionRequestId: incident.transactionRequestId,
    type: incident.type,
    severity: incident.severity,
    status: incident.status,
    origin: incident.origin,
    detectionSource: incident.detectionSource,
    reasonCodes: incident.reasonCodes,
    title: incident.title,
    evidence: incident.evidence,
    occurrenceCount: incident.occurrenceCount,
    observedSignature: incident.observedSignature,
    paymentOutcome: paymentOutcome(row.requestState),
    firstSeenAt: incident.firstSeenAt.toISOString(),
    lastSeenAt: incident.lastSeenAt.toISOString(),
    acknowledgedAt: incident.acknowledgedAt?.toISOString() ?? null,
    acknowledgedByUserId: incident.acknowledgedByUserId,
    resolvedAt: incident.resolvedAt?.toISOString() ?? null,
    resolvedByUserId: incident.resolvedByUserId,
    resolutionNote: incident.resolutionNote,
    createdAt: incident.createdAt.toISOString(),
  };
}
