import { HEURISTIC_SIGNALS, INCIDENT_TYPES, SECURITY_MODES, SEVERITIES } from "@fuse/shared";
import { z } from "zod";
import type { RouteContext, ZodApp } from "../../app-types.js";
import { HEURISTIC_BLOCK_SEVERITIES, INCIDENT_STATUS_VALUES } from "../../db/schema.js";
import { agentOf, userOf } from "../../plugins/authentication.js";
import { costlyRateLimit } from "../../plugins/security.js";
import { decodeCursor, paginationQuery } from "../../shared/pagination.js";
import { envelope, idParams, isoTimestamp, pageEnvelope, standardErrors, uuid } from "../../shared/schemas.js";
import { adminTransactionSchema } from "../onchain/routes.js";
import { jsonSafe } from "../onchain/admin-transactions.js";
import { researchView } from "../research/service.js";
import { paymentBody } from "../transactions/routes.js";
import { reasonView } from "../transactions/service.js";
import { incidentView } from "./incidents.js";
import { type EffectiveSettings, settingsUpdateSchema, thresholdsSchema } from "./settings.js";

const userSecurity = [{ userSession: [] }];
const agentSecurity = [{ agentApiKey: [] }];

const settingsSchema = z.object({
  organizationId: z.uuid(),
  mode: z.enum(SECURITY_MODES),
  heuristicBlockSeverity: z.enum(HEURISTIC_BLOCK_SEVERITIES),
  aiBlockScore: z.number().int(),
  thresholds: thresholdsSchema,
  isDefault: z.boolean(),
  updatedAt: z.string().nullable(),
  modes: z.record(z.string(), z.string()),
});
const settingsView = (settings: EffectiveSettings) => ({
  ...settings,
  updatedAt: settings.updatedAt?.toISOString() ?? null,
  modes: {
    deterministic_only: "On-chain policy prechecks and deterministic heuristics only; no AI call.",
    advisory: "AI analysis is recorded (and can open incidents) but never blocks on its own; unavailability is recorded.",
    required: "AI analysis must succeed and pass; if it is unavailable, invalid or times out the payment is blocked (fail closed).",
  },
});

const incidentSchema = z.object({
  id: z.uuid(),
  organizationId: z.uuid(),
  agentId: z.uuid().nullable(),
  vaultId: z.uuid().nullable(),
  transactionRequestId: z.uuid().nullable(),
  type: z.enum(INCIDENT_TYPES),
  severity: z.enum(SEVERITIES),
  status: z.enum(INCIDENT_STATUS_VALUES),
  origin: z.string().describe("deterministic_violation | backend_blocked | ai_flagged | onchain_failure | simulated_demonstration"),
  detectionSource: z.string(),
  reasonCodes: z.array(z.string()),
  title: z.string(),
  evidence: z.record(z.string(), z.unknown()),
  occurrenceCount: z.number().int().describe("Repeats merged into this open incident (flood protection)"),
  observedSignature: z.string().nullable(),
  paymentOutcome: z.enum(["blocked", "confirmed", "pending", "failed", "expired", "unknown"]).nullable().describe("Current state of the related payment request"),
  firstSeenAt: z.string(),
  lastSeenAt: z.string(),
  acknowledgedAt: z.string().nullable(),
  acknowledgedByUserId: z.uuid().nullable(),
  resolvedAt: z.string().nullable(),
  resolvedByUserId: z.uuid().nullable(),
  resolutionNote: z.string().nullable(),
  createdAt: z.string(),
});

const rangeQuery = { from: isoTimestamp.optional(), to: isoTimestamp.optional() };
const toDate = (value: string | undefined) => (value === undefined ? undefined : new Date(value));

const researchSchema = z.object({
  id: z.uuid(),
  url: z.string(),
  provenance: z.enum(["firecrawl", "fixture"]),
  simulated: z.boolean().describe("true = controlled demonstration fixture, not live web content"),
  title: z.string().nullable(),
  content: z.string(),
  contentSha256: z.string(),
  truncated: z.boolean(),
  sourceStatusCode: z.number().int().nullable(),
  fetchedAt: z.string(),
});

export function registerSecurityRoutes(app: ZodApp, ctx: RouteContext): void {
  const { services, guards } = ctx;

  // ---------------------------------------------------------------- settings (owner-only writes)

  app.get(
    "/api/v1/organizations/:id/security-settings",
    { schema: { tags: ["security"], summary: "Effective security mode and heuristic thresholds", security: userSecurity, params: idParams, response: { 200: envelope(settingsSchema), ...standardErrors } }, preHandler: guards.requireUser },
    async (request) => ({ data: settingsView(await services.security.settings.get(userOf(request), request.params.id)) }),
  );

  app.put(
    "/api/v1/organizations/:id/security-settings",
    {
      schema: {
        tags: ["security"],
        summary: "Change the security mode / thresholds (owner only)",
        description: "Only organization OWNERS (user sessions) can change the mode. Agents cannot change or downgrade it: agent credentials are rejected here and payment requests reject unknown fields.",
        security: userSecurity,
        params: idParams,
        body: settingsUpdateSchema,
        response: { 200: envelope(settingsSchema), ...standardErrors },
      },
      preHandler: guards.requireUser,
    },
    async (request) => ({ data: settingsView(await services.security.settings.update(userOf(request), request.params.id, request.body, request.id)) }),
  );

  app.get(
    "/api/v1/security/status",
    {
      schema: {
        tags: ["security"],
        summary: "Which security integrations are configured on this server (no secrets)",
        security: userSecurity,
        response: {
          200: envelope(z.object({ ai: z.object({ configured: z.boolean(), provider: z.string().nullable(), model: z.string().nullable(), live: z.boolean() }), research: z.object({ firecrawl: z.string(), fixtures: z.string(), maxContentChars: z.number().int() }), heuristics: z.array(z.object({ code: z.string(), category: z.string(), defaultSeverity: z.string() })) })),
          ...standardErrors,
        },
      },
      preHandler: guards.requireUser,
    },
    async () => ({
      data: {
        ai: { configured: services.security.engine.ai.configured, ...services.security.engine.ai.describe() },
        research: services.research.status(),
        heuristics: Object.entries(HEURISTIC_SIGNALS).map(([code, value]) => ({ code, category: value.category, defaultSeverity: value.severity })),
      },
    }),
  );

  // ---------------------------------------------------------------- analysis (agent, dry run)

  app.post(
    "/api/v1/security/analyze",
    {
      schema: {
        tags: ["security"],
        summary: "Dry-run security analysis of a proposed payment (nothing persisted, no incident)",
        description: "Same evaluation as /transactions/prepare (on-chain policy prechecks, heuristics, AI per mode). idempotencyKey is optional here.",
        security: agentSecurity,
        body: paymentBody.partial({ idempotencyKey: true }),
        response: { 200: envelope(z.object({ allowed: z.boolean(), reason: z.object({ code: z.string(), message: z.string(), guaranteed: z.boolean() }).nullable(), assessment: z.record(z.string(), z.unknown()) })), ...standardErrors },
      },
      config: costlyRateLimit(ctx.config),
      preHandler: guards.requireAgent,
    },
    async (request) => {
      const { evaluation } = await services.payments.validate(agentOf(request), { ...request.body, idempotencyKey: request.body.idempotencyKey ?? "security-analyze-dry-run" });
      return { data: { allowed: evaluation.blockReason === null, reason: reasonView(evaluation.blockReason), assessment: jsonSafe(evaluation.assessment).value as Record<string, unknown> } };
    },
  );

  // ---------------------------------------------------------------- incidents

  app.get(
    "/api/v1/security/incidents",
    {
      schema: {
        tags: ["security"],
        summary: "List security incidents (newest activity first)",
        security: userSecurity,
        querystring: z.object({
          organizationId: uuid,
          severity: z.enum(SEVERITIES).optional(),
          status: z.enum(INCIDENT_STATUS_VALUES).optional(),
          type: z.enum(INCIDENT_TYPES).optional(),
          agentId: uuid.optional(),
          vaultId: uuid.optional(),
          ...rangeQuery,
          ...paginationQuery,
        }),
        response: { 200: pageEnvelope(incidentSchema), ...standardErrors },
      },
      preHandler: guards.requireUser,
    },
    async (request) => {
      const q = request.query;
      const page = await services.security.incidents.list(userOf(request), {
        organizationId: q.organizationId,
        severity: q.severity,
        status: q.status,
        type: q.type,
        agentId: q.agentId,
        vaultId: q.vaultId,
        from: toDate(q.from),
        to: toDate(q.to),
        limit: q.limit,
        cursor: q.cursor === undefined ? undefined : decodeCursor(q.cursor),
      });
      return { data: page.items.map(incidentView), meta: { nextCursor: page.nextCursor, limit: q.limit } };
    },
  );

  app.get(
    "/api/v1/security/incidents/:id",
    { schema: { tags: ["security"], summary: "Incident detail", security: userSecurity, params: idParams, response: { 200: envelope(incidentSchema), ...standardErrors } }, preHandler: guards.requireUser },
    async (request) => ({ data: incidentView(await services.security.incidents.get(userOf(request), request.params.id)) }),
  );

  app.post(
    "/api/v1/security/incidents/:id/acknowledge",
    { schema: { tags: ["security"], summary: "Acknowledge an open incident (owner or operator)", security: userSecurity, params: idParams, response: { 200: envelope(incidentSchema), ...standardErrors } }, preHandler: guards.requireUser },
    async (request) => ({ data: incidentView(await services.security.incidents.acknowledge(userOf(request), request.params.id, request.id)) }),
  );

  app.post(
    "/api/v1/security/incidents/:id/resolve",
    {
      schema: { tags: ["security"], summary: "Resolve an incident (owner or operator)", security: userSecurity, params: idParams, body: z.object({ note: z.string().trim().max(1000).optional() }).strict(), response: { 200: envelope(incidentSchema), ...standardErrors } },
      preHandler: guards.requireUser,
    },
    async (request) => ({ data: incidentView(await services.security.incidents.resolve(userOf(request), request.params.id, request.body.note, request.id)) }),
  );

  app.get(
    "/api/v1/security/summary",
    {
      schema: {
        tags: ["security"],
        summary: "Incident counts by severity, status, type and origin",
        security: userSecurity,
        querystring: z.object({ organizationId: uuid, ...rangeQuery }),
        response: { 200: envelope(z.record(z.string(), z.unknown())), ...standardErrors },
      },
      preHandler: guards.requireUser,
    },
    async (request) => {
      await services.security.settings.get(userOf(request), request.query.organizationId); // authorization (security:read)
      return { data: await services.security.incidents.summary(request.query.organizationId, { from: toDate(request.query.from), to: toDate(request.query.to) }) };
    },
  );

  // ---------------------------------------------------------------- emergency controls

  app.post(
    "/api/v1/agents/:id/emergency-stop",
    {
      schema: {
        tags: ["security"],
        summary: "Emergency stop: suspend API access now and PREPARE on-chain pause/revoke",
        description:
          "Backend suspension (agent disabled, optional key revocation) is effective immediately but does NOT change on-chain authority. On-chain pause/revoke transactions are only prepared: the vault owner's wallet must sign each one (POST /admin-transactions/:id/submit) and it is effective only when confirmed. Owners and operators may call this; resuming is owner-only.",
        security: userSecurity,
        params: idParams,
        body: z.object({ onchainAction: z.enum(["pause", "revoke", "none"]).default("pause"), revokeApiKeys: z.boolean().default(false) }).strict(),
        response: {
          200: envelope(
            z.object({
              agentId: z.uuid(),
              backend: z.object({ agentStatus: z.string(), apiKeysRevoked: z.number().int(), effective: z.literal(true), scope: z.string(), note: z.string() }),
              onchain: z.array(
                z.object({
                  policyId: z.uuid(),
                  vaultId: z.uuid(),
                  vaultLabel: z.string(),
                  action: z.enum(["pause", "revoke"]),
                  liveStatus: z.string().nullable(),
                  skipped: z.string().nullable(),
                  adminTransaction: adminTransactionSchema.nullable(),
                  effective: z.literal(false),
                  note: z.string().nullable(),
                }),
              ),
              warnings: z.array(z.string()),
            }),
          ),
          ...standardErrors,
        },
      },
      preHandler: guards.requireUser,
    },
    async (request) => ({ data: await services.security.emergency.stopAgent(userOf(request), request.params.id, request.body, request.id) }),
  );

  // ---------------------------------------------------------------- research (agent)

  app.post(
    "/api/v1/agent/research",
    {
      schema: {
        tags: ["security"],
        summary: "Retrieve external content for the agent (Firecrawl, or a labelled fixture://)",
        description:
          "Live URLs must be public https destinations (SSRF-guarded) and require FIRECRAWL_API_KEY. `fixture://vendor-pricing` and `fixture://vendor-pricing-poisoned` are controlled demonstration documents (provenance `fixture`). Pass the returned id in a payment's `context.researchIds` so the security engine analyses exactly what was read.",
        security: agentSecurity,
        body: z
          .object({
            url: z.string().min(1).max(2048),
            fixtureParams: z.object({ merchant: z.string().max(64).optional(), attacker: z.string().max(64).optional() }).strict().optional(),
          })
          .strict(),
        response: { 201: envelope(researchSchema), ...standardErrors },
      },
      config: costlyRateLimit(ctx.config),
      preHandler: guards.requireAgent,
    },
    async (request, reply) => {
      const doc = await services.research.fetch(agentOf(request), request.body, request.id);
      return reply.status(201).send({ data: researchView(doc) });
    },
  );

  app.get(
    "/api/v1/agent/research/:id",
    { schema: { tags: ["security"], summary: "A research document retrieved by this agent", security: agentSecurity, params: idParams, response: { 200: envelope(researchSchema), ...standardErrors } }, preHandler: guards.requireAgent },
    async (request) => ({ data: researchView(await services.research.get(agentOf(request), request.params.id)) }),
  );
}
