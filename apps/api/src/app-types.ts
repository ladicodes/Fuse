import type { FastifyBaseLogger, FastifyInstance, RawReplyDefaultExpression, RawRequestDefaultExpression, RawServerDefault } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import type { AppConfig } from "./config/env.js";
import type { DatabaseHandle } from "./db/client.js";
import type { AgentService } from "./modules/agents/service.js";
import type { ApiKeyService } from "./modules/api-keys/service.js";
import type { AuthService } from "./modules/auth/service.js";
import type { OrganizationService } from "./modules/organizations/service.js";
import type { FuseChain } from "./blockchain/chain.js";
import type { AdminTransactionService } from "./modules/onchain/admin-transactions.js";
import type { VaultService } from "./modules/onchain/vaults.js";
import type { PaymentReconciler } from "./modules/transactions/reconciler.js";
import type { PaymentService } from "./modules/transactions/service.js";
import type { ReconciliationWorker } from "./workers/reconciliation.js";
import type { DashboardService } from "./modules/dashboard/service.js";
import type { ChainIndexer } from "./modules/indexer/chain-indexer.js";
import type { ResearchService } from "./modules/research/service.js";
import type { EmergencyService } from "./modules/security/emergency.js";
import type { SecurityEngine } from "./modules/security/engine.js";
import type { IncidentService } from "./modules/security/incidents.js";
import type { SecuritySettingsService } from "./modules/security/settings.js";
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
  chain: FuseChain;
  adminTransactions: AdminTransactionService;
  onchain: { vaults: VaultService };
  payments: PaymentService;
  reconciler: PaymentReconciler;
  worker: ReconciliationWorker;
  indexer: ChainIndexer;
  security: { settings: SecuritySettingsService; engine: SecurityEngine; incidents: IncidentService; emergency: EmergencyService };
  research: ResearchService;
  dashboard: DashboardService;
  /** Current verified signer key of an agent (null if none). */
  agentSigner(agentId: string): Promise<string | null>;
}

export interface RouteContext {
  config: AppConfig;
  database: DatabaseHandle;
  services: Services;
  guards: AuthGuards;
  clock: Clock;
}
