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
/**
 * OFFLINE fallback for the rent-exempt minimum (lamports) of an account with `bytes` data bytes,
 * using the historical 3480 lamports/byte-year x 2 years. Clusters can lower rent (devnet charged
 * (bytes + 128) x 5080 on 2026-11-28), so when the RPC is reachable the cluster's own
 * getMinimumBalanceForRentExemption is used instead.
 */
const rentExemptOffline = (bytes: number) => (bytes + 128) * 6960;
const LAMPORTS_PER_SIGNATURE = 5000;

async function rpc(url: string, method: string, params: unknown[] = []): Promise<unknown> {
  const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(10_000) });
  const body = (await response.json()) as { result?: unknown; error?: { message: string } };
  if (body.error !== undefined) throw new Error(body.error.message);
  return body.result;
}

/**
 * `solana program deploy` (Agave 3.1, default --max-len = program length):
 *   1. creates a buffer (37-byte header + program) and writes it in ~1 KB chunks (one fee each);
 *   2. creates the 36-byte program account and calls DeployWithMaxDataLen, which DRAINS the buffer's
 *      lamports to the payer and then funds programdata (45-byte header + program) from the payer.
 * Peak balance needed ~ buffer + program + fees; net cost ~ programdata + program + fees.
 */
async function fundingEstimate(soBytes: number, rent: (bytes: number) => Promise<number>, source: string): Promise<{ minimum: number }> {
  const programData = await rent(45 + soBytes);
  const buffer = await rent(37 + soBytes);
  const program = await rent(36);
  const writeTxs = Math.ceil(soBytes / 1000);
  const fees = (writeTxs + 10) * LAMPORTS_PER_SIGNATURE;
  const minimum = buffer + program + fees;
  const netCost = programData + program + fees;
  const recommended = Math.ceil(((programData + buffer + program + fees) / 1e9 + 0.05) * 10) / 10;
  const sol = (lamports: number) => (lamports / 1e9).toFixed(4);
  add(
    "funding estimate",
    true,
    `[${source}] programdata ${sol(programData)} SOL (locked while the program exists), buffer ${sol(buffer)} SOL (temporary; drained back at deploy), program account ${sol(program)} SOL, fees ~${sol(fees)} SOL (~${String(writeTxs)} write txs). ` +
      `Minimum balance ${sol(minimum)} SOL; net cost ${sol(netCost)} SOL; recommended hold ${recommended.toFixed(1)} SOL (covers an interrupted deploy's orphaned buffer — reclaim with \`solana program close --buffers\`). ` +
      "Each later upgrade needs a temporary buffer of the new binary size; a larger binary first needs `solana program extend`.",
  );
  return { minimum };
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

  let funding: { minimum: number } | null = null;
  if (process.env["PREFLIGHT_OFFLINE"] === "1") {
    add("devnet RPC", true, "skipped (PREFLIGHT_OFFLINE=1)");
  } else {
    try {
      const v = (await rpc(rpcUrl, "getVersion")) as { "solana-core": string };
      add("devnet RPC reachable", true, `${rpcUrl} solana-core ${v["solana-core"]}`);
      const info = (await rpc(rpcUrl, "getAccountInfo", [declared, { encoding: "base64" }])) as { value: { executable: boolean; owner: string } | null };
      add("program deployed on this cluster", true, info.value === null ? "NOT deployed (expected: deployment has not been authorized)" : `account exists (owner ${info.value.owner}, executable ${String(info.value.executable)})`);
      if (soBytes > 0) funding = await fundingEstimate(soBytes, async (bytes) => (await rpc(rpcUrl, "getMinimumBalanceForRentExemption", [bytes])) as number, "cluster rent via getMinimumBalanceForRentExemption");
      const deployer = process.env["DEPLOYER_PUBKEY"];
      if (deployer !== undefined) {
        const balance = (await rpc(rpcUrl, "getBalance", [deployer])) as { value: number };
        const needed = funding?.minimum ?? 1;
        add("deployer balance", balance.value >= needed, `${(balance.value / 1e9).toFixed(4)} SOL (minimum needed ${(needed / 1e9).toFixed(4)} SOL)`);
      }
    } catch (error) {
      add("devnet RPC reachable", false, error instanceof Error ? error.message : "unreachable");
    }
  }
  if (soBytes > 0 && funding === null) await fundingEstimate(soBytes, (bytes) => Promise.resolve(rentExemptOffline(bytes)), "OFFLINE formula (upper bound; cluster rent may be lower)");
  const failed = results.filter((r) => !r.ok).length;
  process.stdout.write(`\n${failed === 0 ? "Preflight passed (devnet-READY, not devnet-DEPLOYED)." : `${String(failed)} check(s) failed.`}\n`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
