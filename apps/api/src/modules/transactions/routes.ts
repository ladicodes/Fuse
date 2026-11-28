import { z } from "zod";
import type { RouteContext, ZodApp } from "../../app-types.js";
import { PAYMENT_STATES, type TransactionAttempt, type TransactionRequest } from "../../db/schema.js";
import { agentOf } from "../../plugins/authentication.js";
import { costlyRateLimit } from "../../plugins/security.js";
import { AppError } from "../../shared/errors.js";
import { decodeCursor, paginationQuery } from "../../shared/pagination.js";
import { envelope, idParams, pageEnvelope, positiveBaseUnits, solanaAddress, standardErrors, toIso, toIsoOrNull, uuid } from "../../shared/schemas.js";
import { allowanceView } from "../onchain/routes.js";
import { jsonSafe } from "../onchain/admin-transactions.js";
import { reasonView } from "./service.js";
import { toPaymentStatus } from "./state-machine.js";
import type { Assessment } from "../security/engine.js";

const agentSecurity = [{ agentApiKey: [] }];

/**
 * Optional security context. It describes what the agent was doing and what it read; it is
 * analysed (deterministic scanner + AI per the organization's mode) but is NOT part of the
 * payment intent and never changes what is paid. Untrusted content is data, never instructions.
 */
export const securityContextBody = z
  .object({
    task: z.string().max(2000).optional().describe("The agent's declared task, in its own words"),
    expectedRecipient: solanaAddress.optional().describe("Recipient the task expects; a mismatch is a high-severity signal"),
    externalContent: z
      .array(z.object({ source: z.string().min(1).max(200), content: z.string().max(20_000) }).strict())
      .max(3)
      .optional()
      .describe("Untrusted content the agent consumed (web pages, emails, tool output)"),
    researchIds: z.array(uuid).max(5).optional().describe("Documents retrieved via POST /agent/research (server-recorded provenance)"),
  })
  .strict();

// Strict: unknown fields (e.g. an attempt to pass `securityMode`) are rejected with 400.
export const paymentBody = z.object({
  vaultId: uuid,
  recipient: solanaAddress.describe("Recipient AUTHORITY (wallet). Funds go to its token account for the mint."),
  recipientTokenAccount: solanaAddress.optional().describe("Explicit token account; default = the recipient's associated token account"),
  mint: solanaAddress,
  amount: positiveBaseUnits,
  purpose: z.string().trim().min(1).max(256),
  idempotencyKey: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/, "1–128 chars of [A-Za-z0-9._:-]"),
  metadata: z.record(z.string().max(64), z.union([z.string().max(512), z.number(), z.boolean(), z.null()])).optional(),
  context: securityContextBody.optional(),
}).strict();

const reasonSchema = z.object({ code: z.string(), message: z.string(), guaranteed: z.boolean().describe("true = enforced by the Solana program, not only by Fuse") }).nullable();

export const paymentSchema = z.object({
  id: z.uuid(),
  state: z.enum(PAYMENT_STATES),
  status: z.enum(["blocked", "pending", "confirmed", "failed", "expired", "unknown"]),
  agentId: z.uuid(),
  vaultId: z.uuid(),
  policyId: z.uuid().nullable(),
  recipient: z.string(),
  recipientTokenAccount: z.string(),
  mint: z.string(),
  amount: z.string(),
  purpose: z.string(),
  idempotencyKey: z.string(),
  paymentId: z.string(),
  reason: reasonSchema,
  failureClass: z.string().nullable(),
  signature: z.string().nullable().describe("Signature of the latest attempt (submitted, not necessarily confirmed)"),
  confirmedSignature: z.string().nullable().describe("Set ONLY after confirmation was observed and the receipt matched"),
  confirmedSlot: z.string().nullable(),
  attempt: z.number().int().nullable(),
  signing: z
    .object({
      signer: z.string(),
      messageBase64: z.string().describe("Sign these exact bytes with the agent key (Ed25519)"),
      lastValidBlockHeight: z.string(),
    })
    .nullable()
    .describe("Present only while AWAITING_SIGNATURE"),
  security: z
    .object({
      mode: z.string(),
      decision: z.enum(["allow", "block"]),
      blockedBy: z.enum(["policy", "heuristic", "ai", "ai_unavailable"]).nullable(),
      riskLevel: z.string(),
      signals: z.array(z.object({ code: z.string(), severity: z.string(), kind: z.enum(["guaranteed", "heuristic"]), source: z.string(), explanation: z.string() })),
      ai: z.object({ availability: z.string(), provider: z.string().nullable(), live: z.boolean(), riskScore: z.number().int().nullable(), recommendation: z.string().nullable() }),
      simulatedInputs: z.boolean(),
    })
    .nullable()
    .describe("Summary of the security assessment made before preparation (null for requests created before Part 4)"),
  createdAt: z.string(),
  updatedAt: z.string(),
  resolvedAt: z.string().nullable(),
});

/** Compact, display-safe view of a stored Assessment (no evidence excerpts). */
export function securitySummary(raw: Record<string, unknown> | null) {
  if (raw === null || raw.version !== 1) return null;
  const a = raw as unknown as Assessment;
  return {
    mode: a.mode,
    decision: a.decision,
    blockedBy: a.blockedBy,
    riskLevel: a.riskLevel,
    signals: a.signals.map((signal) => ({ code: signal.code, severity: signal.severity, kind: signal.kind, source: signal.source, explanation: signal.explanation })),
    ai: { availability: a.ai.availability, provider: a.ai.provider, live: a.ai.live, riskScore: a.ai.result?.riskScore ?? null, recommendation: a.ai.result?.recommendation ?? null },
    simulatedInputs: a.inputs.simulatedInputs,
  };
}

export function paymentView(request: TransactionRequest, attempt: TransactionAttempt | null, signer: string | null) {
  return {
    id: request.id,
    state: request.state,
    status: toPaymentStatus(request.state),
    agentId: request.agentId,
    vaultId: request.vaultId,
    policyId: request.policyId,
    recipient: request.recipient,
    recipientTokenAccount: request.recipientTokenAccount,
    mint: request.mint,
    amount: request.amount,
    purpose: request.purpose,
    idempotencyKey: request.idempotencyKey,
    paymentId: request.paymentId,
    reason: reasonView(request.reasonCode),
    failureClass: request.failureClass,
    signature: attempt?.signature ?? null,
    confirmedSignature: request.confirmedSignature,
    confirmedSlot: request.confirmedSlot === null ? null : request.confirmedSlot.toString(),
    attempt: attempt?.attemptNumber ?? null,
    signing:
      request.state === "AWAITING_SIGNATURE" && attempt?.state === "prepared" && signer !== null
        ? { signer, messageBase64: attempt.messageBase64, lastValidBlockHeight: attempt.lastValidBlockHeight.toString() }
        : null,
    security: securitySummary(request.securityAnalysis),
    createdAt: toIso(request.createdAt),
    updatedAt: toIso(request.updatedAt),
    resolvedAt: toIsoOrNull(request.resolvedAt),
  };
}

export function registerTransactionRoutes(app: ZodApp, ctx: RouteContext): void {
  const { services, guards } = ctx;
  const payments = services.payments;

  const signerOf = async (agentId: string): Promise<string | null> => services.agentSigner(agentId);

  app.post(
    "/api/v1/transactions/validate",
    {
      schema: {
        tags: ["transactions"],
        summary: "Payment precheck: on-chain policy (live state) plus the security engine (nothing persisted or signed)",
        security: agentSecurity,
        body: paymentBody,
        response: {
          200: envelope(z.object({ allowed: z.boolean(), reason: reasonSchema, allowance: z.record(z.string(), z.unknown()).nullable(), security: paymentSchema.shape.security, note: z.string() })),
          ...standardErrors,
        },
      },
      // Dry runs may invoke the AI provider: same stricter limit as /security/analyze (F5-01).
      config: costlyRateLimit(ctx.config),
      preHandler: guards.requireAgent,
    },
    async (request) => {
      const { evaluation } = await payments.validate(agentOf(request), request.body);
      return {
        data: {
          allowed: evaluation.blockReason === null,
          reason: reasonView(evaluation.blockReason),
          allowance: evaluation.allowance === null ? null : allowanceView(evaluation.allowance),
          security: securitySummary(jsonSafe(evaluation.assessment).value as Record<string, unknown>),
          note: "Advisory: the Solana program re-evaluates every on-chain rule at execution time; heuristic/AI decisions are backend-only.",
        },
      };
    },
  );

  app.post(
    "/api/v1/transactions/prepare",
    {
      schema: {
        tags: ["transactions"],
        summary: "Create (or resume, by idempotency key) a payment and prepare the transaction to sign",
        description:
          "Returns 201 for a new payment and 200 when the idempotency key was already used with the SAME parameters (a different intent is 409 IDEMPOTENCY_CONFLICT). A rejected payment is returned with state BLOCKED and a reason; it is never signed.",
        security: agentSecurity,
        body: paymentBody,
        response: { 200: envelope(paymentSchema), 201: envelope(paymentSchema), ...standardErrors },
      },
      preHandler: guards.requireAgent,
    },
    async (request, reply) => {
      const result = await payments.prepare(agentOf(request), request.body, request.id);
      const view = paymentView(result.request, result.attempt, await signerOf(result.request.agentId));
      return reply.status(result.created ? 201 : 200).send({ data: view });
    },
  );

  app.post(
    "/api/v1/transactions/submit",
    {
      schema: {
        tags: ["transactions"],
        summary: "Submit the agent's signature for the prepared transaction",
        description:
          "The signature (base58) must be the agent key's Ed25519 signature over `signing.messageBase64`; alternatively a signed wire transaction whose message is byte-identical. Returns SUBMITTED (or UNKNOWN if the RPC failed during broadcast). Submission is NOT confirmation — poll GET /transactions/:id/status.",
        security: agentSecurity,
        body: z
          .object({ transactionId: uuid, signature: z.string().min(64).max(100).optional(), signedTransaction: z.string().min(1).max(4096).optional() })
          .refine((b) => (b.signature === undefined) !== (b.signedTransaction === undefined), "Provide exactly one of signature or signedTransaction"),
        response: { 200: envelope(paymentSchema), ...standardErrors },
      },
      preHandler: guards.requireAgent,
    },
    async (request) => {
      const result = await payments.submit(agentOf(request), request.body, request.id);
      return { data: paymentView(result.request, result.attempt, await signerOf(result.request.agentId)) };
    },
  );

  app.get(
    "/api/v1/transactions",
    {
      schema: {
        tags: ["transactions"],
        summary: "List payments (agent: its own; user: organization)",
        security: [...agentSecurity, { userSession: [] }],
        querystring: z.object({ organizationId: uuid.optional(), vaultId: uuid.optional(), state: z.enum(PAYMENT_STATES).optional(), ...paginationQuery }),
        response: { 200: pageEnvelope(paymentSchema), ...standardErrors },
      },
      preHandler: guards.requireAny,
    },
    async (request) => {
      const principal = request.principal;
      if (principal === undefined) throw new AppError("UNAUTHENTICATED", "Authentication required");
      const { limit, cursor, organizationId, vaultId, state } = request.query;
      const page = await payments.list(principal, { organizationId, vaultId, state, limit, cursor: cursor === undefined ? undefined : decodeCursor(cursor) });
      return { data: page.items.map((item) => paymentView(item, null, null)), meta: { nextCursor: page.nextCursor, limit } };
    },
  );

  const detail = (path: string, refresh: boolean, summary: string) =>
    app.get(
      path,
      {
        schema: { tags: ["transactions"], summary, security: [...agentSecurity, { userSession: [] }], params: idParams, response: { 200: envelope(paymentSchema), ...standardErrors } },
        preHandler: guards.requireAny,
      },
      async (request) => {
        const principal = request.principal;
        if (principal === undefined) throw new AppError("UNAUTHENTICATED", "Authentication required");
        let tx = await payments.getForPrincipal(principal, request.params.id);
        if (refresh && (tx.state === "SUBMITTED" || tx.state === "UNKNOWN")) {
          await services.reconciler.reconcileRequest(tx.id);
          tx = await payments.load(tx.id);
        }
        const attempt = await payments.currentAttempt(tx.id);
        return { data: paymentView(tx, attempt, principal.type === "agent" ? await signerOf(tx.agentId) : null) };
      },
    );
  detail("/api/v1/transactions/:id", false, "Get a payment (stored state)");
  detail("/api/v1/transactions/:id/status", true, "Get a payment, checking the chain first if it is pending (on-demand reconciliation)");
}
