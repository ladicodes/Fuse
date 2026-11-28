/**
 * DEVNET VERIFICATION — real transactions against the deployed Fuse program on Solana devnet.
 *
 *   DEPLOYER_KEYPAIR=~/.config/fuse/devnet-deployer.json npm run devnet:verify
 *
 * The deployer key (never ~/.config/solana/id.json) funds throwaway owner/agent wallets by transfer
 * (the devnet RPC faucet is closed) and is the mint authority of the FUSE-DEV development mint.
 * The API runs in-process against devnet and a THROWAWAY local PostgreSQL database, so no test
 * records are written to the deployment database. Every signature is re-read from devnet with
 * getTransaction before it is reported. Output: docs/evidence/devnet-verification.{txt,json}
 */
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { derivePaymentId, findReceiptAddress, FUSE_PROGRAM_ADDRESS, getPayInstruction } from "@fuse/program-client";
import { getTransferSolInstruction } from "@solana-program/system";
import { TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import { type Address, createKeyPairSignerFromBytes, generateKeyPairSigner, getBase58Decoder, getUtf8Encoder, lamports, signBytes } from "@solana/kit";
import { FuseClient, signerFromCryptoKeyPair } from "@fuse/sdk";
import { buildApp } from "../apps/api/src/app.js";
import { loadConfig } from "../apps/api/src/config/env.js";
import { createDatabase } from "../apps/api/src/db/client.js";
import { runMigrations } from "../apps/api/src/db/migrate.js";
import { RpcEnv } from "../tests/chain/rpc-env.js";
import { Api, createAta, ownerSigns, signInWallet, TOKEN } from "../tests/e2e/world.js";

const RPC = process.env["DEVNET_RPC_URL"] ?? "https://api.devnet.solana.com";
const WS = RPC.replace(/^http/, "ws");
const explorer = (sig: string) => `https://explorer.solana.com/tx/${sig}?cluster=devnet`;
const account = (addr: string) => `https://explorer.solana.com/address/${addr}?cluster=devnet`;
const lines: string[] = [];
const out = (line: string) => {
  lines.push(line);
  process.stdout.write(`${line}\n`);
};
const evidence: Record<string, unknown>[] = [];
let failures = 0;
const check = (name: string, ok: boolean, details: Record<string, unknown>) => {
  if (!ok) failures += 1;
  evidence.push({ name, ok, ...details });
  out(`${ok ? "PASS" : "FAIL"}  ${name}`);
  for (const [key, value] of Object.entries(details)) out(`        ${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`);
};

async function main(): Promise<void> {
  if (/mainnet/i.test(RPC)) throw new Error("Refusing to run against mainnet.");
  const keyPath = (process.env["DEPLOYER_KEYPAIR"] ?? "~/.config/fuse/devnet-deployer.json").replace(/^~/, homedir());
  if (/\.config\/solana\/id\.json$/.test(keyPath)) throw new Error("Refusing to use ~/.config/solana/id.json; pass a dedicated DEPLOYER_KEYPAIR.");
  const funder = await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(keyPath, "utf8")) as number[]));

  const rpc = new RpcEnv(RPC, WS);
  rpc.payer = funder;
  const program = (await rpc.rpc.getAccountInfo(FUSE_PROGRAM_ADDRESS, { encoding: "base64" }).send()).value;
  if (program?.executable !== true) throw new Error(`Program ${FUSE_PROGRAM_ADDRESS} is not deployed/executable on ${RPC}`);
  const startBalance = (await rpc.rpc.getBalance(funder.address).send()).value;
  out("Fuse — devnet verification (REAL devnet transactions)");
  out(`  RPC ${RPC}; program ${FUSE_PROGRAM_ADDRESS} (executable); funder ${funder.address} ${(Number(startBalance) / 1e9).toFixed(4)} SOL`);

  // Throwaway API database (local); the chain is real devnet.
  const adminUrl = process.env["TEST_DATABASE_ADMIN_URL"] ?? "postgres://localhost:5432/postgres";
  const dbName = `fuse_devnet_verify_${String(Date.now())}`;
  const admin = postgres(adminUrl, { max: 1, onnotice: () => undefined });
  await admin.unsafe(`CREATE DATABASE "${dbName}"`);
  const dbUrl = new URL(adminUrl);
  dbUrl.pathname = `/${dbName}`;
  const database = createDatabase({ url: dbUrl.toString(), poolMax: 5 });
  let app: Awaited<ReturnType<typeof buildApp>> | null = null;
  try {
    await runMigrations(database);
    const env = process.env;
    const liveAi = env["AI_PROVIDER"] === "anthropic" && (env["ANTHROPIC_API_KEY"] ?? "").length > 0;
    const config = loadConfig({
      NODE_ENV: "development",
      LOG_LEVEL: "silent",
      DATABASE_URL: dbUrl.toString(),
      AUTH_DOMAIN: "localhost:5173",
      AUTH_URI: "http://localhost:5173",
      SOLANA_CLUSTER: "devnet",
      SOLANA_RPC_URL: RPC,
      SOLANA_RPC_TIMEOUT_MS: "30000",
      SESSION_TOKEN_PEPPER: "devnet-verify-session-pepper-ephemeral-0000",
      API_KEY_PEPPER: "devnet-verify-api-key-pepper-ephemeral-00000",
      RECONCILIATION_WORKER_ENABLED: "true",
      RECONCILIATION_INTERVAL_MS: "1500",
      AI_PROVIDER: liveAi ? "anthropic" : "none",
      AI_TIMEOUT_MS: "20000",
      ...(liveAi ? { ANTHROPIC_API_KEY: env["ANTHROPIC_API_KEY"] } : {}),
    });
    app = await buildApp({ config, database });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const baseUrl = `http://127.0.0.1:${String((app.server.address() as AddressInfo).port)}`;
    const api = new Api(baseUrl);
    out(`  API ${baseUrl} (in-process, devnet RPC); AI ${liveAi ? "LIVE Claude" : "not configured"}`);
    out("");

    // Wallets funded by transfer from the deployer (no faucet).
    const owner = await generateKeyPairSigner();
    const agent = await generateKeyPairSigner();
    const merchant = await generateKeyPairSigner();
    const stranger = await generateKeyPairSigner();
    const fund = await rpc.mustSend([
      getTransferSolInstruction({ source: funder, destination: owner.address, amount: lamports(60_000_000n) }),
      getTransferSolInstruction({ source: funder, destination: agent.address, amount: lamports(20_000_000n) }),
    ]);
    out(`  funded owner ${owner.address} (0.06 SOL) and agent ${agent.address} (0.02 SOL): ${explorer(fund.signature)}`);

    const mint = await rpc.createMint(funder.address);
    const ownerAta = await createAta(rpc, owner.address, mint);
    const merchantAta = await createAta(rpc, merchant.address, mint);
    const strangerAta = await createAta(rpc, stranger.address, mint);
    await rpc.mintTo(mint, funder, ownerAta, 100n * TOKEN);
    check("Development mint FUSE-DEV created (classic SPL Token, 6 decimals; NOT USDC); 100 minted to the owner", (await rpc.balance(ownerAta)) === 100n * TOKEN, { mint, mintAuthority: funder.address, explorer: account(mint) });

    const ownerToken = await signInWallet(api, owner);
    const org = await api.must<{ id: string }>("POST", "/api/v1/organizations", { token: ownerToken, body: { name: "Devnet verification" } });
    const agentRow = await api.must<{ id: string }>("POST", "/api/v1/agents", { token: ownerToken, body: { organizationId: org.id, name: "devnet-agent", description: "Devnet verification agent" } });
    const pop = await api.must<{ challengeId: string; message: string }>("POST", `/api/v1/agents/${agentRow.id}/signer-key/challenge`, { token: ownerToken, body: { publicKey: agent.address } });
    const popSignature = getBase58Decoder().decode(await signBytes(agent.keyPair.privateKey, getUtf8Encoder().encode(pop.message)));
    await api.must("POST", `/api/v1/agents/${agentRow.id}/signer-key/verify`, { token: ownerToken, body: { challengeId: pop.challengeId, signature: popSignature } });
    const key = await api.must<{ secret: string }>("POST", `/api/v1/agents/${agentRow.id}/api-keys`, { token: ownerToken, body: { name: "devnet" } });

    const created = await api.must<{ vault: { id: string; address: Address; tokenAccount: Address }; adminTransaction: { id: string; messageBase64: string } }>("POST", "/api/v1/vaults", {
      token: ownerToken,
      body: { organizationId: org.id, label: "Devnet budget", mint, ownerWallet: owner.address },
    });
    const createTx = await ownerSigns(api, ownerToken, created.adminTransaction, owner, 90_000);
    check("Owner-signed create_vault confirmed on devnet", createTx.state === "confirmed" && createTx.effective, { vault: created.vault.address, explorer: explorer(createTx.signature) });

    const deposit = await api.must<{ id: string; messageBase64: string }>("POST", `/api/v1/vaults/${created.vault.id}/deposit/prepare`, { token: ownerToken, body: { amount: (100n * TOKEN).toString() } });
    const depositTx = await ownerSigns(api, ownerToken, deposit, owner, 90_000);
    check("Owner deposit of 100 FUSE-DEV confirmed", depositTx.state === "confirmed" && (await rpc.balance(created.vault.tokenAccount)) === 100n * TOKEN, { explorer: explorer(depositTx.signature) });

    const delegation = await api.must<{ policy: { id: string; address: Address }; adminTransaction: { id: string; messageBase64: string } }>("POST", `/api/v1/vaults/${created.vault.id}/policies/prepare`, {
      token: ownerToken,
      body: { agentId: agentRow.id, maxPerPayment: (10n * TOKEN).toString(), dailyLimit: (25n * TOKEN).toString(), lifetimeLimit: (100n * TOKEN).toString(), recipientMode: "allowlist", allowlist: [merchant.address] },
    });
    const delegateTx = await ownerSigns(api, ownerToken, delegation.adminTransaction, owner, 90_000);
    check("Agent delegated on-chain: 10 per payment, 25 daily, 100 lifetime, allowlist = [merchant]", delegateTx.state === "confirmed", { policy: delegation.policy.address, explorer: explorer(delegateTx.signature) });

    const sdk = new FuseClient({ apiKey: key.secret, baseUrl, signer: await signerFromCryptoKeyPair(agent.keyPair), timeoutMs: 60_000 });
    const paid = await sdk.pay({ vaultId: created.vault.id, recipient: merchant.address, mint, amount: (5n * TOKEN).toString(), purpose: "Devnet dataset pull (order 1)", idempotencyKey: "devnet-legit-1" }, { timeoutMs: 120_000 });
    const paidOnChain = paid.confirmedSignature === null ? null : await rpc.outcome(paid.confirmedSignature, 60_000);
    check("Agent payment of 5 FUSE-DEV through API + SDK — confirmed on devnet with receipt", paid.status === "confirmed" && paidOnChain?.ok === true && (await rpc.balance(merchantAta)) === 5n * TOKEN, {
      security: paid.security === null ? null : { mode: paid.security.mode, decision: paid.security.decision, ai: paid.security.ai },
      explorer: paid.confirmedSignature === null ? null : explorer(paid.confirmedSignature),
    });

    const overLimit = await sdk.prepare({ vaultId: created.vault.id, recipient: merchant.address, mint, amount: (11n * TOKEN).toString(), purpose: "Over the per-payment limit", idempotencyKey: "devnet-over-1" });
    check("API refuses 11 > 10 per-payment limit before signing (no transaction sent)", overLimit.status === "blocked" && overLimit.reason?.code === "EXCEEDS_PER_PAYMENT_LIMIT", { reason: overLimit.reason });

    const policyAddress = delegation.policy.address;
    const direct = async (idempotencyKey: string, recipientToken: Address, amount: bigint) => {
      const id = await derivePaymentId({ vault: created.vault.address, agentId: agentRow.id, idempotencyKey });
      return rpc.send([getPayInstruction({ agent, payer: agent, vault: created.vault.address, policy: policyAddress, mint, vaultTokenAccount: created.vault.tokenAccount, recipientTokenAccount: recipientToken, receipt: await findReceiptAddress(created.vault.address, id), tokenProgram: TOKEN_PROGRAM_ADDRESS, amount, paymentId: id })], agent);
    };
    const redirect = await direct("devnet-direct-redirect", strangerAta, 5n * TOKEN);
    check("Stolen agent key, direct redirect to attacker (no API) — REJECTED ON-CHAIN 6013 RecipientNotAllowed", !redirect.ok && redirect.code === 6013, { explorer: explorer(redirect.signature) });
    const overDirect = await direct("devnet-direct-over", merchantAta, 11n * TOKEN);
    check("Stolen agent key, direct 11 > 10 — REJECTED ON-CHAIN 6010 ExceedsPerPaymentLimit", !overDirect.ok && overDirect.code === 6010, { explorer: explorer(overDirect.signature) });

    const stop = await api.must<{ backend: { effective: boolean }; onchain: { adminTransaction: { id: string; messageBase64: string; effective: boolean } | null }[] }>("POST", `/api/v1/agents/${agentRow.id}/emergency-stop`, { token: ownerToken, body: { onchainAction: "pause" } });
    const prepared = stop.onchain[0]?.adminTransaction ?? null;
    const paused = prepared === null ? null : await ownerSigns(api, ownerToken, prepared, owner, 90_000);
    const afterPause = await direct("devnet-after-pause", merchantAta, 1n * TOKEN);
    check("Emergency stop: API suspended now; on-chain pause owner-signed and confirmed; direct payment then fails 6004 AgentPaused", stop.backend.effective && prepared?.effective === false && paused?.state === "confirmed" && !afterPause.ok && afterPause.code === 6004, {
      pause: paused === null ? null : explorer(paused.signature),
      directAfterPause: explorer(afterPause.signature),
    });

    const vaultBalance = await rpc.balance(created.vault.tokenAccount);
    check("Final balances: vault 95, merchant 5, attacker 0", vaultBalance === 95n * TOKEN && (await rpc.balance(strangerAta)) === 0n, { vault: vaultBalance.toString(), vaultExplorer: account(created.vault.address) });
    const endBalance = (await rpc.rpc.getBalance(funder.address).send()).value;
    out("");
    out(`Funder spent ${((Number(startBalance) - Number(endBalance)) / 1e9).toFixed(4)} SOL on this run.`);
    out(failures === 0 ? "RESULT: all devnet checks passed" : `RESULT: ${String(failures)} check(s) FAILED`);
  } finally {
    if (app !== null) await app.close();
    await database.close();
    await admin.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    await admin.end();
  }
  const dir = fileURLToPath(new URL("../docs/evidence/", import.meta.url));
  writeFileSync(`${dir}devnet-verification.txt`, `${lines.join("\n")}\n`);
  writeFileSync(`${dir}devnet-verification.json`, `${JSON.stringify({ generatedAt: new Date().toISOString(), cluster: "devnet", rpc: RPC, programId: FUSE_PROGRAM_ADDRESS, failures, checks: evidence }, null, 2)}\n`);
  if (failures > 0) process.exitCode = 1;
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
  process.exitCode = 1;
});
