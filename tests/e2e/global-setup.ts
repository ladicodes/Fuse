import type { TestProject } from "vitest/node";
import { startValidator } from "../chain/validator.js";

declare module "vitest" {
  export interface ProvidedContext {
    solanaRpcUrl: string;
    solanaWsUrl: string;
  }
}

/**
 * End-to-end runs use a REAL solana-test-validator with fast slots (--ticks-per-slot 16,
 * ≈ 8 blocks/s), so real blockhash expiry (~150 blocks) happens in ≈ 20 s. PostgreSQL template
 * setup is provided by apps/api/tests/helpers/global-setup.ts (listed alongside this file).
 */
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const validator = await startValidator({ ticksPerSlot: 16 });
  project.provide("solanaRpcUrl", validator.rpcUrl);
  project.provide("solanaWsUrl", validator.wsUrl);
  return () => validator.stop();
}
