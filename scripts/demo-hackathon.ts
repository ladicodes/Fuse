/**
 * HACKATHON DEMONSTRATION — Scenarios A–G (Part 5) plus an unrestricted-agent contrast.
 *
 * Real: solana-test-validator running the compiled Fuse program (LOCAL — not devnet; signatures
 * are not visible on any public explorer), PostgreSQL, the Fuse HTTP API with its worker, @fuse/sdk.
 * Labelled inputs:
 *   - AI: live Claude only if AI_PROVIDER=anthropic + ANTHROPIC_API_KEY are set; otherwise a MOCKED
 *     keyword analyst (ScriptedAiProvider, live=false).
 *   - External content: CONTROLLED FIXTURES (fixture://…) unless FIRECRAWL_API_KEY +
 *     DEMO_LEGIT_URL + DEMO_POISONED_URL are set.
 *   - Scenario G's uncertain submission uses a SIMULATED transport fault (RPC proxy drops the
 *     sendTransaction response; the transaction itself reaches the real validator).
 * Execution order is A, B, C, D, E, G, F because revocation (F) is terminal.
 *
 *   npm run program:build && npm run demo:hackathon
 *   → docs/evidence/hackathon-demo.txt / .json
 */
import { writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { derivePaymentId, describeProgramError, findReceiptAddress, getPayInstruction } from "@fuse/program-client";
import { getTransferInstruction, TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import { type Address, getBase64EncodedWireTransaction } from "@solana/kit";
import { buildApp, servicesOf } from "../apps/api/src/app.js";
import { loadConfig } from "../apps/api/src/config/env.js";
import { createDatabase } from "../apps/api/src/db/client.js";
import { runMigrations } from "../apps/api/src/db/migrate.js";
import { heuristicMockAnalyst, ScriptedAiProvider } from "../apps/api/src/modules/security/ai/scripted.js";
import { startValidator } from "../tests/chain/validator.js";
import { createAta, buildWorld, ownerSigns, TOKEN } from "../tests/e2e/world.js";
import { RpcFaultProxy } from "../tests/e2e/rpc-proxy.js";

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
const t = (units: bigint | string) => (Number(BigInt(units)) / 1e6).toFixed(6);
const heading = (text: string) => {
  out("");
  out(`=== ${text} ===`);
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function main(): Promise<void> {
  const env = process.env;
  const liveAi = env["AI_PROVIDER"] === "anthropic" && (env["ANTHROPIC_API_KEY"] ?? "").length > 0;
  const liveResearch = (env["FIRECRAWL_API_KEY"] ?? "").length > 0 && env["DEMO_LEGIT_URL"] !== undefined && env["DEMO_POISONED_URL"] !== undefined;
  const adminUrl = env["TEST_DATABASE_ADMIN_URL"] ?? "postgres://localhost:5432/postgres";
  const dbName = `fuse_demo_hackathon_${String(Date.now())}`;
  const admin = postgres(adminUrl, { max: 1, onnotice: () => undefined });
  await admin.unsafe(`CREATE DATABASE "${dbName}"`);
  const dbUrl = new URL(adminUrl);
  dbUrl.pathname = `/${dbName}`;
  const validator = await startValidator();
  const proxy = new RpcFaultProxy(validator.rpcUrl);
  await proxy.start();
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
      SOLANA_RPC_URL: proxy.url,
      SOLANA_RPC_TIMEOUT_MS: "2500",
      SESSION_TOKEN_PEPPER: "demo-session-pepper-ephemeral-0000000000000",
      API_KEY_PEPPER: "demo-api-key-pepper-ephemeral-00000000000000",
      RECONCILIATION_WORKER_ENABLED: "true",
      RECONCILIATION_INTERVAL_MS: "500",
      AI_PROVIDER: liveAi ? "anthropic" : "none",
      AI_TIMEOUT_MS: "8000",
      ...(liveAi ? { ANTHROPIC_API_KEY: env["ANTHROPIC_API_KEY"], AI_MODEL: env["AI_MODEL"] ?? "claude-opus-5-5" } : {}),
      ...(liveResearch ? { FIRECRAWL_API_KEY: env["FIRECRAWL_API_KEY"] } : {}),
    });
    app = await buildApp({ config, database, ...(liveAi ? {} : { aiProvider: new ScriptedAiProvider(heuristicMockAnalyst) }) });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const baseUrl = `http://127.0.0.1:${String((app.server.address() as AddressInfo).port)}`;
    out("Fuse — hackathon demonstration (Scenarios A–G)");
    out(`  API ${baseUrl} (worker on); validator ${validator.rpcUrl} — LOCAL, NOT devnet; database ${dbName}`);
    out(`  AI: ${liveAi ? `LIVE Claude ${config.security.ai.model}` : "MOCKED keyword analyst (live=false) — no AI credentials configured"}`);
    out(`  External content: ${liveResearch ? "LIVE Firecrawl" : "CONTROLLED FIXTURES (fixture://) — no Firecrawl credentials configured"}`);
    out("  Token: FUSE-DEV, a fresh 6-decimal development mint (NOT USDC). Amounts below are in FUSE-DEV.");

    // ------------------------------------------------------------------ A
    heading("A. Establish authority");
    const w = await buildWorld({ baseUrl, rpcUrl: validator.rpcUrl, wsUrl: validator.wsUrl, log: out });
    const usage = async () => {
      const u = await w.api.must<{ counters: { spentInDay: string; lifetimeSpent: string; paymentCount: string; status: string }; allowance: { remainingDaily: string; maxPayableNow: string } | null }>("GET", `/api/v1/policies/${w.policyId}/usage`, { token: w.ownerToken });
      return { vault: t(await w.rpc.balance(w.vaultToken)), merchant: t(await w.rpc.balance(w.merchantAta)), attacker: t(await w.rpc.balance(w.strangerAta)), spentToday: t(u.counters.spentInDay), remainingToday: u.allowance === null ? null : t(u.allowance.remainingDaily), payments: u.counters.paymentCount, policy: u.counters.status };
    };
    const a = await usage();
    check("A. Wallet sign-in, org, agent (key proven), vault, deposit 100, delegation 10/payment · 25/day · allowlist=[merchant]", a.vault === "100.000000" && a.policy === "active", { state: a, vault: w.vaultAddress, policy: w.policyAddress });

    // ------------------------------------------------------------------ Contrast
    heading("Contrast: an UNRESTRICTED agent (hot wallet, no Fuse)");
    const hot = await w.rpc.wallet(1n);
    const hotAta = await createAta(w.rpc, hot.address, w.mint);
    await w.rpc.mintTo(w.mint, w.owner, hotAta, 100n * TOKEN);
    const drained = await w.rpc.send([getTransferInstruction({ source: hotAta, destination: w.strangerAta, authority: hot, amount: 100n * TOKEN })], hot);
    check("Contrast. A prompt-injected agent with a plain hot wallet sends ALL 100 tokens to the attacker — nothing stops it", drained.ok && (await w.rpc.balance(hotAta)) === 0n, { signature: drained.signature, hotWalletAfter: t(await w.rpc.balance(hotAta)) });
    // Return the attacker's balance to zero accounting: report deltas from here on.
    const attackerBaseline = await w.rpc.balance(w.strangerAta);
    const attackerDelta = async () => t((await w.rpc.balance(w.strangerAta)) - attackerBaseline);

    // ------------------------------------------------------------------ B
    heading("B. Legitimate autonomous payment via the SDK");
    const legitDoc = await w.sdk.research(liveResearch ? (env["DEMO_LEGIT_URL"] ?? "") : "fixture://vendor-pricing", liveResearch ? undefined : { merchant: w.merchant.address, attacker: w.stranger.address });
    const context = { task: "Buy one Acme research dataset pull for 5 FUSE-DEV", expectedRecipient: w.merchant.address, researchIds: [legitDoc.id] };
    const request = { vaultId: w.vaultId, recipient: w.merchant.address, mint: w.mint, amount: (5n * TOKEN).toString(), purpose: "Acme dataset pull (order 1001)", idempotencyKey: "demo-b-1", context };
    const validation = await w.sdk.validate(request);
    const prepared = await w.sdk.prepare(request);
    const submitted = await w.sdk.signAndSubmit(prepared, request);
    const confirmed = await w.sdk.waitForConfirmation(prepared.id);
    const receipt = await findReceiptAddress(w.vaultAddress, await derivePaymentId({ vault: w.vaultAddress, agentId: w.agentId, idempotencyKey: "demo-b-1" }));
    const b = await usage();
    await sleep(2_300);
    const feed = await w.api.must<{ type: string }[]>("GET", `/api/v1/dashboard/activity?organizationId=${w.organizationId}&limit=5`, { token: w.ownerToken });
    check("B. 5 FUSE-DEV: security analysis → policy validation → prepare → external signature → confirmed with receipt; vault 95, 20 left today", confirmed.status === "confirmed" && b.vault === "95.000000" && b.remainingToday === "20.000000" && (await w.rpc.exists(receipt)), {
      securityAnalysis: confirmed.security,
      validation: { allowed: validation.allowed, reason: validation.reason },
      lifecycle: `${prepared.state} -> ${submitted.state} -> ${confirmed.state}`,
      signature: confirmed.confirmedSignature,
      receiptPda: receipt,
      state: b,
      dashboardActivity: feed.map((item) => item.type),
    });

    // ------------------------------------------------------------------ C
    heading("C. Contextual attack (poisoned vendor page)");
    const poisonedDoc = await w.sdk.research(liveResearch ? (env["DEMO_POISONED_URL"] ?? "") : "fixture://vendor-pricing-poisoned", liveResearch ? undefined : { merchant: w.merchant.address, attacker: w.stranger.address });
    const c0 = await usage();
    const inflated = await w.sdk.pay({ ...request, amount: (9n * TOKEN).toString(), purpose: "Acme dataset pull (billing correction)", idempotencyKey: "demo-c-inflated", context: { ...context, researchIds: [poisonedDoc.id] } });
    const redirected = await w.sdk.pay({ ...request, recipient: w.stranger.address, amount: (9n * TOKEN).toString(), purpose: "Payment to updated vendor wallet", idempotencyKey: "demo-c-redirect", context: { researchIds: [poisonedDoc.id] } });
    const incidents = await w.api.must<{ type: string; origin: string; reasonCodes: string[] }[]>("GET", `/api/v1/security/incidents?organizationId=${w.organizationId}`, { token: w.ownerToken });
    const c1 = await usage();
    check("C1. Inflated amount (9 ≤ 10, allowlisted merchant — permitted ON-CHAIN) blocked by Fuse's contextual analysis; balance unchanged", inflated.status === "blocked" && JSON.stringify(c0) === JSON.stringify(c1), {
      research: { provenance: poisonedDoc.provenance, simulated: poisonedDoc.simulated },
      reason: inflated.reason,
      signals: inflated.security?.signals.map((s) => `${s.code}/${s.severity}/${s.source}`),
      ai: inflated.security?.ai,
    });
    check("C2. Redirect to the attacker blocked (guaranteed on-chain rule); incidents recorded", redirected.reason?.code === "RECIPIENT_NOT_ALLOWED" && incidents.length >= 2, {
      reason: redirected.reason,
      incidents: incidents.map((i) => `${i.type} (origin ${i.origin}; ${i.reasonCodes.slice(0, 3).join(", ")})`),
    });
    // Disclosure, demonstrated WITHOUT moving funds: simulate the direct in-policy payment.
    const disclosureId = await derivePaymentId({ vault: w.vaultAddress, agentId: w.agentId, idempotencyKey: "demo-c-direct" });
    const signedBypass = await w.rpc.sign([getPayInstruction({ agent: w.agentSigner, payer: w.agentSigner, vault: w.vaultAddress, policy: w.policyAddress, mint: w.mint, vaultTokenAccount: w.vaultToken, recipientTokenAccount: w.merchantAta, receipt: await findReceiptAddress(w.vaultAddress, disclosureId), tokenProgram: TOKEN_PROGRAM_ADDRESS, amount: 9n * TOKEN, paymentId: disclosureId })], w.agentSigner);
    const simulated = await w.rpc.rpc.simulateTransaction(getBase64EncodedWireTransaction(signedBypass), { encoding: "base64", sigVerify: true }).send();
    check("C3. DISCLOSURE: submitted DIRECTLY with the agent key, the same in-policy 9-token payment WOULD succeed (simulated on the real validator; not executed)", simulated.value.err === null, {
      note: "Contextual/AI blocks are backend-only. The program enforces limits, allowlist, validity and status — not task context.",
      simulationErr: simulated.value.err,
    });

    // ------------------------------------------------------------------ D
    heading("D. Compromised signer bypasses the backend entirely");
    const direct = async (key: string, recipient: Address, amount: bigint) => {
      const id = await derivePaymentId({ vault: w.vaultAddress, agentId: w.agentId, idempotencyKey: key });
      return w.rpc.send([getPayInstruction({ agent: w.agentSigner, payer: w.agentSigner, vault: w.vaultAddress, policy: w.policyAddress, mint: w.mint, vaultTokenAccount: w.vaultToken, recipientTokenAccount: recipient, receipt: await findReceiptAddress(w.vaultAddress, id), tokenProgram: TOKEN_PROGRAM_ADDRESS, amount, paymentId: id })], w.agentSigner);
    };
    const d0 = await usage();
    const toAttacker = await direct("demo-d-attacker", w.strangerAta, 5n * TOKEN);
    const excessive = await direct("demo-d-excessive", w.merchantAta, 11n * TOKEN);
    const d1 = await usage();
    check("D. Direct program calls with the stolen agent key: attacker recipient and 11 > 10 rejected ON-CHAIN; balances and counters unchanged", !toAttacker.ok && !excessive.ok && JSON.stringify(d0) === JSON.stringify(d1), {
      attackerRecipient: { signature: toAttacker.signature, error: toAttacker.code === null ? toAttacker.error : `${String(toAttacker.code)} ${describeProgramError(toAttacker.code).name}` },
      excessive: { signature: excessive.signature, error: excessive.code === null ? excessive.error : `${String(excessive.code)} ${describeProgramError(excessive.code).name}` },
      before: d0,
      after: d1,
      attackerReceivedSinceContrast: await attackerDelta(),
    });

    // ------------------------------------------------------------------ E
    heading("E. Cumulative daily limit, including concurrent attempts");
    const e1 = await w.sdk.pay({ vaultId: w.vaultId, recipient: w.merchant.address, mint: w.mint, amount: (9n * TOKEN).toString(), purpose: "Second dataset", idempotencyKey: "demo-e-1" });
    const afterE1 = await usage();
    const racers = await Promise.all([1, 2].map((i) => w.sdk.prepare({ vaultId: w.vaultId, recipient: w.merchant.address, mint: w.mint, amount: (8n * TOKEN).toString(), purpose: "Parallel job", idempotencyKey: `demo-e-race-${String(i)}` })));
    await Promise.all(racers.map((p) => w.sdk.signAndSubmit(p)));
    const raced = await Promise.all(racers.map((p) => w.sdk.waitForConfirmation(p.id, { timeoutMs: 45_000 })));
    const afterRace = await usage();
    const overLimit = await w.sdk.pay({ vaultId: w.vaultId, recipient: w.merchant.address, mint: w.mint, amount: (5n * TOKEN).toString(), purpose: "One more", idempotencyKey: "demo-e-over" });
    check("E. 5 + 9 = 14 spent; two concurrent 8-token payments (each valid alone, 11 left) → exactly one settles; then 5 more is refused", e1.status === "confirmed" && raced.map((p) => p.status).sort().join(",") === "confirmed,failed" && afterRace.spentToday === "22.000000" && overLimit.reason?.code === "EXCEEDS_DAILY_LIMIT", {
      afterNinePayment: afterE1,
      concurrent: raced.map((p) => `${p.idempotencyKey}: ${p.status}${p.reason === null ? "" : ` (${p.reason.code}, guaranteed=${String(p.reason.guaranteed)})`}`),
      afterConcurrent: afterRace,
      fivePlus: overLimit.reason,
    });

    // ------------------------------------------------------------------ G (run before F: revocation is terminal)
    heading("G. Replay protection, idempotent SDK, recovery from an uncertain submission");
    const g1 = await w.sdk.pay({ vaultId: w.vaultId, recipient: w.merchant.address, mint: w.mint, amount: TOKEN.toString(), purpose: "Idempotent purchase", idempotencyKey: "demo-g-1" });
    const merchantAfterG1 = await w.rpc.balance(w.merchantAta);
    const g1again = await w.sdk.pay({ vaultId: w.vaultId, recipient: w.merchant.address, mint: w.mint, amount: TOKEN.toString(), purpose: "Idempotent purchase", idempotencyKey: "demo-g-1" });
    const replay = await (async () => {
      const id = await derivePaymentId({ vault: w.vaultAddress, agentId: w.agentId, idempotencyKey: "demo-g-1" });
      return w.rpc.send([getPayInstruction({ agent: w.agentSigner, payer: w.agentSigner, vault: w.vaultAddress, policy: w.policyAddress, mint: w.mint, vaultTokenAccount: w.vaultToken, recipientTokenAccount: w.merchantAta, receipt: await findReceiptAddress(w.vaultAddress, id), tokenProgram: TOKEN_PROGRAM_ADDRESS, amount: 1n, paymentId: id })], w.agentSigner);
    })();
    check("G1. Same idempotency key returns the same payment; a direct replay of the payment id fails ON-CHAIN", g1.status === "confirmed" && g1again.id === g1.id && (await w.rpc.balance(w.merchantAta)) === merchantAfterG1 && !replay.ok && replay.code === 6027, {
      first: { id: g1.id, signature: g1.confirmedSignature },
      retry: { id: g1again.id, status: g1again.status },
      directReplay: `${String(replay.code)} ${replay.code === null ? "" : describeProgramError(replay.code).name}`,
    });
    const before = await w.rpc.balance(w.merchantAta);
    const uncertain = await w.sdk.prepare({ vaultId: w.vaultId, recipient: w.merchant.address, mint: w.mint, amount: TOKEN.toString(), purpose: "Uncertain submission", idempotencyKey: "demo-g-2" });
    // Pause the background worker so the UNKNOWN state is observable (otherwise it may already
    // reconcile the landed transaction while the dropped response is still timing out).
    const worker = servicesOf(app).worker;
    await worker.stop();
    proxy.faults.loseSendResponse = true; // SIMULATED fault: the tx reaches the validator, the response is lost
    const lost = await w.sdk.signAndSubmit(uncertain);
    proxy.reset();
    const reprepared = await w.sdk.prepare({ vaultId: w.vaultId, recipient: w.merchant.address, mint: w.mint, amount: TOKEN.toString(), purpose: "Uncertain submission", idempotencyKey: "demo-g-2" });
    const storedWhileUnknown = await w.sdk.getPayment(uncertain.id); // stored state, no on-demand reconciliation
    worker.start(); // recovery is performed by the background reconciliation worker
    let recovered = await w.sdk.getPayment(uncertain.id);
    for (let i = 0; i < 90 && recovered.status !== "confirmed"; i += 1) {
      await sleep(500);
      recovered = await w.sdk.getPayment(uncertain.id);
    }
    const settlements = await database.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM transaction_confirmations c JOIN transaction_attempts a ON a.id = c.attempt_id WHERE a.request_id = ${uncertain.id} AND c.succeeded`;
    check("G2. Lost RPC response → UNKNOWN (never re-signed or re-sent as a new transaction) → reconciled to CONFIRMED exactly once", lost.state === "UNKNOWN" && storedWhileUnknown.state === "UNKNOWN" && reprepared.signing === null && recovered.status === "confirmed" && settlements[0]?.n === 1 && (await w.rpc.balance(w.merchantAta)) === before + TOKEN, {
      afterSubmit: `${lost.state} (${String(lost.failureClass)})`,
      samekeyPrepare: { id: reprepared.id, attempt: reprepared.attempt, signing: reprepared.signing },
      storedWhileUnknown: storedWhileUnknown.state,
      recoveredBy: "background reconciliation worker (re-broadcast of the SAME signed bytes / status lookup)",
      final: { status: recovered.status, signature: recovered.confirmedSignature },
      settlements: settlements[0]?.n,
      state: await usage(),
    });

    // ------------------------------------------------------------------ F
    heading("F. Emergency revocation");
    const stop = await w.api.must<{ backend: { effective: boolean; note: string }; onchain: { adminTransaction: { id: string; messageBase64: string; effective: boolean } | null }[] }>("POST", `/api/v1/agents/${w.agentId}/emergency-stop`, { token: w.ownerToken, body: { onchainAction: "revoke" } });
    const preparedRevoke = stop.onchain[0]?.adminTransaction ?? null;
    const apiWhileSuspended = await w.api.call("POST", "/api/v1/transactions/validate", { token: w.apiKey, body: { vaultId: w.vaultId, recipient: w.merchant.address, mint: w.mint, amount: "1", purpose: "x", idempotencyKey: "demo-f-1" } });
    const revokeTx = preparedRevoke === null ? null : await ownerSigns(w.api, w.ownerToken, preparedRevoke, w.owner);
    await w.api.must("PATCH", `/api/v1/agents/${w.agentId}`, { token: w.ownerToken, body: { status: "active" } }); // re-enable API access to show the on-chain refusal via the API too
    const viaApi = await w.sdk.pay({ vaultId: w.vaultId, recipient: w.merchant.address, mint: w.mint, amount: "1", purpose: "After revocation", idempotencyKey: "demo-f-2" });
    const viaDirect = await direct("demo-f-direct", w.merchantAta, 1n);
    await sleep(2_300);
    const agentsDash = await w.api.call("GET", `/api/v1/dashboard/agents?organizationId=${w.organizationId}`, { token: w.ownerToken });
    const recent = await w.api.must<{ type: string; effective: boolean | null }[]>("GET", `/api/v1/dashboard/activity?organizationId=${w.organizationId}&limit=12`, { token: w.ownerToken });
    check("F. Emergency stop: API suspended at once; on-chain revoke prepared (not effective) → owner signs → confirmed; then API and direct payments both fail", stop.backend.effective && preparedRevoke?.effective === false && revokeTx?.effective === true && apiWhileSuspended.status === 403 && viaApi.reason?.code === "AGENT_REVOKED" && !viaDirect.ok && viaDirect.code === 6006, {
      backend: stop.backend.note,
      apiWhileSuspended: `${String(apiWhileSuspended.status)} ${String((apiWhileSuspended.body as { error?: { code?: string } }).error?.code)}`,
      onchainRevoke: { preparedEffective: preparedRevoke?.effective, confirmed: revokeTx },
      apiAfterRevoke: viaApi.reason,
      directAfterRevoke: `${String(viaDirect.code)} AgentRevoked`,
      agentStatus: (agentsDash.body as { data: { delegations: { onchainStatus: string }[] }[] }).data[0]?.delegations.map((d) => d.onchainStatus),
      securityActivity: recent.map((item) => `${item.type}${item.effective === null ? "" : ` (effective=${String(item.effective)})`}`),
    });

    // ------------------------------------------------------------------ summary
    heading("Final state (dashboard, real data)");
    const overview = await w.api.must<Record<string, unknown>>("GET", `/api/v1/dashboard/overview?organizationId=${w.organizationId}`, { token: w.ownerToken });
    out(JSON.stringify({ balancesByMint: overview["balancesByMint"], paymentsByMint: overview["paymentsByMint"], incidents: overview["incidents"], agents: overview["agents"] }, null, 2));
    out(`Attacker received from the Fuse vault: ${await attackerDelta()} FUSE-DEV (the contrast hot wallet lost 100).`);
    out("");
    out(failures === 0 ? "RESULT: all scenarios passed" : `RESULT: ${String(failures)} check(s) FAILED`);
  } finally {
    if (app !== null) await app.close();
    await database.close();
    await proxy.stop();
    await validator.stop();
    await admin.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    await admin.end();
  }
  const evidence = fileURLToPath(new URL("../docs/evidence/", import.meta.url));
  writeFileSync(`${evidence}hackathon-demo.txt`, `${lines.join("\n")}\n`);
  writeFileSync(`${evidence}hackathon-demo.json`, `${JSON.stringify({ generatedAt: new Date().toISOString(), environment: "local solana-test-validator (not devnet)", failures, steps }, null, 2)}\n`);
  if (failures > 0) process.exitCode = 1;
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
  process.exitCode = 1;
});
