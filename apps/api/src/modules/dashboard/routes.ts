import { z } from "zod";
import type { RouteContext, ZodApp } from "../../app-types.js";
import { userOf } from "../../plugins/authentication.js";
import { decodeCursor, paginationQuery } from "../../shared/pagination.js";
import { envelope, isoTimestamp, standardErrors, uuid } from "../../shared/schemas.js";

const userSecurity = [{ userSession: [] }];
const rangeQuery = { from: isoTimestamp.optional(), to: isoTimestamp.optional() };
const toDate = (value: string | undefined) => (value === undefined ? undefined : new Date(value));
const loose = envelope(z.record(z.string(), z.unknown()));

const pageOf = z.object({ data: z.array(z.record(z.string(), z.unknown())), meta: z.object({ nextCursor: z.string().nullable(), limit: z.number().int(), chain: z.object({ available: z.boolean(), slot: z.string().nullable() }) }) });

const activityItem = z.object({
  id: z.uuid(),
  occurredAt: z.string(),
  type: z.string(),
  category: z.enum(["agent", "credential", "vault", "policy", "payment", "security", "emergency"]),
  action: z.string(),
  outcome: z.enum(["success", "failure"]),
  effective: z.boolean().nullable().describe("true only for OBSERVED outcomes; prepared-but-unsigned owner actions are false"),
  actor: z.object({ type: z.string(), id: z.string().nullable() }),
  resource: z.object({ type: z.string().nullable(), id: z.string().nullable() }),
  details: z.record(z.string(), z.unknown()),
});

export function registerDashboardRoutes(app: ZodApp, ctx: RouteContext): void {
  const { services, guards } = ctx;
  const dashboard = services.dashboard;

  app.get(
    "/api/v1/dashboard/overview",
    {
      schema: {
        tags: ["dashboard"],
        summary: "Organization overview: balances per mint, authorization, payments, incidents",
        description: "All amounts are base-unit strings grouped by mint (never summed across mints, no fiat values). `blockedRequestedVolumeBaseUnits` is requested-and-refused volume, not 'losses prevented'.",
        security: userSecurity,
        querystring: z.object({ organizationId: uuid, ...rangeQuery }),
        response: { 200: loose, ...standardErrors },
      },
      preHandler: guards.requireUser,
    },
    async (request) => ({ data: await dashboard.overview(userOf(request), request.query.organizationId, { from: toDate(request.query.from), to: toDate(request.query.to) }) }),
  );

  app.get(
    "/api/v1/dashboard/spending",
    {
      schema: {
        tags: ["dashboard"],
        summary: "Confirmed, blocked-requested (raw and distinct), pending and direct-observed volume per mint, with a daily series",
        security: userSecurity,
        querystring: z.object({ organizationId: uuid, vaultId: uuid.optional(), agentId: uuid.optional(), ...rangeQuery }),
        response: { 200: loose, ...standardErrors },
      },
      preHandler: guards.requireUser,
    },
    async (request) => {
      const q = request.query;
      return { data: await dashboard.spending(userOf(request), q.organizationId, { from: toDate(q.from), to: toDate(q.to) }, { vaultId: q.vaultId, agentId: q.agentId }) };
    },
  );

  app.get(
    "/api/v1/dashboard/security",
    {
      schema: {
        tags: ["dashboard"],
        summary: "Security activity: incidents, blocked requests by reason (guaranteed vs heuristic), AI availability, indexer coverage",
        security: userSecurity,
        querystring: z.object({ organizationId: uuid, ...rangeQuery }),
        response: { 200: loose, ...standardErrors },
      },
      preHandler: guards.requireUser,
    },
    async (request) => ({ data: await dashboard.security(userOf(request), request.query.organizationId, { from: toDate(request.query.from), to: toDate(request.query.to) }) }),
  );

  app.get(
    "/api/v1/dashboard/agents",
    {
      schema: { tags: ["dashboard"], summary: "Agent management: API status, delegations with live on-chain status and allowance, request counts, open incidents", security: userSecurity, querystring: z.object({ organizationId: uuid, ...paginationQuery }), response: { 200: pageOf, ...standardErrors } },
      preHandler: guards.requireUser,
    },
    async (request) => {
      const q = request.query;
      const page = await dashboard.agents(userOf(request), q.organizationId, { limit: q.limit, cursor: q.cursor === undefined ? undefined : decodeCursor(q.cursor) });
      return { data: page.items, meta: { nextCursor: page.nextCursor, limit: q.limit, chain: page.chain } };
    },
  );

  app.get(
    "/api/v1/dashboard/vaults",
    {
      schema: { tags: ["dashboard"], summary: "Vault management: live balance and status, delegations, Fuse and direct payment volume", security: userSecurity, querystring: z.object({ organizationId: uuid, ...paginationQuery }), response: { 200: pageOf, ...standardErrors } },
      preHandler: guards.requireUser,
    },
    async (request) => {
      const q = request.query;
      const page = await dashboard.vaults(userOf(request), q.organizationId, { limit: q.limit, cursor: q.cursor === undefined ? undefined : decodeCursor(q.cursor) });
      return { data: page.items, meta: { nextCursor: page.nextCursor, limit: q.limit, chain: page.chain } };
    },
  );

  app.get(
    "/api/v1/dashboard/activity",
    {
      schema: {
        tags: ["dashboard"],
        summary: "Chronological activity feed (poll with `after` = previous nextCursor)",
        description: "Without `after`: the latest `limit` events, oldest first. With `after`: events strictly after the cursor. Events appear after a short settle delay (~2 s) so late-committing writes are never skipped. Poll every few seconds; ids are stable.",
        security: userSecurity,
        querystring: z.object({ organizationId: uuid, after: z.string().min(1).max(512).optional(), limit: z.coerce.number().int().min(1).max(100).default(50) }),
        response: { 200: z.object({ data: z.array(activityItem), meta: z.object({ nextCursor: z.string().nullable(), hasMore: z.boolean(), settledBefore: z.string(), limit: z.number().int() }) }), ...standardErrors },
      },
      preHandler: guards.requireUser,
    },
    async (request) => {
      const q = request.query;
      const page = await dashboard.activity(userOf(request), q.organizationId, { after: q.after === undefined ? undefined : decodeCursor(q.after), limit: q.limit });
      return { data: page.items, meta: { nextCursor: page.nextCursor, hasMore: page.hasMore, settledBefore: page.settledBefore, limit: q.limit } };
    },
  );
}
