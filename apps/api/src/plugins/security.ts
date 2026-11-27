import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import type { FastifyInstance } from "fastify";
import type { AppConfig } from "../config/env.js";
import { AppError } from "../shared/errors.js";

/**
 * Transport-level protections:
 * - Security headers (helmet). The API serves JSON only, so CSP is handled by the docs UI.
 * - CORS restricted to configured origins. Bearer tokens (not cookies) are used, so
 *   `credentials` is disabled and CSRF does not apply.
 * - Rate limiting foundation: a global per-IP limit plus stricter per-route limits on
 *   authentication endpoints. The store is in-memory (single instance); see DECISIONS D-012.
 */
export async function registerSecurity(app: FastifyInstance, config: AppConfig): Promise<void> {
  await app.register(helmet, {
    global: true,
    contentSecurityPolicy: false,
    crossOriginResourcePolicy: { policy: "same-site" },
  });

  const allowAll = config.cors.allowedOrigins.includes("*");
  const allowed = new Set(config.cors.allowedOrigins);
  await app.register(cors, {
    origin: allowAll ? "*" : (origin, callback) => {
      // Requests without an Origin header (server-to-server, curl, agents) are not CORS requests.
      callback(null, origin === undefined || allowed.has(origin));
    },
    methods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["content-type", "authorization", "x-request-id", "idempotency-key"],
    exposedHeaders: ["x-request-id", "retry-after", "x-ratelimit-limit", "x-ratelimit-remaining", "x-ratelimit-reset"],
    credentials: false,
    maxAge: 600,
  });

  await app.register(rateLimit, {
    global: true,
    max: config.rateLimit.max,
    timeWindow: config.rateLimit.windowMs,
    keyGenerator: (request) => request.ip,
    errorResponseBuilder: () => new AppError("RATE_LIMITED", "Too many requests; retry later"),
  });
}

/** Route-level config for authentication endpoints (stricter limit, same window). */
export function authRateLimit(config: AppConfig): { rateLimit: { max: number; timeWindow: number } } {
  return { rateLimit: { max: config.rateLimit.authMax, timeWindow: config.rateLimit.windowMs } };
}
