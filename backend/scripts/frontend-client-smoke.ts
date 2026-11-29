/**
 * FRONTEND CLIENT SMOKE TEST — runs the dashboard's own API client (frontend/src/live/*) against
 * the real stack: solana-test-validator with the compiled Fuse program, a fresh PostgreSQL
 * database and the Fuse HTTP API. Local only, never devnet.
 *
 *   npm run test:frontend-client
 */
import type { AddressInfo } from "node:net";
import postgres from "postgres";
import { signBytes } from "@solana/kit";
import { buildApp } from "../apps/api/src/app.js";
import { loadConfig } from "../apps/api/src/config/env.js";
import { createDatabase } from "../apps/api/src/db/client.js";
import { runMigrations } from "../apps/api/src/db/migrate.js";
import { startValidator } from "../tests/chain/validator.js";
import { RpcEnv } from "../tests/chain/rpc-env.js";
import { createAta } from "../tests/e2e/world.js";
import { FuseApi, formatUnits, parseUnits } from "../../frontend/src/live/api.js";
import { agentPay, generateAgentKey, getSolBalance, requestAirdrop } from "../../frontend/src/live/agent.js";

let failures = 0;
function check(label: string, ok: boolean, detail = "") {
  if (!ok) failures += 1;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? `  (${detail})` : ""}\n`);
}

async function main() {
  const adminUrl = process.env["TEST_DATABASE_ADMIN_URL"] ?? "postgres://localhost:5432/postgres";
  const dbName = `fuse_fe_smoke_${String(Date.now())}`;
  const admin = postgres(adminUrl, { max: 1, onnotice: () => undefined });
  await admin.unsafe(`CREATE DATABASE "${dbName}"`);
  const dbUrl = new URL(adminUrl);
  dbUrl.pathname = `/${dbName}`;
  const validator = await startValidator();
  const database = createDatabase({ url: dbUrl.toString(), poolMax: 5 });
  let app: Awaited<ReturnType<typeof buildApp>> | null = null;
  try {
    await runMigrations(database);
    const config = loadConfig({
      NODE_ENV: "development",
      LOG_LEVEL: "silent",
      DATABASE_URL: dbUrl.toString(),
      AUTH_DOMAIN: "localhost:5173",
      AUTH_URI: "http://localhost:5173",
      SOLANA_CLUSTER: "localnet",
      SOLANA_RPC_URL: validator.rpcUrl,
      SESSION_TOKEN_PEPPER: "smoke-session-pepper-ephemeral-00000000000000",
      API_KEY_PEPPER: "smoke-api-key-pepper-ephemeral-000000000000000",
      RECONCILIATION_WORKER_ENABLED: "true",
      RECONCILIATION_INTERVAL_MS: "500",
    });
    app = await buildApp({ config, database });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const baseUrl = `http://127.0.0.1:${String((app.server.address() as AddressInfo).port)}`;
    const rpc = await RpcEnv.create(validator.rpcUrl, validator.wsUrl);

    // Owner wallet: stands in for Phantom's signMessage.
    const owner = await rpc.wallet(10n);
    const ownerSign = async (bytes: Uint8Array) => new Uint8Array(await signBytes(owner.keyPair.privateKey, bytes));
    const merchant = await rpc.wallet(1n);
    const attacker = await rpc.wallet(1n);

    const api = new FuseApi(baseUrl);
    check("health", (await api.health()).status === "ok");
    const token = await api.signIn(owner.address, ownerSign);
    check("wallet sign-in returns a session", token.startsWith("fuse_sess_"));
    const me = await api.me();
    check("auth/me", typeof me.user.id === "string");

    const org = await api.createOrganization("Smoke Org");
    check("create organization", (await api.organizations()).some((o) => o.id === org.id));

    const agent = await api.createAgent(org.id, "research-agent", "smoke");
    const agentKey = await generateAgentKey();
    const bound = await api.bindSigner(agent.id, agentKey.address, agentKey.sign);
    check("bind WebCrypto agent signer", bound.publicKey === agentKey.address);
    const apiKey = await api.issueApiKey(agent.id, "dashboard-demo");
    check("issue API key", apiKey.secret.startsWith("fuse_ak_"));
    await requestAirdrop(validator.rpcUrl, agentKey.address, 1_000_000_000);
    for (let i = 0; i < 60 && (await getSolBalance(validator.rpcUrl, agentKey.address)) === 0; i++) await new Promise((r) => setTimeout(r, 500));
    check("airdrop to agent key", (await getSolBalance(validator.rpcUrl, agentKey.address)) > 0);

    const mint = await rpc.createMint(owner.address);
    const ownerAta = await createAta(rpc, owner.address, mint);
    await createAta(rpc, merchant.address, mint);
    await createAta(rpc, attacker.address, mint);
    await rpc.mintTo(mint, owner, ownerAta, 100_000_000n);

    const created = await api.createVault({ organizationId: org.id, label: "Research budget", mint, ownerWallet: owner.address });
    const createTx = await api.signAndSubmit(created.adminTransaction, ownerSign);
    check("create vault (owner-signed)", createTx.state === "confirmed" && createTx.effective, createTx.state);
    const vaultId = created.vault.id;

    const dep = await api.signAndSubmit(await api.prepareDeposit(vaultId, parseUnits("100")), ownerSign);
    check("deposit 100", dep.state === "confirmed");
    const bal = await api.vaultBalance(vaultId);
    check("vault balance reads 100.00", formatUnits(bal.amount) === "100.00", formatUnits(bal.amount));

    const deleg = await api.prepareDelegation(vaultId, {
      agentId: agent.id,
      maxPerPayment: parseUnits("10"),
      dailyLimit: parseUnits("25"),
      lifetimeLimit: parseUnits("100"),
      recipientMode: "allowlist",
      allowlist: [merchant.address],
    });
    const delegTx = await api.signAndSubmit(deleg.adminTransaction, ownerSign);
    check("delegate agent (10/tx, 25/day)", delegTx.state === "confirmed");
    const policies = await api.policies(vaultId);
    check("policy is active on-chain", policies[0]?.onChain?.status === "active");

    const base = { vaultId, mint, purpose: "smoke dataset" };
    const ok = await agentPay(baseUrl, apiKey.secret, agentKey, { ...base, recipient: merchant.address, amount: parseUnits("5"), idempotencyKey: "smoke-1" });
    check("agent pays 5 to merchant → confirmed", ok.status === "confirmed", `${ok.state}${ok.reason ? ` ${ok.reason.code}` : ""}`);
    const evil = await agentPay(baseUrl, apiKey.secret, agentKey, { ...base, recipient: attacker.address, amount: parseUnits("5"), idempotencyKey: "smoke-2" });
    check("agent pays attacker → blocked (guaranteed)", evil.status === "blocked" && evil.reason?.guaranteed === true, evil.reason?.code);
    const big = await agentPay(baseUrl, apiKey.secret, agentKey, { ...base, recipient: merchant.address, amount: parseUnits("11"), idempotencyKey: "smoke-3" });
    check("agent pays 11 > 10 → blocked", big.status === "blocked", big.reason?.code);

    const txs = await api.transactions(org.id);
    check("transactions list has 3 payments", txs.length === 3, String(txs.length));
    const overview = await api.overview(org.id);
    check("dashboard overview", overview["chain"]?.available === true);
    const incidents = await api.incidents(org.id);
    check("incidents recorded", incidents.length > 0, String(incidents.length));
    if (incidents[0]) {
      const ack = await api.acknowledgeIncident(incidents[0].id);
      check("acknowledge incident", ack.status === "acknowledged");
    }

    const stop = await api.emergencyStop(agent.id, "pause");
    check("emergency stop suspends API now", stop.backend.effective === true);
    const pauseTx = stop.onchain[0]?.adminTransaction;
    if (pauseTx) {
      const signed = await api.signAndSubmit(pauseTx, ownerSign);
      check("on-chain pause confirmed", signed.state === "confirmed" && signed.effective);
    } else check("on-chain pause prepared", false);
    const after = await api.policies(vaultId);
    check("policy now paused on-chain", after[0]?.onChain?.status === "paused", after[0]?.onChain?.status);

    await new Promise((r) => setTimeout(r, 2500));
    const feed = await api.activity(org.id);
    check("activity feed has events", feed.data.length > 0, String(feed.data.length));

    await api.logout();
    check("logout clears token", api.token === null);
  } finally {
    await app?.close();
    await database.close?.();
    validator.stop();
    await admin.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`).catch(() => undefined);
    await admin.end();
  }
  process.stdout.write(failures ? `\n${failures} FAILED\n` : "\nALL PASSED\n");
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
