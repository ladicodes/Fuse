/**
 * Starts a real `solana-test-validator` (Agave) with the compiled Fuse program, on dedicated
 * ports and a throwaway ledger. Used by the `chain`/`e2e` test projects and the demonstration
 * scripts. This is actual Solana execution over JSON-RPC — not devnet.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const PROGRAM_ID = "2D9rrDUKRz2wUQ6dCmQbvW4hVQ2Ye9c2XvU8QCJSg1n9";
export const PROGRAM_SO = fileURLToPath(new URL("../../target/deploy/fuse.so", import.meta.url));

export interface RunningValidator {
  rpcUrl: string;
  wsUrl: string;
  ledger: string;
  process: ChildProcess;
  stop(): Promise<void>;
}

async function waitForHealth(rpcUrl: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getHealth" }),
      });
      const body = (await response.json()) as { result?: string };
      if (body.result === "ok") {
        // Wait until at least one slot past genesis so blockhashes are available.
        const slot = await fetch(rpcUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "getSlot" }),
        }).then((r) => r.json() as Promise<{ result?: number }>);
        if ((slot.result ?? 0) > 1) return;
      }
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`solana-test-validator did not become healthy at ${rpcUrl} within ${String(timeoutMs)}ms`);
}

/**
 * `ticksPerSlot` (default 64 ≈ 400 ms slots) can be lowered so a blockhash (valid ~150 blocks)
 * expires within seconds — used to test REAL blockhash expiry without waiting a minute.
 */
export async function startValidator(options: { rpcPort?: number; upgradeAuthority?: string; ticksPerSlot?: number } = {}): Promise<RunningValidator> {
  if (!existsSync(PROGRAM_SO)) {
    throw new Error(`Missing ${PROGRAM_SO}. Build the program first: npm run program:build`);
  }
  const rpcPort = options.rpcPort ?? 18_899 + Math.floor(Math.random() * 400) * 10;
  const ledger = mkdtempSync(join(tmpdir(), "fuse-ledger-"));
  const programArgs =
    options.upgradeAuthority === undefined
      ? ["--bpf-program", PROGRAM_ID, PROGRAM_SO]
      : ["--upgradeable-program", PROGRAM_ID, PROGRAM_SO, options.upgradeAuthority];
  const child = spawn(
    "solana-test-validator",
    [
      "--reset",
      "--quiet",
      "--ledger", ledger,
      "--rpc-port", String(rpcPort),
      "--faucet-port", String(rpcPort + 2),
      "--gossip-port", String(rpcPort + 3),
      "--dynamic-port-range", `${String(rpcPort + 10)}-${String(rpcPort + 40)}`,
      ...(options.ticksPerSlot === undefined ? [] : ["--ticks-per-slot", String(options.ticksPerSlot)]),
      ...programArgs,
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const rpcUrl = `http://127.0.0.1:${String(rpcPort)}`;
  try {
    await waitForHealth(rpcUrl, 60_000);
  } catch (error) {
    child.kill("SIGKILL");
    throw new Error(`${error instanceof Error ? error.message : String(error)}\n${stderr}`, { cause: error });
  }
  return {
    rpcUrl,
    wsUrl: `ws://127.0.0.1:${String(rpcPort + 1)}`,
    ledger,
    process: child,
    stop: async () => {
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null) {
          resolve();
          return;
        }
        child.once("exit", () => {
          resolve();
        });
        child.kill("SIGTERM");
        setTimeout(() => child.kill("SIGKILL"), 5000).unref();
      });
      rmSync(ledger, { recursive: true, force: true });
    },
  };
}
