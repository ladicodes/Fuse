import type { TestProject } from "vitest/node";
import { startValidator } from "./validator.js";

declare module "vitest" {
  export interface ProvidedContext {
    solanaRpcUrl: string;
    solanaWsUrl: string;
  }
}

/** One real solana-test-validator per `chain`/`e2e` run. Fails loudly if it cannot start. */
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const validator = await startValidator();
  project.provide("solanaRpcUrl", validator.rpcUrl);
  project.provide("solanaWsUrl", validator.wsUrl);
  return () => validator.stop();
}
