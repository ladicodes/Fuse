import { randomUUID } from "node:crypto";
import Fastify, { type FastifyServerOptions } from "fastify";
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from "fastify-type-provider-zod";
import type { DestinationStream } from "pino";
import type { RouteContext, Services, ZodApp } from "./app-types.js";
import type { AppConfig } from "./config/env.js";
import { createDatabase, type DatabaseHandle } from "./db/client.js";
import { createLogger } from "./logger.js";
import { AgentService } from "./modules/agents/service.js";
import { registerAgentRoutes } from "./modules/agents/routes.js";
import { ApiKeyService } from "./modules/api-keys/service.js";
import { registerApiKeyRoutes } from "./modules/api-keys/routes.js";
import { AuthService } from "./modules/auth/service.js";
import { registerAuthRoutes } from "./modules/auth/routes.js";
import { registerHealthRoutes } from "./modules/health/routes.js";
import { OrganizationService } from "./modules/organizations/service.js";
import { registerOrganizationRoutes } from "./modules/organizations/routes.js";
import { createAuthGuards } from "./plugins/authentication.js";
import { registerErrorHandling } from "./plugins/error-handler.js";
import { registerOpenApi } from "./plugins/openapi.js";
import { registerSecurity } from "./plugins/security.js";
import { type Clock, systemClock } from "./shared/clock.js";
import { eq } from "drizzle-orm";
import { FuseChain } from "./blockchain/chain.js";
import { agents } from "./db/schema.js";
import { AdminTransactionService } from "./modules/onchain/admin-transactions.js";
import { registerOnchainRoutes } from "./modules/onchain/routes.js";
import { VaultService } from "./modules/onchain/vaults.js";
import { PaymentReconciler } from "./modules/transactions/reconciler.js";
import { registerTransactionRoutes } from "./modules/transactions/routes.js";
import { PassThroughSecurityAnalyzer, type SecurityAnalyzer } from "./modules/transactions/security.js";
import { type PaymentFaults, PaymentService } from "./modules/transactions/service.js";
import { ReconciliationWorker } from "./workers/reconciliation.js";

const SAFE_REQUEST_ID = /^[A-Za-z0-9._:-]{8,128}$/;

const servicesByApp = new WeakMap<object, Services>();

/** Services of a built app (used by tests, the worker CLI and demonstration scripts). */
export function servicesOf(app: ZodApp): Services {
  const services = servicesByApp.get(app);
  if (services === undefined) throw new Error("app was not built by buildApp");
  return services;
}

export interface BuildAppOptions {
  config: AppConfig;
  /** Injected database handle (tests). When omitted the app creates and owns one. */
  database?: DatabaseHandle;
  clock?: Clock;
  /** Log destination override (tests capture logs to assert secret redaction). */
  logDestination?: DestinationStream;
  /** Chain client override (tests inject an RPC that fails in controlled ways). */
  chain?: FuseChain;
  /** Part 4 seam; Part 3 uses the pass-through analyzer. */
  securityAnalyzer?: SecurityAnalyzer;
  /** Test-only crash simulation hooks. */
  paymentFaults?: PaymentFaults;
  /** Start the background reconciliation worker (default: config.worker.enabled). */
  startWorker?: boolean;
}

export async function buildApp(options: BuildAppOptions): Promise<ZodApp> {
  const { config } = options;
  const clock = options.clock ?? systemClock;
  const ownsDatabase = options.database === undefined;
  const database = options.database ?? createDatabase({ url: config.database.url, poolMax: config.database.poolMax });

  const fastifyOptions: FastifyServerOptions = {
    loggerInstance: createLogger(config, options.logDestination),
    bodyLimit: config.server.bodyLimitBytes,
    trustProxy: config.server.trustProxy,
    requestTimeout: 30_000,
    connectionTimeout: 30_000,
    return503OnClosing: true,
    // Request ids: honour a well-formed inbound X-Request-ID (for tracing across services),
    // otherwise generate one. Arbitrary header content is never trusted into logs.
    requestIdHeader: false,
    genReqId: (request) => {
      const inbound = request.headers["x-request-id"];
      return typeof inbound === "string" && SAFE_REQUEST_ID.test(inbound) ? inbound : randomUUID();
    },
    routerOptions: { ignoreTrailingSlash: true, maxParamLength: 200 },
  };

  const app = Fastify(fastifyOptions).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  // JSON only: drop the default text/plain parser so other media types get 415.
  app.removeContentTypeParser("text/plain");

  app.decorateRequest("principal", undefined);
  app.addHook("onRequest", async (request, reply) => {
    reply.header("x-request-id", request.id);
  });
  app.addHook("onSend", async (_request, reply, payload) => {
    if (reply.getHeader("cache-control") === undefined) {
      reply.header("cache-control", "no-store");
    }
    return payload;
  });

  registerErrorHandling(app);
  await registerSecurity(app, config);
  await registerOpenApi(app, config);

  const chain = options.chain ?? new FuseChain(config);
  const adminTransactions = new AdminTransactionService(database.db, chain, clock, config.solana.commitment);
  const reconciler = new PaymentReconciler(database.db, config, chain, clock);
  const worker = new ReconciliationWorker(reconciler, adminTransactions, app.log, { intervalMs: config.worker.intervalMs, batchSize: 25, leaseMs: 15_000 });
  const services: Services = {
    auth: new AuthService(database.db, config, clock),
    organizations: new OrganizationService(database.db),
    agents: new AgentService(database.db),
    apiKeys: new ApiKeyService(database.db, config, clock),
    chain,
    adminTransactions,
    onchain: { vaults: new VaultService(database.db, config, chain, clock, adminTransactions) },
    payments: new PaymentService(database.db, config, chain, clock, options.securityAnalyzer ?? new PassThroughSecurityAnalyzer(), options.paymentFaults),
    reconciler,
    worker,
    agentSigner: async (agentId) => {
      const [row] = await database.db.select({ publicKey: agents.publicKey }).from(agents).where(eq(agents.id, agentId));
      return row?.publicKey ?? null;
    },
  };
  servicesByApp.set(app, services);
  const ctx: RouteContext = {
    config,
    database,
    services,
    clock,
    guards: createAuthGuards(services.auth, services.apiKeys),
  };

  registerHealthRoutes(app, ctx);
  registerAuthRoutes(app, ctx);
  registerOrganizationRoutes(app, ctx);
  registerAgentRoutes(app, ctx);
  registerApiKeyRoutes(app, ctx);
  registerOnchainRoutes(app, ctx);
  registerTransactionRoutes(app, ctx);

  if (options.startWorker ?? config.worker.enabled) {
    worker.start();
  }
  app.addHook("onClose", async () => {
    await worker.stop();
  });

  if (ownsDatabase) {
    app.addHook("onClose", async () => {
      await database.close();
    });
  }

  await app.ready();
  return app;
}
