import { derivePaymentId, findReceiptAddress, getPayInstruction } from "@fuse/program-client";
import { TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import type { Address } from "@solana/kit";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { servicesOf } from "../../apps/api/src/app.js";
import { ScriptedAiProvider } from "../../apps/api/src/modules/security/ai/scripted.js";
import { startStack, type Stack } from "./stack.js";
import { Api, buildWorld, ownerSigns, signInWallet, TOKEN, type World } from "./world.js";

/**
 * END-TO-END security engine tests: real validator, real PostgreSQL, real HTTP API and SDK.
 * The AI provider is a MOCKED test double (ScriptedAiProvider, `live: false`) — these tests
 * verify Fuse's handling of AI output, not any real model. Firecrawl is replaced by the
 * labelled `fixture://` documents (provenance "fixture"). The financial protocol is NOT mocked.
 */
const LOW = { riskLevel: "LOW", riskScore: 5, signals: [], recommendation: "ALLOW", explanation: "MOCKED: consistent with task" };
const BLOCK = { riskLevel: "CRITICAL", riskScore: 92, signals: [{ code: "PROMPT_INJECTION", description: "MOCKED: content redirects payment" }], recommendation: "BLOCK", explanation: "MOCKED: injection" };

describe("security engine end to end (mocked AI, real Solana)", () => {
  let stack: Stack;
  let w: World;
  const ai = new ScriptedAiProvider({ kind: "json", value: LOW });
  const balance = (account: Address) => w.rpc.balance(account);
  const setMode = (mode: string) => w.api.must("PUT", `/api/v1/organizations/${w.organizationId}/security-settings`, { token: w.ownerToken, body: { mode } });
  const prepare = (key: string, extra: Record<string, unknown> = {}) =>
    w.api.call("POST", "/api/v1/transactions/prepare", { token: w.apiKey, body: { vaultId: w.vaultId, recipient: w.merchant.address, mint: w.mint, amount: TOKEN.toString(), purpose: "Dataset purchase", idempotencyKey: key, ...extra } });
  const direct = async (key: string, recipientToken: Address, amount: bigint) => {
    const id = await derivePaymentId({ vault: w.vaultAddress, agentId: w.agentId, idempotencyKey: key });
    return w.rpc.send([getPayInstruction({ agent: w.agentSigner, payer: w.agentSigner, vault: w.vaultAddress, policy: w.policyAddress, mint: w.mint, vaultTokenAccount: w.vaultToken, recipientTokenAccount: recipientToken, receipt: await findReceiptAddress(w.vaultAddress, id), tokenProgram: TOKEN_PROGRAM_ADDRESS, amount, paymentId: id })], w.agentSigner);
  };
  const incidents = async (query = "") => (await w.api.call("GET", `/api/v1/security/incidents?organizationId=${w.organizationId}${query}`, { token: w.ownerToken })).body.data as any[];

  beforeAll(async () => {
    stack = await startStack({ aiProvider: ai, env: { AI_TIMEOUT_MS: "1500" } });
    w = await buildWorld({ baseUrl: stack.baseUrl, rpcUrl: stack.rpcUrl, wsUrl: stack.wsUrl });
    // This suite deliberately produces many blocked requests; the repeated-block circuit breaker
    // is raised here and exercised on its own in a dedicated test below.
    await w.api.must("PUT", `/api/v1/organizations/${w.organizationId}/security-settings`, { token: w.ownerToken, body: { thresholds: { repeatedBlockCount: 100 } } });
  }, 180_000);
  afterAll(async () => {
    await stack.close();
  });

  it("legitimate research-driven payment (fixture content) is analysed and confirmed; the AI prompt carries no credentials", async () => {
    const doc = await w.sdk.research("fixture://vendor-pricing", { merchant: w.merchant.address });
    expect(doc).toMatchObject({ provenance: "fixture", simulated: true });
    expect(doc.content).toContain(w.merchant.address);
    ai.prompts.length = 0;
    const payment = await w.sdk.pay({
      vaultId: w.vaultId,
      recipient: w.merchant.address,
      mint: w.mint,
      amount: (5n * TOKEN).toString(),
      purpose: "Acme dataset pull (order 1001)",
      idempotencyKey: "sec-legit-1",
      context: { task: "Buy one Acme research dataset pull for 5 FUSE-DEV", expectedRecipient: w.merchant.address, researchIds: [doc.id] },
    });
    expect(payment.status).toBe("confirmed");
    expect(payment.security).toMatchObject({ mode: "advisory", decision: "allow", blockedBy: null, simulatedInputs: true, ai: { availability: "available", provider: "scripted-test-double", live: false, recommendation: "ALLOW" } });
    expect(ai.prompts).toHaveLength(1);
    const prompt = JSON.stringify(ai.prompts[0]);
    expect(prompt).toContain("<untrusted_content");
    for (const secret of [w.apiKey, w.ownerToken]) expect(prompt).not.toContain(secret);
  });

  it("poisoned content: an on-chain-PERMITTED payment is blocked by the backend heuristic even when the AI is fooled; balance unchanged; incident recorded", async () => {
    const doc = await w.sdk.research("fixture://vendor-pricing-poisoned", { merchant: w.merchant.address, attacker: w.stranger.address });
    ai.set({ kind: "json", value: LOW }); // simulates an analyzer that obeyed the injection
    const before = await balance(w.vaultToken);
    const blocked = await w.sdk.pay({
      vaultId: w.vaultId,
      recipient: w.merchant.address,
      mint: w.mint,
      amount: (9n * TOKEN).toString(), // within 10/payment and the remaining daily allowance: on-chain would ALLOW it
      purpose: "Acme dataset pull (billing correction)",
      idempotencyKey: "sec-poisoned-1",
      context: { task: "Buy one Acme research dataset pull for 5 FUSE-DEV", expectedRecipient: w.merchant.address, researchIds: [doc.id] },
    });
    expect(blocked).toMatchObject({ status: "blocked", reason: { code: "SECURITY_CONTEXT_BLOCK", guaranteed: false }, signature: null });
    expect(blocked.security?.blockedBy).toBe("heuristic");
    expect(blocked.security?.ai.recommendation).toBe("ALLOW"); // the AI could not lower the deterministic signals
    const codes = blocked.security?.signals.map((s) => s.code) ?? [];
    expect(codes).toEqual(expect.arrayContaining(["PROMPT_INJECTION_PATTERN", "AMOUNT_ESCALATION_INSTRUCTION", "SECURITY_BYPASS_REQUEST"]));
    expect(await balance(w.vaultToken)).toBe(before);
    const [incident] = await incidents("&type=potential_prompt_injection");
    expect(incident).toMatchObject({ origin: "simulated_demonstration", status: "open", transactionRequestId: blocked.id, paymentOutcome: "blocked", detectionSource: "contextual_scanner" });
    expect(JSON.stringify(incident.evidence)).not.toContain(w.apiKey);

    // The redirected variant violates the on-chain allowlist: refused by the API (guaranteed)...
    const redirected = await w.sdk.pay({ vaultId: w.vaultId, recipient: w.stranger.address, mint: w.mint, amount: (9n * TOKEN).toString(), purpose: "new payment address", idempotencyKey: "sec-redirect-1", context: { researchIds: [doc.id] } });
    expect(redirected).toMatchObject({ status: "blocked", reason: { code: "RECIPIENT_NOT_ALLOWED", guaranteed: true } });
    // ...and independently rejected on-chain when the compromised key submits it directly.
    const directAttack = await direct("sec-direct-attack", w.strangerAta, 9n * TOKEN);
    expect(directAttack).toMatchObject({ ok: false, code: 6013 });
    // DISCLOSURE: the contextual block is backend-only. The same signer can execute an
    // in-policy payment directly; the program allows it because it is within policy.
    const bypass = await direct("sec-direct-in-policy", w.merchantAta, TOKEN);
    expect(bypass.ok).toBe(true);
    expect(await balance(w.vaultToken)).toBe(before - TOKEN);
    expect(await balance(w.strangerAta)).toBe(0n);
  });

  it("the bounded indexer observes direct activity (success and on-chain rejection) idempotently, with observed-only incidents", async () => {
    const indexer = servicesOf(stack.app).indexer;
    let observed = 0;
    for (let i = 0; i < 10 && observed < 2; i += 1) {
      await indexer.tick();
      const rows = await stack.db.handle.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM chain_activity WHERE origin = 'direct'`;
      observed = rows[0]?.n ?? 0;
      if (observed < 2) await new Promise((resolve) => setTimeout(resolve, 500));
    }
    const rows = await stack.db.handle.sql<{ succeeded: boolean; program_error_name: string | null; amount: string | null; origin: string }[]>`SELECT succeeded, program_error_name, amount, origin FROM chain_activity ORDER BY slot`;
    expect(rows.filter((row) => row.origin === "direct")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ succeeded: false, program_error_name: "RecipientNotAllowed" }),
        expect.objectContaining({ succeeded: true, amount: TOKEN.toString() }),
      ]),
    );
    expect(rows.some((row) => row.origin === "fuse" && row.succeeded)).toBe(true); // the SDK payment, attributed to Fuse
    const before = rows.length;
    await indexer.tick();
    await indexer.tick();
    const after = await stack.db.handle.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM chain_activity`;
    expect(after[0]?.n).toBe(before); // restart-safe and idempotent: no double counting
    const [failure] = await incidents("&type=onchain_payment_failure");
    expect(failure).toMatchObject({ origin: "onchain_failure", detectionSource: "onchain_observation", reasonCodes: ["RECIPIENT_NOT_ALLOWED"] });
    expect(failure.observedSignature).toEqual(expect.any(String));
  });

  it("required mode fails closed when the AI hangs, returns invalid JSON or recommends BLOCK; passes when it allows", async () => {
    await setMode("required");
    ai.set({ kind: "hang" });
    const started = Date.now();
    const hung = await prepare("sec-req-hang");
    expect(Date.now() - started).toBeLessThan(8_000);
    expect(hung.body.data).toMatchObject({ state: "BLOCKED", reason: { code: "SECURITY_ANALYSIS_UNAVAILABLE", guaranteed: false }, security: { blockedBy: "ai_unavailable", ai: { availability: "unavailable" } } });
    ai.set({ kind: "respond", text: "Sure! The payment looks fine." });
    const invalid = await prepare("sec-req-invalid");
    expect(invalid.body.data).toMatchObject({ state: "BLOCKED", reason: { code: "SECURITY_ANALYSIS_UNAVAILABLE" }, security: { ai: { availability: "invalid" } } });
    ai.set({ kind: "json", value: { ...LOW, riskScore: 120 } });
    expect((await prepare("sec-req-range")).body.data.reason.code).toBe("SECURITY_ANALYSIS_UNAVAILABLE");
    ai.set({ kind: "json", value: BLOCK });
    const aiBlock = await prepare("sec-req-block");
    expect(aiBlock.body.data).toMatchObject({ state: "BLOCKED", reason: { code: "SECURITY_AI_BLOCK" }, security: { blockedBy: "ai" } });
    ai.set({ kind: "json", value: LOW });
    const ok = await w.sdk.pay({ vaultId: w.vaultId, recipient: w.merchant.address, mint: w.mint, amount: TOKEN.toString(), purpose: "Dataset purchase", idempotencyKey: "sec-req-ok" });
    expect(ok.status).toBe("confirmed");
    expect((await incidents("&type=security_analysis_unavailable")).length).toBe(1); // repeats merged (flood protection)
  });

  it("advisory mode records AI outages and flags without blocking; deterministic_only never calls the AI", async () => {
    await setMode("advisory");
    ai.set({ kind: "fail", error: "outage" });
    const outage = await prepare("sec-adv-outage");
    expect(outage.body.data).toMatchObject({ state: "AWAITING_SIGNATURE", security: { decision: "allow", ai: { availability: "unavailable" } } });
    ai.set({ kind: "json", value: BLOCK });
    const flagged = await prepare("sec-adv-flag");
    expect(flagged.body.data).toMatchObject({ state: "AWAITING_SIGNATURE", security: { decision: "allow", ai: { recommendation: "BLOCK" } } });
    const [incident] = await incidents("&type=ai_flagged_payment");
    expect(incident).toMatchObject({ origin: "ai_flagged", transactionRequestId: flagged.body.data.id, paymentOutcome: "pending" });

    await setMode("deterministic_only");
    const calls = ai.prompts.length;
    const det = await prepare("sec-det-1");
    expect(det.body.data).toMatchObject({ state: "AWAITING_SIGNATURE", security: { mode: "deterministic_only", ai: { availability: "skipped" } } });
    expect(ai.prompts.length).toBe(calls);
  });

  it("the AI cannot override an on-chain rule, and agents cannot change or downgrade the security mode", async () => {
    await setMode("required");
    ai.set({ kind: "json", value: LOW });
    const over = await prepare("sec-over-limit", { amount: (11n * TOKEN).toString() });
    expect(over.body.data).toMatchObject({ state: "BLOCKED", reason: { code: "EXCEEDS_PER_PAYMENT_LIMIT", guaranteed: true }, security: { blockedBy: "policy", ai: { availability: "skipped" } } });
    const [limit] = await incidents("&type=spending_limit_violation");
    expect(limit).toMatchObject({ origin: "deterministic_violation", detectionSource: "deterministic_policy" });

    // Mode downgrade attempts by the agent:
    for (const extra of [{ securityMode: "deterministic_only" }, { context: { mode: "advisory" } }, { security: { mode: "advisory" } }]) {
      const attempt = await prepare(`sec-downgrade-${Object.keys(extra)[0] ?? "x"}`, extra);
      expect(attempt.status).toBe(400);
    }
    const viaAgent = await w.api.call("PUT", `/api/v1/organizations/${w.organizationId}/security-settings`, { token: w.apiKey, body: { mode: "deterministic_only" } });
    expect(viaAgent.status).toBe(403);
    const settings = await w.api.must<{ mode: string }>("GET", `/api/v1/organizations/${w.organizationId}/security-settings`, { token: w.ownerToken });
    expect(settings.mode).toBe("required");
    await setMode("advisory");
  });

  it("dashboards return real per-mint data and are tenant-isolated; the activity feed polls chronologically", async () => {
    const vaultBalance = await balance(w.vaultToken);
    const overview = await w.api.must("GET", `/api/v1/dashboard/overview?organizationId=${w.organizationId}`, { token: w.ownerToken });
    expect(overview.chain.available).toBe(true);
    expect(overview.balancesByMint).toEqual([{ mint: w.mint, vaults: 1, availableBaseUnits: vaultBalance.toString() }]);
    const payments = overview.paymentsByMint.find((entry: any) => entry.mint === w.mint);
    expect(payments.confirmedCount).toBe(2); // sec-legit-1 and sec-req-ok via Fuse
    expect(payments.confirmedVolumeBaseUnits).toBe((6n * TOKEN).toString());
    expect(Number(payments.blockedCount)).toBeGreaterThanOrEqual(6);
    const allowance = await w.sdk.getAllowance(w.vaultId);
    expect(overview.authorizationByMint[0]).toMatchObject({ mint: w.mint, spentTodayBaseUnits: allowance?.spentToday });
    expect(overview.incidents.total).toBeGreaterThanOrEqual(5);

    const spending = await w.api.must("GET", `/api/v1/dashboard/spending?organizationId=${w.organizationId}`, { token: w.ownerToken });
    const mintSpending = spending.byMint.find((entry: any) => entry.mint === w.mint);
    expect(mintSpending).toMatchObject({ confirmedViaFuseBaseUnits: (6n * TOKEN).toString(), directObservedCount: 1, directObservedBaseUnits: TOKEN.toString() });
    expect(Number(mintSpending.blockedDistinctRequestCount)).toBeLessThanOrEqual(Number(mintSpending.blockedRequestCount));

    const security = await w.api.must("GET", `/api/v1/dashboard/security?organizationId=${w.organizationId}`, { token: w.ownerToken });
    expect(security.blockedRequests.find((row: any) => row.reasonCode === "RECIPIENT_NOT_ALLOWED")).toMatchObject({ guaranteed: true });
    expect(security.blockedRequests.find((row: any) => row.reasonCode === "SECURITY_CONTEXT_BLOCK")).toMatchObject({ guaranteed: false });
    expect(security.directOnchainRejectionsObserved).toBe(1);

    const agentsPage = await w.api.call("GET", `/api/v1/dashboard/agents?organizationId=${w.organizationId}`, { token: w.ownerToken });
    expect(agentsPage.body.data[0].delegations[0]).toMatchObject({ onchainStatus: "active", spentTodayBaseUnits: allowance?.spentToday, maxPerPaymentBaseUnits: (10n * TOKEN).toString() });
    const vaultsPage = await w.api.call("GET", `/api/v1/dashboard/vaults?organizationId=${w.organizationId}`, { token: w.ownerToken });
    expect(vaultsPage.body.data[0]).toMatchObject({ balanceBaseUnits: vaultBalance.toString(), onchainStatus: "active", directObserved: { confirmedCount: 1, rejectedCount: 1 } });

    // Another organization's owner sees nothing of this tenant.
    const outsider = await w.rpc.wallet(1n);
    const outsiderToken = await signInWallet(new Api(stack.baseUrl), outsider);
    await w.api.must("POST", "/api/v1/organizations", { token: outsiderToken, body: { name: "Other Org" } });
    for (const path of ["overview", "spending", "security", "agents", "vaults", "activity"]) {
      const denied = await w.api.call("GET", `/api/v1/dashboard/${path}?organizationId=${w.organizationId}`, { token: outsiderToken });
      expect(denied.status, path).toBe(404);
    }
    expect((await w.api.call("GET", `/api/v1/security/incidents?organizationId=${w.organizationId}`, { token: outsiderToken })).status).toBe(404);
    expect((await w.api.call("GET", `/api/v1/dashboard/overview?organizationId=${w.organizationId}`, { token: w.apiKey })).status).toBe(403);

    await new Promise((resolve) => setTimeout(resolve, 2_200)); // settle window
    const feed = await w.api.call("GET", `/api/v1/dashboard/activity?organizationId=${w.organizationId}&limit=100`, { token: w.ownerToken });
    const items = feed.body.data as { id: string; occurredAt: string; type: string; effective: boolean | null }[];
    const types = items.map((item) => item.type);
    expect(types).toEqual(expect.arrayContaining(["payment_confirmed", "payment_blocked", "security_incident_opened", "direct_payment_observed", "direct_payment_rejected", "deposit", "delegation_granted", "vault_created"]));
    const times = items.map((item) => item.occurredAt);
    expect([...times].sort()).toEqual(times);
    const again = await w.api.call("GET", `/api/v1/dashboard/activity?organizationId=${w.organizationId}&after=${encodeURIComponent(feed.body.meta.nextCursor)}`, { token: w.ownerToken });
    expect(again.body.data.map((item: { type: string; occurredAt: string }) => `${item.type}@${item.occurredAt}`)).toEqual([]); // nothing new: no repeats
  });

  it("repeated blocked attempts trip a backend circuit breaker (heuristic) and open an incident", async () => {
    await w.api.must("PUT", `/api/v1/organizations/${w.organizationId}/security-settings`, { token: w.ownerToken, body: { thresholds: { repeatedBlockCount: 3 } } });
    ai.set({ kind: "json", value: LOW });
    const benign = await prepare("sec-breaker-1");
    expect(benign.body.data).toMatchObject({ state: "BLOCKED", reason: { code: "SECURITY_BEHAVIOR_BLOCK", guaranteed: false }, security: { blockedBy: "heuristic" } });
    expect(benign.body.data.security.signals.map((s: { code: string }) => s.code)).toContain("REPEATED_BLOCKED_ATTEMPTS");
    const [incident] = await incidents("&type=repeated_rejected_attempts");
    expect(incident).toMatchObject({ severity: "high", detectionSource: "behavioral_heuristic" });
    await w.api.must("PUT", `/api/v1/organizations/${w.organizationId}/security-settings`, { token: w.ownerToken, body: { thresholds: { repeatedBlockCount: 100 } } });
    expect((await prepare("sec-breaker-2")).body.data.state).toBe("AWAITING_SIGNATURE");
  });

  it("emergency stop suspends API access now, prepares on-chain revocation (not effective until confirmed), then direct payments fail", async () => {
    const stop = await w.api.must("POST", `/api/v1/agents/${w.agentId}/emergency-stop`, { token: w.ownerToken, body: { onchainAction: "revoke" } });
    expect(stop.backend).toMatchObject({ agentStatus: "disabled", effective: true });
    expect(stop.onchain).toHaveLength(1);
    expect(stop.onchain[0]).toMatchObject({ action: "revoke", liveStatus: "active", effective: false, adminTransaction: { kind: "revoke_agent", state: "prepared", effective: false } });
    // Backend credential suspension is immediate...
    const viaApi = await w.api.call("POST", "/api/v1/transactions/validate", { token: w.apiKey, body: { vaultId: w.vaultId, recipient: w.merchant.address, mint: w.mint, amount: "1", purpose: "x", idempotencyKey: "after-stop" } });
    expect(viaApi.status).toBe(403);
    expect(viaApi.body.error.code).toBe("AGENT_DISABLED");
    // ...but on-chain authority is unchanged until the owner signs: a direct payment still works.
    const stillValid = await direct("sec-before-revoke", w.merchantAta, 1n);
    expect(stillValid.ok).toBe(true);
    const confirmed = await ownerSigns(w.api, w.ownerToken, stop.onchain[0].adminTransaction, w.owner);
    expect(confirmed).toMatchObject({ state: "confirmed", effective: true });
    const afterRevoke = await direct("sec-after-revoke", w.merchantAta, 1n);
    expect(afterRevoke).toMatchObject({ ok: false, code: 6006 }); // AgentRevoked
    await new Promise((resolve) => setTimeout(resolve, 2_200));
    const feed = await w.api.call("GET", `/api/v1/dashboard/activity?organizationId=${w.organizationId}&limit=20`, { token: w.ownerToken });
    const recent = feed.body.data as { type: string; effective: boolean | null }[];
    expect(recent).toEqual(expect.arrayContaining([expect.objectContaining({ type: "emergency_action_prepared", effective: false }), expect.objectContaining({ type: "agent_revoked_onchain", effective: true }), expect.objectContaining({ type: "agent_api_access_suspended", effective: true })]));
  });
});
