import { z } from "zod";
import type { RouteContext, ZodApp } from "../../app-types.js";
import { userOf } from "../../plugins/authentication.js";
import { decodeCursor, paginationQuery } from "../../shared/pagination.js";
import { envelope, idParams, pageEnvelope, solanaAddress, standardErrors, toIso, uuid } from "../../shared/schemas.js";
import { organizationSchema, organizationView, roleSchema } from "../../shared/views.js";
import { listOrganizationAuditEvents } from "../audit/service.js";
import { requireOrganizationPermission } from "./service.js";

const organizationName = z.string().trim().min(1).max(100);

const memberSchema = z.object({
  userId: z.uuid(),
  displayName: z.string().nullable(),
  primaryWallet: z.string().nullable(),
  role: roleSchema,
  createdAt: z.string(),
});

const memberView = (member: { userId: string; displayName: string | null; primaryWallet: string | null; role: "owner" | "operator"; createdAt: Date }) => ({
  ...member,
  createdAt: toIso(member.createdAt),
});

const auditEventSchema = z.object({
  id: z.uuid(),
  occurredAt: z.string(),
  actorType: z.enum(["user", "agent", "system", "anonymous"]),
  actorId: z.uuid().nullable(),
  action: z.string(),
  resourceType: z.string().nullable(),
  resourceId: z.string().nullable(),
  outcome: z.enum(["success", "failure"]),
  requestId: z.string().nullable(),
  metadata: z.record(z.string(), z.unknown()),
});

const security = [{ userSession: [] }];

export function registerOrganizationRoutes(app: ZodApp, ctx: RouteContext): void {
  const { services, guards, database } = ctx;
  const preHandler = guards.requireUser;

  app.post(
    "/api/v1/organizations",
    {
      schema: {
        tags: ["organizations"],
        summary: "Create an organization (caller becomes owner)",
        security,
        body: z.object({ name: organizationName }),
        response: { 201: envelope(organizationSchema), ...standardErrors },
      },
      preHandler,
    },
    async (request, reply) => {
      const view = await services.organizations.create(userOf(request), request.body.name, request.id);
      return reply.status(201).send({ data: organizationView(view.organization, view.role) });
    },
  );

  app.get(
    "/api/v1/organizations",
    {
      schema: {
        tags: ["organizations"],
        summary: "List organizations the caller belongs to",
        security,
        response: { 200: envelope(z.array(organizationSchema)), ...standardErrors },
      },
      preHandler,
    },
    async (request) => {
      const rows = await services.organizations.listForUser(userOf(request).userId);
      return { data: rows.map((row) => organizationView(row.organization, row.role)) };
    },
  );

  app.get(
    "/api/v1/organizations/:id",
    {
      schema: {
        tags: ["organizations"],
        summary: "Get an organization",
        security,
        params: idParams,
        response: { 200: envelope(organizationSchema), ...standardErrors },
      },
      preHandler,
    },
    async (request) => {
      const view = await services.organizations.get(userOf(request).userId, request.params.id);
      return { data: organizationView(view.organization, view.role) };
    },
  );

  app.patch(
    "/api/v1/organizations/:id",
    {
      schema: {
        tags: ["organizations"],
        summary: "Rename an organization (owner)",
        security,
        params: idParams,
        body: z.object({ name: organizationName }),
        response: { 200: envelope(organizationSchema), ...standardErrors },
      },
      preHandler,
    },
    async (request) => {
      const view = await services.organizations.update(userOf(request), request.params.id, request.body.name, request.id);
      return { data: organizationView(view.organization, view.role) };
    },
  );

  app.get(
    "/api/v1/organizations/:id/members",
    {
      schema: {
        tags: ["organizations"],
        summary: "List organization members",
        security,
        params: idParams,
        response: { 200: envelope(z.array(memberSchema)), ...standardErrors },
      },
      preHandler,
    },
    async (request) => {
      const members = await services.organizations.listMembers(userOf(request).userId, request.params.id);
      return { data: members.map(memberView) };
    },
  );

  app.post(
    "/api/v1/organizations/:id/members",
    {
      schema: {
        tags: ["organizations"],
        summary: "Add an existing Fuse user by verified wallet address (owner)",
        security,
        params: idParams,
        body: z.object({ walletAddress: solanaAddress, role: roleSchema }),
        response: { 201: envelope(memberSchema), ...standardErrors },
      },
      preHandler,
    },
    async (request, reply) => {
      const member = await services.organizations.addMember(userOf(request), request.params.id, request.body, request.id);
      return reply.status(201).send({ data: memberView(member) });
    },
  );

  app.patch(
    "/api/v1/organizations/:id/members/:userId",
    {
      schema: {
        tags: ["organizations"],
        summary: "Change a member's role (owner; the last owner cannot be demoted)",
        security,
        params: z.object({ id: uuid, userId: uuid }),
        body: z.object({ role: roleSchema }),
        response: { 200: envelope(memberSchema), ...standardErrors },
      },
      preHandler,
    },
    async (request) => {
      const member = await services.organizations.updateMemberRole(
        userOf(request),
        request.params.id,
        request.params.userId,
        request.body.role,
        request.id,
      );
      return { data: memberView(member) };
    },
  );

  app.delete(
    "/api/v1/organizations/:id/members/:userId",
    {
      schema: {
        tags: ["organizations"],
        summary: "Remove a member (owner; the last owner cannot be removed)",
        security,
        params: z.object({ id: uuid, userId: uuid }),
        response: { 200: envelope(z.object({ removed: z.literal(true) })), ...standardErrors },
      },
      preHandler,
    },
    async (request) => {
      await services.organizations.removeMember(userOf(request), request.params.id, request.params.userId, request.id);
      return { data: { removed: true as const } };
    },
  );

  app.get(
    "/api/v1/organizations/:id/audit-events",
    {
      schema: {
        tags: ["audit"],
        summary: "List the organization's audit events (newest first)",
        security,
        params: idParams,
        querystring: z.object(paginationQuery),
        response: { 200: pageEnvelope(auditEventSchema), ...standardErrors },
      },
      preHandler,
    },
    async (request) => {
      await requireOrganizationPermission(database.db, userOf(request).userId, request.params.id, "audit:read");
      const { limit, cursor } = request.query;
      const page = await listOrganizationAuditEvents(database.db, request.params.id, {
        limit,
        cursor: cursor === undefined ? undefined : decodeCursor(cursor),
      });
      return {
        data: page.items.map((event) => ({
          id: event.id,
          occurredAt: toIso(event.occurredAt),
          actorType: event.actorType,
          actorId: event.actorId,
          action: event.action,
          resourceType: event.resourceType,
          resourceId: event.resourceId,
          outcome: event.outcome,
          requestId: event.requestId,
          metadata: event.metadata,
        })),
        meta: { nextCursor: page.nextCursor, limit },
      };
    },
  );
}
