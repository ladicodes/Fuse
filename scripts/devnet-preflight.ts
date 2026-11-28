/**
 * DEVNET READINESS PREFLIGHT — read-only. It never deploys, never signs, never reads any keypair
 * file and never touches mainnet. Network access is limited to public, read-only JSON-RPC calls
 * (getVersion, getAccountInfo, getBalance) against SOLANA_RPC_URL (default devnet).
 *
 *   npm run devnet:preflight                       # local checks + devnet reachability
 *   DEPLOYER_PUBKEY=<base58 public key> npm run devnet:preflight   # also reports its SOL balance
 *   PREFLIGHT_OFFLINE=1 npm run devnet:preflight   # local checks only
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = (path: string) => fileURLToPath(new URL(`../${path}`, import.meta.url));
const results: { check: string; ok: boolean; detail: string }[] = [];
const add = (check: string, ok: boolean, detail: string) => {
  results.push({ check, ok, detail });
  process.stdout.write(`${ok ? "OK  " : "FAIL"}  ${check}: ${detail}\n`);
};
const version = (cmd: string, args: string[]) => {
  try {
    return execFileSync(cmd, args, { encoding: "utf8" }).trim();
  } catch {
    return null;
  }
};
/** Rent-exempt minimum (lamports) for an account of `bytes` data bytes (current fixed rent). */
const rentExempt = (bytes: number) => (bytes + 128) * 6960;

async function rpc(url: string, method: string, params: unknown[] = []): Promise<unknown> {
  const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(10_000) });
  const body = (await response.json()) as { result?: unknown; error?: { message: string } };
  if (body.error !== undefined) throw new Error(body.error.message);
  return body.result;
}

async function main(): Promise<void> {
  const rpcUrl = process.env["SOLANA_RPC_URL"] ?? "https://api.devnet.solana.com";
  if (/mainnet/i.test(rpcUrl)) throw new Error("Refusing to run against a mainnet RPC URL (mainnet is out of scope).");

  const solana = version("solana", ["--version"]);
  add("solana CLI", solana?.includes("3.1.10") === true, solana ?? "not installed");
  const anchor = version("anchor", ["--version"]);
  add("anchor CLI", anchor?.includes("1.2.0") === true, anchor ?? "not installed");

  const so = root("target/deploy/fuse.so");
  let soBytes = 0;
  try {
    soBytes = statSync(so).size;
    const hash = createHash("sha256").update(readFileSync(so)).digest("hex");
    add("program binary", true, `${String(soBytes)} bytes, sha256 ${hash} (build: npm run program:build, SBPF v0)`);
  } catch {
    add("program binary", false, "target/deploy/fuse.so missing — run npm run program:build");
  }
  const declared = /declare_id!\("([1-9A-HJ-NP-Za-km-z]{32,44})"\)/.exec(readFileSync(root("programs/fuse/src/lib.rs"), "utf8"))?.[1] ?? "";
  const anchorToml = readFileSync(root("Anchor.toml"), "utf8");
  add("program id consistency", anchorToml.includes(declared), `declare_id ${declared}; Anchor.toml ${anchorToml.includes(declared) ? "matches" : "DIFFERS"}`);
  let keypairPresent: boolean;
  try {
    statSync(root("target/deploy/fuse-keypair.json")); // existence only — the file is never read
    keypairPresent = true;
  } catch {
    keypairPresent = false;
  }
  add("program-id keypair present (not read)", keypairPresent, keypairPresent ? "target/deploy/fuse-keypair.json exists (gitignored; back it up securely — it defines the program address)" : "missing: deploying would require a NEW program id (update declare_id, Anchor.toml, FUSE_PROGRAM_ID, regenerate client)");

  if (soBytes > 0) {
    const programData = rentExempt(45 + soBytes);
    const buffer = rentExempt(37 + soBytes);
    const program = rentExempt(36);
    add(
      "funding estimate (computed)",
      true,
      `programdata ${(programData / 1e9).toFixed(4)} SOL + temporary buffer ${(buffer / 1e9).toFixed(4)} SOL (refunded after deploy) + program ${(program / 1e9).toFixed(5)} SOL + ~${String(Math.ceil(soBytes / 1000))} write txs; hold ≥ ${(Math.ceil(((programData + buffer + program) / 1e9 + 0.5) * 10) / 10).toFixed(1)} SOL. Upgrades with --max-len 2x need about double the programdata.`,
    );
  }

  if (process.env["PREFLIGHT_OFFLINE"] === "1") {
    add("devnet RPC", true, "skipped (PREFLIGHT_OFFLINE=1)");
  } else {
    try {
      const v = (await rpc(rpcUrl, "getVersion")) as { "solana-core": string };
      add("devnet RPC reachable", true, `${rpcUrl} solana-core ${v["solana-core"]}`);
      const info = (await rpc(rpcUrl, "getAccountInfo", [declared, { encoding: "base64" }])) as { value: { executable: boolean; owner: string } | null };
      add("program deployed on this cluster", true, info.value === null ? "NOT deployed (expected: deployment has not been authorized)" : `account exists (owner ${info.value.owner}, executable ${String(info.value.executable)})`);
      const deployer = process.env["DEPLOYER_PUBKEY"];
      if (deployer !== undefined) {
        const balance = (await rpc(rpcUrl, "getBalance", [deployer])) as { value: number };
        add("deployer balance", balance.value > 0, `${(balance.value / 1e9).toFixed(4)} SOL`);
      }
    } catch (error) {
      add("devnet RPC reachable", false, error instanceof Error ? error.message : "unreachable");
    }
  }
  const failed = results.filter((r) => !r.ok).length;
  process.stdout.write(`\n${failed === 0 ? "Preflight passed (devnet-READY, not devnet-DEPLOYED)." : `${String(failed)} check(s) failed.`}\n`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
