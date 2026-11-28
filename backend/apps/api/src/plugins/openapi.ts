import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import type { FastifyInstance } from "fastify";
import { jsonSchemaTransform } from "fastify-type-provider-zod";
import type { AppConfig } from "../config/env.js";

/**
 * OpenAPI 3.1 document generated from the same Zod schemas that validate requests and
 * serialize responses, so the published contract cannot drift from runtime behaviour.
 * The spec is always generated (for `npm run openapi:export`); the UI is served at /docs only
 * when API_DOCS_ENABLED (default: off in production).
 */
export async function registerOpenApi(app: FastifyInstance, config: AppConfig): Promise<void> {
  await app.register(swagger, {
    openapi: {
      openapi: "3.1.0",
      info: {
        title: "Fuse API",
        version: "0.1.0",
        description:
          "Fuse: a programmable financial firewall for autonomous AI agents on Solana. " +
          "Part 1 (foundation): authentication, organizations, agent registry and agent API credentials. " +
          "No endpoint in this version moves funds or grants on-chain authority.",
      },
      components: {
        securitySchemes: {
          userSession: {
            type: "http",
            scheme: "bearer",
            description: "User session token (fuse_sess_…) obtained from POST /api/v1/auth/wallet/verify.",
          },
          agentApiKey: {
            type: "http",
            scheme: "bearer",
            description: "Agent API key (fuse_ak_…). Authenticates an agent; never authorizes on-chain spending.",
          },
        },
      },
      tags: [
        { name: "system", description: "Health and readiness" },
        { name: "auth", description: "Wallet authentication and sessions" },
        { name: "organizations", description: "Organizations and memberships" },
        { name: "agents", description: "Agent registry" },
        { name: "api-keys", description: "Agent API credentials" },
        { name: "agent", description: "Endpoints for authenticated agents" },
        { name: "audit", description: "Audit log" },
        { name: "vaults", description: "Program-controlled vaults and owner-signed administration" },
        { name: "policies", description: "On-chain agent delegations and spending policies" },
        { name: "transactions", description: "Agent payments: prepare, sign externally, submit, track" },
      ],
    },
    transform: jsonSchemaTransform,
  });

  if (config.docs.enabled) {
    await app.register(swaggerUi, { routePrefix: "/docs", staticCSP: true });
  }
}
