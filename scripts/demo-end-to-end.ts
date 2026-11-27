/**
 * COMBINED END-TO-END DEMONSTRATION (Parts 2 + 3), steps 1–16 of the authorization brief.
 *
 * Real components: solana-test-validator with the compiled Fuse program (local — NOT devnet),
 * a fresh PostgreSQL database, the Fuse HTTP API (with its background reconciliation worker) and
 * the @fuse/sdk examples. Development token: freshly created mint "FUSE-DEV" (6 decimals).
 *
 *   npm run program:build && npm run demo:e2e
 *   → docs/evidence/parts-2-3-end-to-end.txt / .json
 */
import { writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { derivePaymentId, describeProgramError, findReceiptAddress, getPayInstruction } from "@fuse/program-client";
import { TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import type { Address } from "@solana/kit";
import { buildApp } from "../apps/api/src/app.js";
import { loadConfig } from "../apps/api/src/config/env.js";
import { createDatabase } from "../apps/api/src/db/client.js";
import { runMigrations } from "../apps/api/src/db/migrate.js";
import { run as allowanceExample } from "../packages/sdk/examples/allowance.js";
import { run as trackedExample } from "../packages/sdk/examples/confirmation-tracking.js";
import { run as safeRetryExample } from "../packages/sdk/examples/safe-retry.js";
import { run as unauthorizedExample } from "../packages/sdk/examples/unauthorized-payment.js";
import { startValidator } from "../tests/chain/validator.js";
import { buildWorld, ownerSigns, TOKEN } from "../tests/e2e/world.js";

const lines: string[] = [];
const steps: Record<string, unknown>[] = [];
let failures = 0;
const out = (line: string) => {
  lines.push(line);
  process.stdout.write(`${line}\n`);
};
const check = (label: string, ok: boolean, evidence: Record<string, unknown>) => {
  if (!ok) failures += 1;
  steps.push({ step: label, ok, ...evidence });
  out(`${ok ? "PASS" : "FAIL"}  ${label}`);
  for (const [key, value] of Object.entries(evidence)) out(`        ${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`);
};
const tokens = (units: bigint | string) => `${(Number(BigInt(units)) / 1e6).toFixed(6)} FUSE-DEV`;

async function main(): Promise<void> {
  const adminUrl = process.env["TEST_DATABASE_ADMIN_URL"] ?? "postgres://localhost:5432/postgres";
  const dbName = `fuse_demo_${String(Date.now())}`;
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
      SESSION_TOKEN_PEPPER: "demo-session-pepper-ephemeral-0000000000000",
      API_KEY_PEPPER: "demo-api-key-pepper-ephemeral-00000000000000",
      RECONCILIATION_WORKER_ENABLED: "true",
      RECONCILIATION_INTERVAL_MS: "500",
    });
    app = await buildApp({ config, database });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const baseUrl = `http://127.0.0.1:${String((app.server.address() as AddressInfo).port)}`;
    out(`Fuse combined demonstration — API ${baseUrl}, validator ${validator.rpcUrl} (local, NOT devnet), database ${dbName}`);
    out("");

    // ---------------------------------------------------------------- steps 1–7
    const w = await buildWorld({ baseUrl, rpcUrl: validator.rpcUrl, wsUrl: validator.wsUrl, log: out });
    const state = async () => {
      const usage = await w.api.must<{ counters: { spentInDay: string; lifetimeSpent: string; paymentCount: string; status: string }; allowance: { remainingDaily: string; maxPayableNow: string } | null }>("GET", `/api/v1/policies/${w.policyId}/usage`, { token: w.ownerToken });
      return {
        vault: (await w.rpc.balance(w.vaultToken)).toString(),
        merchant: (await w.rpc.balance(w.merchantAta)).toString(),
        attacker: (await w.rpc.balance(w.strangerAta)).toString(),
        spentInDay: usage.counters.spentInDay,
        lifetimeSpent: usage.counters.lifetimeSpent,
        paymentCount: usage.counters.paymentCount,
        policyStatus: usage.counters.status,
      };
    };
    const base = { vaultId: w.vaultId, mint: w.mint };
    const s0 = await state();
    check("1-7. setup confirmed on-chain", s0.vault === (100n * TOKEN).toString() && s0.policyStatus === "active", { vaultBalance: tokens(s0.vault), policy: w.policyAddress, vault: w.vaultAddress, mint: w.mint });

    // ---------------------------------------------------------------- 8–10 authorized payment via the SDK
    const transitions: string[] = [];
    const paid = await trackedExample(w.sdk, { ...base, recipient: w.merchant.address, amount: (5n * TOKEN).toString(), purpose: "Research API payment", idempotencyKey: "research-task-001" }, (p) => transitions.push(p.state));
    const [persisted] = await database.sql<{ state: string; confirmed_signature: string; receipt_verified: boolean }[]>`
      SELECT r.state, r.confirmed_signature, c.receipt_verified FROM transaction_requests r
      JOIN transaction_attempts a ON a.request_id = r.id JOIN transaction_confirmations c ON c.attempt_id = a.id WHERE r.id = ${paid.id}`;
    const s1 = await state();
    const allowance = await allowanceExample(w.sdk, w.vaultId);
    check("8-9. agent pays 5 FUSE-DEV via the SDK; confirmed and persisted", paid.status === "confirmed" && persisted?.receipt_verified === true, {
      transitions: transitions.join(" -> "),
      signature: paid.confirmedSignature,
      persisted: persisted,
    });
    check("10. vault balance and remaining allowance updated", s1.vault === (95n * TOKEN).toString() && allowance.remainingDaily === (20n * TOKEN).toString(), {
      vaultBalance: `${tokens(s0.vault)} -> ${tokens(s1.vault)}`,
      counters: `spentInDay ${s0.spentInDay} -> ${s1.spentInDay}, lifetime ${s0.lifetimeSpent} -> ${s1.lifetimeSpent}`,
      allowance: allowance,
    });

    // ---------------------------------------------------------------- 11–12 rejected requests
    const s2a = await state();
    const excessive = await unauthorizedExample(w.sdk, { ...base, recipient: w.merchant.address, amount: (11n * TOKEN).toString(), idempotencyKey: "excessive-001" });
    const stranger = await unauthorizedExample(w.sdk, { ...base, recipient: w.stranger.address, amount: TOKEN.toString(), idempotencyKey: "attacker-001" });
    const s2b = await state();
    check("11. excessive payment (11 > 10 per payment) rejected", excessive.reason?.code === "EXCEEDS_PER_PAYMENT_LIMIT" && JSON.stringify(s2a) === JSON.stringify(s2b), { payment: excessive.id, reason: excessive.reason, signed: excessive.signature !== null });
    check("12. unauthorized recipient rejected", stranger.reason?.code === "RECIPIENT_NOT_ALLOWED" && s2b.attacker === "0", { payment: stranger.id, reason: stranger.reason, balancesUnchanged: JSON.stringify(s2a) === JSON.stringify(s2b) });

    // ---------------------------------------------------------------- 13 direct backend bypass
    const s3a = await state();
    const bypassId = await derivePaymentId({ vault: w.vaultAddress, agentId: w.agentId, idempotencyKey: "bypass-001" });
    const directPay = async (recipient: Address, amount: bigint, id: Uint8Array) =>
      w.rpc.send([getPayInstruction({ agent: w.agentSigner, payer: w.agentSigner, vault: w.vaultAddress, policy: w.policyAddress, mint: w.mint, vaultTokenAccount: w.vaultToken, recipientTokenAccount: recipient, receipt: await findReceiptAddress(w.vaultAddress, id), tokenProgram: TOKEN_PROGRAM_ADDRESS, amount, paymentId: id })], w.agentSigner);
    const bypass = await directPay(w.strangerAta, 8n * TOKEN, bypassId);
    const s3b = await state();
    check("13. direct program call with the agent key (no API) to the attacker fails ON-CHAIN", !bypass.ok && bypass.code === 6013 && JSON.stringify(s3a) === JSON.stringify(s3b), {
      signature: bypass.signature,
      programError: bypass.code === null ? bypass.error : describeProgramError(bypass.code).name,
      before: s3a,
      after: s3b,
    });

    // ---------------------------------------------------------------- 14 duplicate logical payment
    const s4a = await state();
    const retry = await safeRetryExample(w.sdk, { ...base, recipient: w.merchant.address, amount: TOKEN.toString(), purpose: "Retried payment", idempotencyKey: "retry-001" });
    const s4b = await state();
    const firstId = await derivePaymentId({ vault: w.vaultAddress, agentId: w.agentId, idempotencyKey: "research-task-001" });
    const replay = await directPay(w.merchantAta, 1n, firstId);
    const s4c = await state();
    check(
      "14. duplicate logical payment cannot settle twice (API retry + direct replay with fresh blockhash)",
      retry.retry.id === retry.first.id && retry.conflict === "IDEMPOTENCY_CONFLICT" && BigInt(s4b.merchant) - BigInt(s4a.merchant) === TOKEN && replay.code === 6027 && JSON.stringify(s4b) === JSON.stringify(s4c),
      {
        apiRetry: `same payment ${retry.first.id}; settled once (${tokens(BigInt(s4b.merchant) - BigInt(s4a.merchant))}); conflicting reuse -> ${String(retry.conflict)}`,
        directReplaySignature: replay.signature,
        directReplayError: replay.code === null ? replay.error : describeProgramError(replay.code).name,
      },
    );

    // ---------------------------------------------------------------- 15–16 revocation
    const revokeTx = await w.api.must<{ id: string; messageBase64: string }>("POST", `/api/v1/policies/${w.policyId}/revoke/prepare`, { token: w.ownerToken });
    const revoked = await ownerSigns(w.api, w.ownerToken, revokeTx, w.owner);
    const s5a = await state();
    check("15. owner revokes the agent's on-chain authority (confirmed)", revoked.state === "confirmed" && revoked.effective && s5a.policyStatus === "revoked", { signature: revoked.signature, policyStatus: s5a.policyStatus });
    const afterApi = await w.sdk.pay({ ...base, recipient: w.merchant.address, amount: TOKEN.toString(), purpose: "after revocation", idempotencyKey: "after-revoke-001" });
    const afterDirect = await directPay(w.merchantAta, TOKEN, await derivePaymentId({ vault: w.vaultAddress, agentId: w.agentId, idempotencyKey: "after-revoke-direct" }));
    const s5b = await state();
    check("16. otherwise-valid payment after confirmed revocation fails (API and on-chain)", afterApi.reason?.code === "AGENT_REVOKED" && afterDirect.code === 6006 && JSON.stringify(s5a) === JSON.stringify(s5b), {
      api: { status: afterApi.status, reason: afterApi.reason },
      directSignature: afterDirect.signature,
      directError: afterDirect.code === null ? afterDirect.error : describeProgramError(afterDirect.code).name,
      balancesUnchanged: JSON.stringify(s5a) === JSON.stringify(s5b),
    });

    const final = await state();
    out("");
    out(`Final: vault ${tokens(final.vault)}, merchant ${tokens(final.merchant)}, attacker ${tokens(final.attacker)}, lifetimeSpent ${final.lifetimeSpent}, payments ${final.paymentCount}, policy ${final.policyStatus}`);
    out(failures === 0 ? "ALL 16 STEPS PASSED" : `${String(failures)} STEP(S) FAILED`);
    const target = (ext: string) => fileURLToPath(new URL(`../docs/evidence/parts-2-3-end-to-end.${ext}`, import.meta.url));
    writeFileSync(target("txt"), `${lines.join("\n")}\n`);
    writeFileSync(target("json"), `${JSON.stringify({ generatedAt: new Date().toISOString(), environment: "local solana-test-validator + PostgreSQL 16 + Fuse API + @fuse/sdk (not devnet)", allPassed: failures === 0, steps, final }, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v), 2)}\n`);
  } finally {
    if (app !== null) await app.close();
    await database.close();
    await validator.stop();
    await admin.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    await admin.end();
  }
  if (failures > 0) process.exitCode = 1;
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
  process.exitCode = 1;
});
