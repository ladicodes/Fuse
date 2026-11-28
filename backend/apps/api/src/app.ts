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
import { DashboardService } from "./modules/dashboard/service.js";
import { registerDashboardRoutes } from "./modules/dashboard/routes.js";
import { ChainIndexer } from "./modules/indexer/chain-indexer.js";
import type { Resolver } from "./modules/research/url-guard.js";
import { ResearchService } from "./modules/research/service.js";
import { AiAnalyzer, type AiProvider } from "./modules/security/ai/analyzer.js";
import { AnthropicProvider } from "./modules/security/ai/anthropic.js";
import { EmergencyService } from "./modules/security/emergency.js";
import { SecurityEngine } from "./modules/security/engine.js";
import { IncidentService } from "./modules/security/incidents.js";
import { registerSecurityRoutes } from "./modules/security/routes.js";
import { SecuritySettingsService } from "./modules/security/settings.js";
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
  /**
   * AI provider override (tests inject the labelled ScriptedAiProvider; `null` = none).
   * Default: built from configuration (AI_PROVIDER / ANTHROPIC_API_KEY).
   */
  aiProvider?: AiProvider | null;
  /** Research fetch/DNS overrides (tests). */
  researchFetch?: typeof fetch;
  researchResolver?: Resolver;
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
  const incidents = new IncidentService(database.db, clock);
  const reconciler = new PaymentReconciler(database.db, config, chain, clock, incidents);
  const securitySettings = new SecuritySettingsService(database.db, config, clock);
  const aiConfig = config.security.ai;
  const aiProvider =
    options.aiProvider !== undefined
      ? options.aiProvider
      : aiConfig.provider === "anthropic" && aiConfig.anthropicApiKey !== undefined
        ? new AnthropicProvider(aiConfig.anthropicApiKey, aiConfig.model, aiConfig.effort, aiConfig.timeoutMs)
        : null;
  const engine = new SecurityEngine(database.db, securitySettings, new AiAnalyzer(aiProvider, aiConfig.timeoutMs), clock, aiConfig.maxInputChars);
  const agentService = new AgentService(database.db);
  const apiKeyService = new ApiKeyService(database.db, config, clock);
  const vaultService = new VaultService(database.db, config, chain, clock, adminTransactions);
  const indexer = new ChainIndexer(database.db, chain, clock, incidents, { pageSize: config.indexer.pageSize, maxVaultsPerTick: 5 });
  const auth = new AuthService(database.db, config, clock);
  const worker = new ReconciliationWorker(reconciler, adminTransactions, app.log, {
    intervalMs: config.worker.intervalMs,
    batchSize: 25,
    leaseMs: 15_000,
    indexer: config.indexer.enabled ? indexer : null,
    indexEveryMs: 5_000,
    maintenance: () => auth.purgeExpired(),
    maintenanceEveryMs: 300_000,
  });
  const services: Services = {
    auth,
    organizations: new OrganizationService(database.db),
    agents: agentService,
    apiKeys: apiKeyService,
    chain,
    adminTransactions,
    onchain: { vaults: vaultService },
    payments: new PaymentService(database.db, config, chain, clock, engine, incidents, options.paymentFaults),
    reconciler,
    worker,
    indexer,
    security: {
      settings: securitySettings,
      engine,
      incidents,
      emergency: new EmergencyService(database.db, chain, clock, agentService, apiKeyService, vaultService),
    },
    research: new ResearchService(database.db, config, clock, {
      ...(options.researchFetch === undefined ? {} : { fetchImpl: options.researchFetch }),
      ...(options.researchResolver === undefined ? {} : { resolver: options.researchResolver }),
    }),
    dashboard: new DashboardService(database.db, chain, clock, incidents, securitySettings),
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
  registerSecurityRoutes(app, ctx);
  registerDashboardRoutes(app, ctx);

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
