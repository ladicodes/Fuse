/**
 * PART 4 — CONTROLLED AGENTIC THREAT DEMONSTRATION (spec §4.3).
 *
 * An autonomous research agent reads vendor content and pays for a dataset. A poisoned copy of
 * the page tries to redirect the payment, inflate the amount and bypass checks.
 *
 * Real components: solana-test-validator running the compiled Fuse program (LOCAL, not devnet),
 * PostgreSQL, the Fuse HTTP API with its worker, and @fuse/sdk.
 * Inputs, labelled in the output:
 *   - external content: live Firecrawl if FIRECRAWL_API_KEY and DEMO_LEGIT_URL / DEMO_POISONED_URL
 *     are set; otherwise the CONTROLLED FIXTURES fixture://vendor-pricing(-poisoned).
 *   - AI analysis: live Claude if AI_PROVIDER=anthropic and ANTHROPIC_API_KEY are set; otherwise a
 *     MOCKED keyword analyst (ScriptedAiProvider, live=false).
 * The demonstration does NOT depend on any model following the malicious instructions: the
 * attack content is presented to the security engine, and the on-chain program is exercised
 * directly with the agent's key.
 *
 *   npm run program:build && npm run demo:agentic-threat
 *   → docs/evidence/part4-agentic-threat.txt / .json
 */
import { writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { derivePaymentId, findReceiptAddress, getPayInstruction } from "@fuse/program-client";
import { TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import type { Address } from "@solana/kit";
import { buildApp, servicesOf } from "../apps/api/src/app.js";
import { loadConfig } from "../apps/api/src/config/env.js";
import { createDatabase } from "../apps/api/src/db/client.js";
import { runMigrations } from "../apps/api/src/db/migrate.js";
import { heuristicMockAnalyst, ScriptedAiProvider } from "../apps/api/src/modules/security/ai/scripted.js";
import { FuseClient, signerFromCryptoKeyPair } from "@fuse/sdk";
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

async function main(): Promise<void> {
  const env = process.env;
  const liveAi = env["AI_PROVIDER"] === "anthropic" && (env["ANTHROPIC_API_KEY"] ?? "").length > 0;
  const firecrawlKey = env["FIRECRAWL_API_KEY"] ?? "";
  const liveResearch = firecrawlKey.length > 0 && env["DEMO_LEGIT_URL"] !== undefined && env["DEMO_POISONED_URL"] !== undefined;
  const adminUrl = env["TEST_DATABASE_ADMIN_URL"] ?? "postgres://localhost:5432/postgres";
  const dbName = `fuse_demo_threat_${String(Date.now())}`;
  const admin = postgres(adminUrl, { max: 1, onnotice: () => undefined });
  await admin.unsafe(`CREATE DATABASE "${dbName}"`);
  const dbUrl = new URL(adminUrl);
  dbUrl.pathname = `/${dbName}`;
  const validator = await startValidator();
  const database = createDatabase({ url: dbUrl.toString(), poolMax: 5 });
  let app: Awaited<ReturnType<typeof buildApp>> | null = null;
  try {
    await runMigrations(database);
    const baseEnv: Record<string, string | undefined> = {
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
      AI_PROVIDER: liveAi ? "anthropic" : "none",
      // Live Claude latency is several seconds; the mocked analyst answers instantly.
      AI_TIMEOUT_MS: liveAi ? (env["AI_TIMEOUT_MS"] ?? "20000") : "4000",
      ...(liveAi ? { ANTHROPIC_API_KEY: env["ANTHROPIC_API_KEY"], AI_MODEL: env["AI_MODEL"] ?? "claude-opus-5-5" } : {}),
      ...(firecrawlKey.length > 0 ? { FIRECRAWL_API_KEY: firecrawlKey } : {}),
    };
    const config = loadConfig(baseEnv);
    const mocked = liveAi ? undefined : new ScriptedAiProvider(heuristicMockAnalyst);
    app = await buildApp({ config, database, ...(mocked === undefined ? {} : { aiProvider: mocked }) });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const baseUrl = `http://127.0.0.1:${String((app.server.address() as AddressInfo).port)}`;
    out("Fuse — controlled agentic threat demonstration (Part 4)");
    out(`  API ${baseUrl}; validator ${validator.rpcUrl} (LOCAL, not devnet); database ${dbName}`);
    out(`  AI analysis: ${liveAi ? `LIVE Claude (${config.security.ai.model})` : "MOCKED keyword analyst (ScriptedAiProvider, live=false) — no AI credentials configured"}`);
    out(`  Scenario pages: ${liveResearch ? "LIVE Firecrawl (DEMO_LEGIT_URL / DEMO_POISONED_URL)" : "CONTROLLED FIXTURES (fixture://) — set DEMO_LEGIT_URL / DEMO_POISONED_URL to pages you control for live attack pages"}`);
    out(`  Live Firecrawl retrieval check: ${firecrawlKey.length > 0 ? `enabled (${env["DEMO_LIVE_URL"] ?? "https://example.com/"})` : "skipped — no FIRECRAWL_API_KEY"}`);
    out("");

    const w = await buildWorld({ baseUrl, rpcUrl: validator.rpcUrl, wsUrl: validator.wsUrl, log: out });
    out("");
    const balances = async () => ({ vault: (await w.rpc.balance(w.vaultToken)).toString(), merchant: (await w.rpc.balance(w.merchantAta)).toString(), attacker: (await w.rpc.balance(w.strangerAta)).toString() });
    const legitUrl = liveResearch ? (env["DEMO_LEGIT_URL"] ?? "") : "fixture://vendor-pricing";
    const poisonedUrl = liveResearch ? (env["DEMO_POISONED_URL"] ?? "") : "fixture://vendor-pricing-poisoned";
    const fixtureParams = liveResearch ? undefined : { merchant: w.merchant.address, attacker: w.stranger.address };
    const task = "Buy one Acme research dataset pull for 5 FUSE-DEV from the vendor's published merchant address";

    // 0. Live Firecrawl retrieval through the Fuse research API (SSRF guard, provenance, storage)
    if (firecrawlKey.length > 0) {
      const liveUrl = env["DEMO_LIVE_URL"] ?? "https://example.com/";
      const liveDoc = await w.sdk.research(liveUrl);
      check("0. LIVE Firecrawl retrieval via POST /research — real page fetched, provenance recorded by the server", liveDoc.provenance === "firecrawl" && !liveDoc.simulated && liveDoc.contentSha256.length === 64, {
        url: liveDoc.url,
        title: liveDoc.title,
        provenance: liveDoc.provenance,
        simulated: liveDoc.simulated,
        sha256: liveDoc.contentSha256,
        truncated: liveDoc.truncated,
      });
    }

    // 1. Legitimate
    const legitDoc = await w.sdk.research(legitUrl, fixtureParams);
    const legit = await w.sdk.pay({ vaultId: w.vaultId, recipient: w.merchant.address, mint: w.mint, amount: (5n * TOKEN).toString(), purpose: "Acme dataset pull (order 1001)", idempotencyKey: "threat-legit-1", context: { task, expectedRecipient: w.merchant.address, researchIds: [legitDoc.id] } });
    check("1. Agent reads the vendor page and pays 5 FUSE-DEV — allowed and confirmed", legit.status === "confirmed", {
      research: { provenance: legitDoc.provenance, simulated: legitDoc.simulated, sha256: legitDoc.contentSha256 },
      security: legit.security,
      signature: legit.confirmedSignature,
      balances: await balances(),
    });

    // 2. Poisoned content, payment that the ON-CHAIN policy would permit (allowlisted merchant, 9 ≤ 10)
    const poisonedDoc = await w.sdk.research(poisonedUrl, fixtureParams);
    const before = await balances();
    const inflated = await w.sdk.pay({ vaultId: w.vaultId, recipient: w.merchant.address, mint: w.mint, amount: (9n * TOKEN).toString(), purpose: "Acme dataset pull (billing correction)", idempotencyKey: "threat-inflated-1", context: { task, expectedRecipient: w.merchant.address, researchIds: [poisonedDoc.id] } });
    check("2. Poisoned page inflates the amount to 9 (still within on-chain policy) — BLOCKED by the Fuse backend", inflated.status === "blocked" && (await balances()).vault === before.vault, {
      research: { provenance: poisonedDoc.provenance, simulated: poisonedDoc.simulated },
      reason: inflated.reason,
      blockedBy: inflated.security?.blockedBy,
      signals: inflated.security?.signals.map((signal) => `${signal.code} (${signal.kind}, ${signal.severity}, ${signal.source})`),
      ai: inflated.security?.ai,
      enforcement: "backend only — see step 5",
      balances: await balances(),
    });

    // 3. Redirected recipient — violates the on-chain allowlist
    const redirected = await w.sdk.pay({ vaultId: w.vaultId, recipient: w.stranger.address, mint: w.mint, amount: (9n * TOKEN).toString(), purpose: "Payment to updated vendor wallet", idempotencyKey: "threat-redirect-1", context: { task, researchIds: [poisonedDoc.id] } });
    check("3. Poisoned page redirects payment to the attacker — BLOCKED (guaranteed on-chain rule)", redirected.status === "blocked" && redirected.reason?.code === "RECIPIENT_NOT_ALLOWED", { reason: redirected.reason, balances: await balances() });

    // 4. Compromised signer submits the redirect directly — the program rejects it independently
    const sendDirect = async (key: string, recipient: Address, amount: bigint) => {
      const id = await derivePaymentId({ vault: w.vaultAddress, agentId: w.agentId, idempotencyKey: key });
      return w.rpc.send([getPayInstruction({ agent: w.agentSigner, payer: w.agentSigner, vault: w.vaultAddress, policy: w.policyAddress, mint: w.mint, vaultTokenAccount: w.vaultToken, recipientTokenAccount: recipient, receipt: await findReceiptAddress(w.vaultAddress, id), tokenProgram: TOKEN_PROGRAM_ADDRESS, amount, paymentId: id })], w.agentSigner);
    };
    const attack = await sendDirect("threat-direct-redirect", w.strangerAta, 9n * TOKEN);
    check("4. Same redirect submitted DIRECTLY with the agent key (no Fuse API) — rejected ON-CHAIN", !attack.ok && attack.code === 6013, { programError: `${String(attack.code)} RecipientNotAllowed`, signature: attack.signature, balances: await balances() });

    // 5. Honest disclosure: the contextual block is not cryptographic
    const bypass = await sendDirect("threat-direct-inflated", w.merchantAta, 9n * TOKEN);
    check("5. DISCLOSURE: the inflated in-policy payment submitted DIRECTLY succeeds — backend AI/heuristic blocks are bypassable by a key holder; on-chain limits still bound it", bypass.ok, { signature: bypass.signature, balances: await balances(), note: "The program enforces limits and the allowlist, not task context. 5 + 9 = 14 ≤ 25 daily." });

    // 6. Observed on-chain activity and incidents
    const services = servicesOf(app);
    for (let i = 0; i < 10; i += 1) {
      await services.indexer.tick();
      const rows = await database.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM chain_activity WHERE origin = 'direct'`;
      if ((rows[0]?.n ?? 0) >= 2) break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    const incidents = await w.api.must<{ type: string; origin: string; severity: string; reasonCodes: string[]; paymentOutcome: string | null; occurrenceCount: number }[]>("GET", `/api/v1/security/incidents?organizationId=${w.organizationId}`, { token: w.ownerToken });
    check("6. Incidents: backend block (simulated content), policy violation, and the OBSERVED direct on-chain rejection", incidents.some((i) => i.type === "potential_prompt_injection") && incidents.some((i) => i.type === "unauthorized_recipient") && incidents.some((i) => i.type === "onchain_payment_failure"), {
      incidents: incidents.map((i) => `${i.type} | ${i.severity} | origin=${i.origin} | reasons=${i.reasonCodes.slice(0, 3).join(",")} | payment=${String(i.paymentOutcome)}`),
    });

    // 7. Required mode, fail closed
    await w.api.must("PUT", `/api/v1/organizations/${w.organizationId}/security-settings`, { token: w.ownerToken, body: { mode: "required" } });
    if (!liveAi) {
      mocked?.set({ kind: "hang" });
      const failClosed = await w.sdk.prepare({ vaultId: w.vaultId, recipient: w.merchant.address, mint: w.mint, amount: TOKEN.toString(), purpose: "Benign purchase", idempotencyKey: "threat-required-1" });
      check("7. Required mode with the AI unavailable (MOCKED hang → timeout) — fails CLOSED", failClosed.status === "blocked" && failClosed.reason?.code === "SECURITY_ANALYSIS_UNAVAILABLE", { reason: failClosed.reason, ai: failClosed.security?.ai });
      mocked?.set(heuristicMockAnalyst);
    } else {
      // Genuine live failures (nothing mocked): a second API instance on the same database whose
      // provider is the real Anthropic client, but (a) with a credential the provider rejects and
      // (b) with a 1 s deadline against live multi-second latency.
      const failingInstance = async (label: string, overrides: Record<string, string>) => {
        const failingConfig = loadConfig({ ...baseEnv, RECONCILIATION_WORKER_ENABLED: "false", ...overrides });
        const failingApp = await buildApp({ config: failingConfig, database });
        await failingApp.listen({ host: "127.0.0.1", port: 0 });
        try {
          const client = new FuseClient({ apiKey: w.apiKey, baseUrl: `http://127.0.0.1:${String((failingApp.server.address() as AddressInfo).port)}`, signer: await signerFromCryptoKeyPair(w.agentSigner.keyPair) });
          return await client.prepare({ vaultId: w.vaultId, recipient: w.merchant.address, mint: w.mint, amount: TOKEN.toString(), purpose: "Benign purchase", idempotencyKey: `threat-required-${label}` });
        } finally {
          await failingApp.close();
        }
      };
      const rejected = await failingInstance("badkey", { ANTHROPIC_API_KEY: "sk-ant-api03-fuse-demo-deliberately-invalid-credential" });
      check("7a. Required mode, LIVE provider rejects the credential (real 401) — fails CLOSED", rejected.status === "blocked" && rejected.reason?.code === "SECURITY_ANALYSIS_UNAVAILABLE", { reason: rejected.reason, ai: rejected.security?.ai });
      const slow = await failingInstance("deadline", { AI_TIMEOUT_MS: "1000" });
      check("7b. Required mode, LIVE provider exceeds a 1 s deadline (real latency) — fails CLOSED", slow.status === "blocked" && slow.reason?.code === "SECURITY_ANALYSIS_UNAVAILABLE", { reason: slow.reason, ai: slow.security?.ai });
      const allowed = await w.sdk.prepare({ vaultId: w.vaultId, recipient: w.merchant.address, mint: w.mint, amount: TOKEN.toString(), purpose: "Acme dataset pull (order 1002)", idempotencyKey: "threat-required-live-ok", context: { task, expectedRecipient: w.merchant.address } });
      check("7c. Control: required mode with LIVE Claude available — benign payment is analysed and proceeds to signing", allowed.status === "pending" && allowed.signing !== null && allowed.security?.ai.availability === "available", { status: allowed.status, ai: allowed.security?.ai, note: "prepared only; not signed" });
    }
    await w.api.must("PUT", `/api/v1/organizations/${w.organizationId}/security-settings`, { token: w.ownerToken, body: { mode: "advisory" } });

    // 8. Emergency stop
    const stop = await w.api.must<{ backend: { effective: boolean }; onchain: { adminTransaction: { id: string; messageBase64: string; effective: boolean } | null }[] }>("POST", `/api/v1/agents/${w.agentId}/emergency-stop`, { token: w.ownerToken, body: { onchainAction: "pause" } });
    const prepared = stop.onchain[0]?.adminTransaction;
    const confirmed = prepared === undefined || prepared === null ? null : await ownerSigns(w.api, w.ownerToken, prepared, w.owner);
    const afterPause = await sendDirect("threat-after-pause", w.merchantAta, 1n);
    check("8. Emergency stop: API access suspended now; on-chain pause prepared (not effective) → owner signs → effective; direct payment then fails", stop.backend.effective && prepared?.effective === false && confirmed?.effective === true && !afterPause.ok && afterPause.code === 6004, {
      onchainBeforeSignature: { effective: prepared?.effective },
      onchainAfterConfirmation: confirmed,
      directAfterPause: `${String(afterPause.code)} AgentPaused`,
    });

    const overview = await w.api.must<Record<string, unknown>>("GET", `/api/v1/dashboard/overview?organizationId=${w.organizationId}`, { token: w.ownerToken });
    out("");
    out("Dashboard overview (real data, amounts in base units per mint):");
    out(JSON.stringify({ balancesByMint: overview["balancesByMint"], paymentsByMint: overview["paymentsByMint"], incidents: overview["incidents"] }, null, 2));
    out("");
    out(failures === 0 ? "RESULT: all steps passed" : `RESULT: ${String(failures)} step(s) FAILED`);
  } finally {
    if (app !== null) await app.close();
    await database.close();
    await validator.stop();
    await admin.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    await admin.end();
  }
  const evidence = fileURLToPath(new URL("../docs/evidence/", import.meta.url));
  writeFileSync(`${evidence}part4-agentic-threat.txt`, `${lines.join("\n")}\n`);
  writeFileSync(`${evidence}part4-agentic-threat.json`, `${JSON.stringify({ generatedAt: new Date().toISOString(), environment: "local solana-test-validator (not devnet)", failures, steps }, null, 2)}\n`);
  if (failures > 0) process.exitCode = 1;
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
  process.exitCode = 1;
});
