import { z } from "zod";
import type { RouteContext, ZodApp } from "../../app-types.js";
import { getMigrationStatus } from "../../db/migrate.js";

const READINESS_TIMEOUT_MS = 2000;

const healthResponse = z.object({
  data: z.object({ status: z.literal("ok"), uptimeSeconds: z.number().int(), version: z.string() }),
});

const readinessResponse = z.object({
  data: z.object({
    status: z.enum(["ready", "not_ready"]),
    checks: z.object({
      database: z.enum(["ok", "unavailable"]),
      migrations: z.enum(["ok", "pending", "unknown"]),
    }),
  }),
});

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`timed out after ${String(ms)}ms`));
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * GET /health — liveness: the process is up and serving. No dependencies are checked, so an
 *               orchestrator does not restart the API because the database is briefly down.
 * GET /ready  — readiness: the database answers and every shipped migration is applied.
 *               Returns 503 otherwise. Same body shape in both cases (documented exception to
 *               the error envelope, so probes and humans can see which check failed).
 */
export function registerHealthRoutes(app: ZodApp, ctx: RouteContext): void {
  const startedAt = Date.now();

  app.get(
    "/health",
    {
      schema: { tags: ["system"], summary: "Liveness probe", response: { 200: healthResponse } },
      config: { rateLimit: false },
    },
    async () => ({
      data: { status: "ok" as const, uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000), version: "0.1.0" },
    }),
  );

  app.get(
    "/ready",
    {
      schema: { tags: ["system"], summary: "Readiness probe", response: { 200: readinessResponse, 503: readinessResponse } },
      config: { rateLimit: false },
    },
    async (request, reply) => {
      let database: "ok" | "unavailable" = "unavailable";
      let migrations: "ok" | "pending" | "unknown" = "unknown";
      try {
        await withTimeout(ctx.database.sql`SELECT 1`, READINESS_TIMEOUT_MS);
        database = "ok";
        const status = await withTimeout(getMigrationStatus(ctx.database), READINESS_TIMEOUT_MS);
        migrations = status.upToDate ? "ok" : "pending";
      } catch (error) {
        request.log.warn({ err: error }, "readiness check failed");
      }
      const ready = database === "ok" && migrations === "ok";
      return reply.status(ready ? 200 : 503).send({
        data: { status: ready ? ("ready" as const) : ("not_ready" as const), checks: { database, migrations } },
      });
    },
  );
}
