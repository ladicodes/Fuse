import type { AddressInfo } from "node:net";
import { inject } from "vitest";
import type { ZodApp } from "../../apps/api/src/app-types.js";
import { buildApp } from "../../apps/api/src/app.js";
import type { AiProvider } from "../../apps/api/src/modules/security/ai/analyzer.js";
import type { PaymentFaults } from "../../apps/api/src/modules/transactions/service.js";
import { testConfig } from "../../apps/api/tests/helpers/config.js";
import { createTestDatabase, type TestDatabase } from "../../apps/api/tests/helpers/test-db.js";

export interface Stack {
  app: ZodApp;
  baseUrl: string;
  db: TestDatabase;
  rpcUrl: string;
  wsUrl: string;
  close(): Promise<void>;
}

/** A real Fuse API (HTTP on an ephemeral port) over a fresh PostgreSQL database and the e2e validator. */
export async function startStack(
  options: { rpcUrl?: string; faults?: PaymentFaults; rpcTimeoutMs?: number; db?: TestDatabase; aiProvider?: AiProvider | null; env?: Record<string, string> } = {},
): Promise<Stack> {
  const db = options.db ?? (await createTestDatabase());
  const rpcUrl = options.rpcUrl ?? inject("solanaRpcUrl");
  const config = testConfig({
    DATABASE_URL: db.url,
    SOLANA_RPC_URL: rpcUrl,
    SOLANA_CLUSTER: "localnet",
    SOLANA_RPC_TIMEOUT_MS: String(options.rpcTimeoutMs ?? 10_000),
    LOG_LEVEL: "silent",
    ...(options.env ?? {}),
  });
  const app = await buildApp({
    config,
    database: db.handle,
    startWorker: false,
    ...(options.faults === undefined ? {} : { paymentFaults: options.faults }),
    ...(options.aiProvider === undefined ? {} : { aiProvider: options.aiProvider }),
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const port = (app.server.address() as AddressInfo).port;
  return {
    app,
    baseUrl: `http://127.0.0.1:${String(port)}`,
    db,
    rpcUrl: inject("solanaRpcUrl"),
    wsUrl: inject("solanaWsUrl"),
    close: async () => {
      await app.close();
      if (options.db === undefined) await db.drop();
    },
  };
}
