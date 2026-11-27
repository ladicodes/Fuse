import type { FastifyBaseLogger, FastifyInstance, RawReplyDefaultExpression, RawRequestDefaultExpression, RawServerDefault } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import type { AppConfig } from "./config/env.js";
import type { DatabaseHandle } from "./db/client.js";
import type { AgentService } from "./modules/agents/service.js";
import type { ApiKeyService } from "./modules/api-keys/service.js";
import type { AuthService } from "./modules/auth/service.js";
import type { OrganizationService } from "./modules/organizations/service.js";
import type { AuthGuards } from "./plugins/authentication.js";
import type { Clock } from "./shared/clock.js";

export type ZodApp = FastifyInstance<
  RawServerDefault,
  RawRequestDefaultExpression,
  RawReplyDefaultExpression,
  FastifyBaseLogger,
  ZodTypeProvider
>;

export interface Services {
  auth: AuthService;
  organizations: OrganizationService;
  agents: AgentService;
  apiKeys: ApiKeyService;
}

export interface RouteContext {
  config: AppConfig;
  database: DatabaseHandle;
  services: Services;
  guards: AuthGuards;
  clock: Clock;
}
