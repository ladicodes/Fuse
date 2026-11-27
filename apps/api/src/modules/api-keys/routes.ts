import { z } from "zod";
import type { RouteContext, ZodApp } from "../../app-types.js";
import { userOf } from "../../plugins/authentication.js";
import { decodeCursor, paginationQuery } from "../../shared/pagination.js";
import { envelope, isoTimestamp, pageEnvelope, standardErrors, uuid } from "../../shared/schemas.js";
import { apiKeySchema, apiKeyView } from "../../shared/views.js";

const security = [{ userSession: [] }];
const keyName = z.string().trim().min(1).max(100);
const expiresAt = isoTimestamp
  .transform((value) => new Date(value))
  .optional()
  .describe("Optional absolute expiry (ISO-8601). Omit for a non-expiring key.");

const createdKeySchema = z.object({
  apiKey: apiKeySchema,
  secret: z
    .string()
    .describe("The full API key. Displayed ONLY in this response; Fuse stores only a keyed digest and cannot show it again."),
});

const agentParams = z.object({ id: uuid });
const keyParams = z.object({ id: uuid, keyId: uuid });

export function registerApiKeyRoutes(app: ZodApp, ctx: RouteContext): void {
  const { services, guards, clock } = ctx;
  const preHandler = guards.requireUser;

  app.post(
    "/api/v1/agents/:id/api-keys",
    {
      schema: {
        tags: ["api-keys"],
        summary: "Create an agent API key (owner). The secret is returned once.",
        security,
        params: agentParams,
        body: z.object({ name: keyName, expiresAt }),
        response: { 201: envelope(createdKeySchema), ...standardErrors },
      },
      preHandler,
    },
    async (request, reply) => {
      const created = await services.apiKeys.create(userOf(request), request.params.id, request.body, request.id);
      reply.header("cache-control", "no-store");
      return reply.status(201).send({ data: { apiKey: apiKeyView(created.key, clock.now()), secret: created.secret } });
    },
  );

  app.get(
    "/api/v1/agents/:id/api-keys",
    {
      schema: {
        tags: ["api-keys"],
        summary: "List an agent's API keys (metadata only, never secrets)",
        security,
        params: agentParams,
        querystring: z.object(paginationQuery),
        response: { 200: pageEnvelope(apiKeySchema), ...standardErrors },
      },
      preHandler,
    },
    async (request) => {
      const { limit, cursor } = request.query;
      const page = await services.apiKeys.list(userOf(request), request.params.id, {
        limit,
        cursor: cursor === undefined ? undefined : decodeCursor(cursor),
      });
      const now = clock.now();
      return { data: page.items.map((key) => apiKeyView(key, now)), meta: { nextCursor: page.nextCursor, limit } };
    },
  );

  app.post(
    "/api/v1/agents/:id/api-keys/:keyId/rotate",
    {
      schema: {
        tags: ["api-keys"],
        summary: "Rotate an API key (owner). Returns the successor secret once.",
        description:
          "Issues a successor key. With gracePeriodSeconds = 0 (default) the old key is revoked immediately; otherwise it " +
          "expires after the grace period (max 24h). A key can be rotated only once.",
        security,
        params: keyParams,
        body: z
          .object({
            gracePeriodSeconds: z.number().int().min(0).max(86_400).default(0),
            expiresAt,
            name: keyName.optional(),
          })
          .default({ gracePeriodSeconds: 0 }),
        response: {
          201: envelope(createdKeySchema.extend({ previous: apiKeySchema })),
          ...standardErrors,
        },
      },
      preHandler,
    },
    async (request, reply) => {
      const rotated = await services.apiKeys.rotate(
        userOf(request),
        request.params.id,
        request.params.keyId,
        request.body,
        request.id,
      );
      const now = clock.now();
      reply.header("cache-control", "no-store");
      return reply.status(201).send({
        data: { apiKey: apiKeyView(rotated.key, now), secret: rotated.secret, previous: apiKeyView(rotated.previous, now) },
      });
    },
  );

  app.delete(
    "/api/v1/agents/:id/api-keys/:keyId",
    {
      schema: {
        tags: ["api-keys"],
        summary: "Revoke an API key (owner or operator). Idempotent.",
        description: "Stops API authentication with this key immediately. Does NOT revoke on-chain delegated authority.",
        security,
        params: keyParams,
        response: { 200: envelope(apiKeySchema), ...standardErrors },
      },
      preHandler,
    },
    async (request) => {
      const key = await services.apiKeys.revoke(userOf(request), request.params.id, request.params.keyId, request.id);
      return { data: apiKeyView(key, clock.now()) };
    },
  );
}
