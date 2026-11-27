import { z } from "zod";
import type { RouteContext, ZodApp } from "../../app-types.js";
import { agentOf, userOf } from "../../plugins/authentication.js";
import { authRateLimit } from "../../plugins/security.js";
import { decodeCursor, paginationQuery } from "../../shared/pagination.js";
import {
  base58Signature,
  envelope,
  idParams,
  metadataSchema,
  pageEnvelope,
  signerAddress,
  standardErrors,
  toIso,
  uuid,
} from "../../shared/schemas.js";
import { agentSchema, agentView, challengeSchema } from "../../shared/views.js";

const agentName = z.string().trim().min(1).max(100);
const agentDescription = z.string().trim().max(1000).nullable();
const security = [{ userSession: [] }];

const createAgentBody = z.object({
  organizationId: uuid,
  name: agentName,
  description: agentDescription.optional(),
  metadata: metadataSchema.optional(),
});

const updateAgentBody = z
  .object({
    name: agentName.optional(),
    description: agentDescription.optional(),
    metadata: metadataSchema.optional(),
    status: z
      .enum(["active", "disabled"])
      .optional()
      .describe("Off-chain API access. Disabling: owner/operator. Re-enabling: owner only. Does not affect on-chain authority."),
  })
  .refine((body) => Object.values(body).some((value) => value !== undefined), "At least one field must be provided");

export function registerAgentRoutes(app: ZodApp, ctx: RouteContext): void {
  const { services, guards, config } = ctx;
  const preHandler = guards.requireUser;

  app.post(
    "/api/v1/agents",
    {
      schema: {
        tags: ["agents"],
        summary: "Register an agent (no on-chain authority is granted)",
        security,
        body: createAgentBody,
        response: { 201: envelope(agentSchema), ...standardErrors },
      },
      preHandler,
    },
    async (request, reply) => {
      const agent = await services.agents.create(userOf(request), request.body, request.id);
      return reply.status(201).send({ data: agentView(agent) });
    },
  );

  app.get(
    "/api/v1/agents",
    {
      schema: {
        tags: ["agents"],
        summary: "List agents of an organization",
        security,
        querystring: z.object({
          organizationId: uuid,
          status: z.enum(["active", "disabled"]).optional(),
          ...paginationQuery,
        }),
        response: { 200: pageEnvelope(agentSchema), ...standardErrors },
      },
      preHandler,
    },
    async (request) => {
      const { organizationId, status, limit, cursor } = request.query;
      const page = await services.agents.list(userOf(request), organizationId, {
        limit,
        status,
        cursor: cursor === undefined ? undefined : decodeCursor(cursor),
      });
      return { data: page.items.map(agentView), meta: { nextCursor: page.nextCursor, limit } };
    },
  );

  app.get(
    "/api/v1/agents/:id",
    {
      schema: {
        tags: ["agents"],
        summary: "Get an agent",
        security,
        params: idParams,
        response: { 200: envelope(agentSchema), ...standardErrors },
      },
      preHandler,
    },
    async (request) => ({ data: agentView(await services.agents.get(userOf(request), request.params.id)) }),
  );

  app.patch(
    "/api/v1/agents/:id",
    {
      schema: {
        tags: ["agents"],
        summary: "Update agent metadata or off-chain status",
        security,
        params: idParams,
        body: updateAgentBody,
        response: { 200: envelope(agentSchema), ...standardErrors },
      },
      preHandler,
    },
    async (request) => ({
      data: agentView(await services.agents.update(userOf(request), request.params.id, request.body, request.id)),
    }),
  );

  app.post(
    "/api/v1/agents/:id/signer-key/challenge",
    {
      schema: {
        tags: ["agents"],
        summary: "Start delegated signer key association (proof of possession)",
        description:
          "Returns a message that the agent's signer key must sign. Owner only. The key must not be a human user wallet " +
          "and must not be bound to another agent. Association records the key; it grants no on-chain authority.",
        security,
        params: idParams,
        body: z.object({ publicKey: signerAddress }),
        response: { 201: envelope(challengeSchema), ...standardErrors },
      },
      config: authRateLimit(config),
      preHandler,
    },
    async (request, reply) => {
      const challenge = await services.auth.issueChallenge({
        action: "associate_agent_key",
        address: request.body.publicKey,
        actor: userOf(request),
        agentId: request.params.id,
        requestId: request.id,
      });
      return reply.status(201).send({
        data: { ...challenge, issuedAt: toIso(challenge.issuedAt), expiresAt: toIso(challenge.expiresAt) },
      });
    },
  );

  app.post(
    "/api/v1/agents/:id/signer-key/verify",
    {
      schema: {
        tags: ["agents"],
        summary: "Complete delegated signer key association",
        security,
        params: idParams,
        body: z.object({ challengeId: uuid, signature: base58Signature }),
        response: { 200: envelope(agentSchema), ...standardErrors },
      },
      config: authRateLimit(config),
      preHandler,
    },
    async (request) => {
      const agent = await services.auth.bindAgentSignerKey({
        actor: userOf(request),
        agentId: request.params.id,
        challengeId: request.body.challengeId,
        signature: request.body.signature,
        requestId: request.id,
      });
      return { data: agentView(agent) };
    },
  );

  // ------------------------------------------------------------ agent-principal endpoints

  app.get(
    "/api/v1/agent/me",
    {
      schema: {
        tags: ["agent"],
        summary: "The authenticated agent (agent API key only)",
        security: [{ agentApiKey: [] }],
        response: {
          200: envelope(z.object({ agent: agentSchema, apiKeyId: z.uuid() })),
          ...standardErrors,
        },
      },
      preHandler: guards.requireAgent,
    },
    async (request) => {
      const principal = agentOf(request);
      const agent = await services.agents.getSelf(principal.agentId, principal.organizationId);
      return { data: { agent: agentView(agent), apiKeyId: principal.apiKeyId } };
    },
  );
}
