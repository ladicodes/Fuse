import { and, desc, eq, gte, inArray, ne } from "drizzle-orm";
import {
  maxSeverity,
  type PolicyReasonCode,
  type RiskLevel,
  riskLevelForSeverity,
  RISK_LEVELS,
  type SecurityMode,
  type SecurityReasonCode,
  type SecuritySignal,
  type Severity,
  severityRank,
} from "@fuse/shared";
import type { Database } from "../../db/client.js";
import { researchDocuments, transactionRequests } from "../../db/schema.js";
import type { Allowance } from "../../blockchain/allowance.js";
import type { PolicyState } from "../../blockchain/chain.js";
import type { Clock } from "../../shared/clock.js";
import { sha256Hex } from "../../shared/crypto.js";
import { notFound } from "../../shared/errors.js";
import { type AiAnalyzer, type AiAssessment, aiSignals, boundContent } from "./ai/analyzer.js";
import { behavioralSignals, type HistoryEntry } from "./behavioral.js";
import { type ContentItem, contextualSignals } from "./contextual.js";
import type { EffectiveSettings, SecuritySettingsService } from "./settings.js";
import { policySignal } from "./signals.js";

/** Optional context an agent attaches to a payment request for security analysis. */
export interface PaymentSecurityContext {
  task?: string | undefined;
  expectedRecipient?: string | undefined;
  externalContent?: { source: string; content: string }[] | undefined;
  researchIds?: string[] | undefined;
}

export interface EngineInput {
  organizationId: string;
  agentId: string;
  vaultId: string;
  recipient: string;
  mint: string;
  amount: bigint;
  purpose: string;
  idempotencyKey: string;
  context: PaymentSecurityContext | null;
  policy: PolicyState | null;
  allowance: Allowance | null;
  /** First deterministic (on-chain-mirrored) rule the payment violates, if any. */
  policyViolation: { reason: PolicyReasonCode; detail: Record<string, unknown> | null } | null;
  /** Request being re-evaluated (excluded from its own history). */
  excludeRequestId?: string | undefined;
}

export type BlockedBy = "policy" | "heuristic" | "ai" | "ai_unavailable";

export interface Assessment {
  version: 1;
  evaluatedAt: string;
  mode: SecurityMode;
  settings: Pick<EffectiveSettings, "heuristicBlockSeverity" | "aiBlockScore" | "isDefault">;
  decision: "allow" | "block";
  /** PolicyReasonCode (guaranteed) or SecurityReasonCode (heuristic, backend-only). */
  reasonCode: PolicyReasonCode | SecurityReasonCode | null;
  blockedBy: BlockedBy | null;
  /** All reasons that would independently block, in priority order. */
  blockingReasons: string[];
  riskLevel: RiskLevel;
  signals: SecuritySignal[];
  ai: AiAssessment;
  inputs: {
    items: { label: string; provenance: ContentItem["provenance"]; chars: number; truncated: boolean; sha256: string }[];
    researchIds: string[];
    /** true when any analysed content is a controlled demonstration fixture. */
    simulatedInputs: boolean;
  };
  guarantee: string;
}

export const GUARANTEE_NOTE =
  "On-chain policy rules are enforced by the Solana program for every submitter. Heuristic and AI decisions are enforced by the Fuse backend only: a holder of the agent's signer key can bypass them by submitting directly, but stays bound by the on-chain policy.";

const MAX_SIGNALS = 30;
const HISTORY_LIMIT = 200;
const CONTENT_SCAN_LIMIT = 50_000;

/**
 * The security engine (docs/SECURITY_ENGINE.md). Pure aggregation over:
 * 1. deterministic policy validation (mirrors the program; guaranteed),
 * 2. behavioral heuristics (agent history),
 * 3. deterministic contextual scanning (content/task),
 * 4. contextual AI analysis (mode-dependent),
 * then a decision. It never signs, never changes policies and never approves anything the
 * deterministic or on-chain rules reject.
 */
export class SecurityEngine {
  public constructor(
    private readonly db: Database,
    private readonly settings: SecuritySettingsService,
    private readonly analyzer: AiAnalyzer,
    private readonly clock: Clock,
    private readonly maxAiInputChars: number,
  ) {}

  public get ai(): AiAnalyzer {
    return this.analyzer;
  }

  public async assess(input: EngineInput): Promise<Assessment> {
    const now = this.clock.now();
    const settings = await this.settings.effective(input.organizationId);
    const items = await this.contentItems(input);
    const signals: SecuritySignal[] = [];

    if (input.policyViolation !== null) signals.push(policySignal(input.policyViolation.reason, input.policyViolation.detail ?? {}));

    const history = await this.history(input, settings, now);
    signals.push(
      ...behavioralSignals(
        history,
        { vaultId: input.vaultId, recipient: input.recipient, amount: input.amount, purpose: input.purpose, idempotencyKey: input.idempotencyKey, maxPerPayment: input.policy?.maxPerPayment ?? null, now },
        settings.thresholds,
      ),
    );
    signals.push(
      ...contextualSignals({
        recipient: input.recipient,
        amount: input.amount,
        purpose: input.purpose,
        task: input.context?.task ?? null,
        expectedRecipient: input.context?.expectedRecipient ?? null,
        items,
      }),
    );

    // --- AI (contextual) -------------------------------------------------------------------
    let ai: AiAssessment;
    if (settings.mode === "deterministic_only") ai = this.analyzer.skipped("security mode is deterministic_only");
    else if (input.policyViolation !== null) ai = this.analyzer.skipped("a hard policy violation already blocks this payment");
    else {
      ai = await this.analyzer.analyze({
        payment: { amountBaseUnits: input.amount.toString(), mintDecimals: null, mint: input.mint, recipient: input.recipient, purpose: input.purpose },
        policy: {
          maxPerPayment: input.policy?.maxPerPayment.toString() ?? null,
          remainingDaily: input.allowance?.remainingDaily.toString() ?? null,
          recipientMode: input.policy?.recipientMode ?? null,
          recipientAllowlisted: input.policy === null ? null : input.policy.recipientMode === "unrestricted" || input.policy.allowlist.includes(input.recipient),
        },
        task: input.context?.task ?? null,
        expectedRecipient: input.context?.expectedRecipient ?? null,
        content: boundContent(items, this.maxAiInputChars),
        deterministicSignals: signals.map((signal) => ({ code: signal.code, severity: signal.severity })),
      });
      if (ai.result !== null) signals.push(...aiSignals(ai.result));
    }

    // --- Decision --------------------------------------------------------------------------
    const blocking: { by: BlockedBy; reason: PolicyReasonCode | SecurityReasonCode }[] = [];
    if (input.policyViolation !== null) blocking.push({ by: "policy", reason: input.policyViolation.reason });

    const heuristic = signals.filter((signal) => signal.source === "behavioral_heuristic" || signal.source === "contextual_scanner");
    if (settings.heuristicBlockSeverity !== "off") {
      const floor = severityRank(settings.heuristicBlockSeverity);
      const over = heuristic.filter((signal) => severityRank(signal.severity) >= floor);
      if (over.length > 0) {
        const contextual = over.some((signal) => signal.category === "contextual");
        blocking.push({ by: "heuristic", reason: contextual ? "SECURITY_CONTEXT_BLOCK" : "SECURITY_BEHAVIOR_BLOCK" });
      }
    }
    if (settings.mode === "required" && input.policyViolation === null) {
      if (ai.availability !== "available" || ai.result === null) blocking.push({ by: "ai_unavailable", reason: "SECURITY_ANALYSIS_UNAVAILABLE" });
      else if (ai.result.recommendation === "BLOCK" || ai.result.riskScore >= settings.aiBlockScore) blocking.push({ by: "ai", reason: "SECURITY_AI_BLOCK" });
    }
    // Advisory mode: AI output is recorded and can raise an incident, but never blocks by itself.

    const first = blocking[0];
    const severities: Severity[] = signals.map((signal) => signal.severity);
    const aiLevel = ai.result?.riskLevel ?? "LOW";
    const signalLevel = riskLevelForSeverity(maxSeverity(severities));
    const riskLevel = RISK_LEVELS[Math.max(RISK_LEVELS.indexOf(aiLevel), RISK_LEVELS.indexOf(signalLevel))] ?? "LOW";

    return {
      version: 1,
      evaluatedAt: now.toISOString(),
      mode: settings.mode,
      settings: { heuristicBlockSeverity: settings.heuristicBlockSeverity, aiBlockScore: settings.aiBlockScore, isDefault: settings.isDefault },
      decision: first === undefined ? "allow" : "block",
      reasonCode: first?.reason ?? null,
      blockedBy: first?.by ?? null,
      blockingReasons: blocking.map((entry) => entry.reason),
      riskLevel,
      signals: signals.slice(0, MAX_SIGNALS),
      ai,
      inputs: {
        items: items.map((item) => ({ label: item.label, provenance: item.provenance, chars: item.content.length, truncated: item.truncated, sha256: sha256Hex(item.content) })),
        researchIds: input.context?.researchIds ?? [],
        simulatedInputs: items.some((item) => item.provenance === "fixture"),
      },
      guarantee: GUARANTEE_NOTE,
    };
  }

  /** Bounded recent history of this agent (indexed by agent_id, created_at). */
  private async history(input: EngineInput, settings: EffectiveSettings, now: Date): Promise<HistoryEntry[]> {
    const since = new Date(now.getTime() - settings.thresholds.historyWindowDays * 86_400_000);
    const rows = await this.db
      .select({
        id: transactionRequests.id,
        vaultId: transactionRequests.vaultId,
        state: transactionRequests.state,
        reasonCode: transactionRequests.reasonCode,
        recipient: transactionRequests.recipient,
        amount: transactionRequests.amount,
        purpose: transactionRequests.purpose,
        idempotencyKey: transactionRequests.idempotencyKey,
        createdAt: transactionRequests.createdAt,
      })
      .from(transactionRequests)
      .where(
        and(
          eq(transactionRequests.agentId, input.agentId),
          eq(transactionRequests.organizationId, input.organizationId),
          gte(transactionRequests.createdAt, since),
          input.excludeRequestId === undefined ? undefined : ne(transactionRequests.id, input.excludeRequestId),
        ),
      )
      .orderBy(desc(transactionRequests.createdAt))
      .limit(HISTORY_LIMIT);
    return rows.map((row) => ({ ...row, amount: BigInt(row.amount) }));
  }

  /** Task, agent-supplied content and Fuse-fetched research (agent-scoped), each bounded. */
  private async contentItems(input: EngineInput): Promise<ContentItem[]> {
    const items: ContentItem[] = [];
    const context = input.context;
    if (context === null) return items;
    if (context.task !== undefined) items.push({ label: "task", provenance: "agent_task", content: context.task, truncated: false });
    (context.externalContent ?? []).forEach((entry, index) => {
      items.push({
        label: `external:${String(index)}:${entry.source.replace(/[^A-Za-z0-9._:/-]/g, "").slice(0, 80)}`,
        provenance: "agent_supplied",
        content: entry.content.slice(0, CONTENT_SCAN_LIMIT),
        truncated: entry.content.length > CONTENT_SCAN_LIMIT,
      });
    });
    const ids = [...new Set(context.researchIds ?? [])];
    if (ids.length > 0) {
      const docs = await this.db
        .select()
        .from(researchDocuments)
        .where(and(inArray(researchDocuments.id, ids), eq(researchDocuments.agentId, input.agentId), eq(researchDocuments.organizationId, input.organizationId)));
      // An agent may only reference research it retrieved itself.
      if (docs.length !== ids.length) throw notFound("Research document");
      for (const doc of docs) items.push({ label: `research:${doc.id}`, provenance: doc.provenance, content: doc.content, truncated: doc.truncated });
    }
    return items;
  }
}
