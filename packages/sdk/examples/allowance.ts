/** Example 3 — read the remaining allowance (live from the chain, via Fuse) before deciding to pay. */
import type { Allowance, FuseClient } from "@fuse/sdk";
import { clientFromEnv, env, isMain } from "./common.js";

export async function run(fuse: FuseClient, vaultId: string): Promise<Allowance> {
  const allowance = await fuse.getAllowance(vaultId);
  if (allowance === null) throw new Error("this agent has no on-chain delegation for the vault");
  return allowance;
}

if (isMain(import.meta.url)) {
  const a = await run(await clientFromEnv(), env("FUSE_VAULT_ID"));
  console.log(`max payable now ${a.maxPayableNow}; spent today ${a.spentToday}; remaining today ${a.remainingDaily}; remaining lifetime ${a.remainingLifetime}; window resets at ${new Date(Number(a.dailyWindowResetsAt) * 1000).toISOString()} (fixed UTC day)`);
}
