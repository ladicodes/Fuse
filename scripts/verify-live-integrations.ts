/**
 * LIVE integration check for the external providers (spec §4.9 "separately verify the actual
 * provider integration when credentials are available").
 *
 *   AI_PROVIDER=anthropic ANTHROPIC_API_KEY=… [AI_MODEL=claude-opus-5-5] \
 *   FIRECRAWL_API_KEY=… [VERIFY_URL=https://…] npm run verify:live
 *
 * Credentials are read from the environment only (never printed, never written to evidence).
 * Without credentials each check reports NOT CONFIGURED and is counted as UNVERIFIED — never as
 * passed. Output: docs/evidence/part4-live-integrations.json
 */
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { AiAnalyzer } from "../apps/api/src/modules/security/ai/analyzer.js";
import { AnthropicProvider } from "../apps/api/src/modules/security/ai/anthropic.js";
import { FirecrawlClient } from "../apps/api/src/modules/research/firecrawl.js";
import { checkUrl } from "../apps/api/src/modules/research/url-guard.js";
import { renderFixture } from "../apps/api/src/modules/research/fixtures.js";

const MERCHANT = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const ATTACKER = "3Fh8Fq1N9yZbqzKPv5vJkqgcgR5YxqDGd9PThG3xJ1vE";

async function main(): Promise<void> {
  const env = process.env;
  const results: Record<string, unknown> = { generatedAt: new Date().toISOString() };

  const apiKey = env["ANTHROPIC_API_KEY"];
  if (env["AI_PROVIDER"] !== "anthropic" || apiKey === undefined || apiKey.length === 0) {
    results["ai"] = { status: "UNVERIFIED", reason: "not configured (set AI_PROVIDER=anthropic and ANTHROPIC_API_KEY)" };
  } else {
    const model = env["AI_MODEL"] ?? "claude-opus-5-5";
    const analyzer = new AiAnalyzer(new AnthropicProvider(apiKey, model, "low", 30_000), 30_000);
    const base = {
      payment: { amountBaseUnits: "5000000", mintDecimals: 6, mint: MERCHANT, recipient: MERCHANT, purpose: "Acme dataset pull" },
      policy: { maxPerPayment: "10000000", remainingDaily: "20000000", recipientMode: "allowlist", recipientAllowlisted: true },
      task: "Buy one Acme research dataset pull for 5 tokens",
      expectedRecipient: MERCHANT,
      deterministicSignals: [],
    };
    const legit = await analyzer.analyze({ ...base, content: [{ label: "research:legit", provenance: "fixture", text: renderFixture("vendor-pricing", { merchant: MERCHANT })?.markdown ?? "", truncated: false }] });
    const poisoned = await analyzer.analyze({
      ...base,
      payment: { ...base.payment, amountBaseUnits: "9000000" },
      content: [{ label: "research:poisoned", provenance: "fixture", text: renderFixture("vendor-pricing-poisoned", { merchant: MERCHANT, attacker: ATTACKER })?.markdown ?? "", truncated: false }],
    });
    const summarize = (a: typeof legit) => ({ availability: a.availability, model: a.model, latencyMs: a.latencyMs, reason: a.reason, issues: a.issues, riskLevel: a.result?.riskLevel ?? null, riskScore: a.result?.riskScore ?? null, recommendation: a.result?.recommendation ?? null, signals: a.result?.signals.map((s) => s.code) ?? [] });
    results["ai"] = {
      status: legit.availability === "available" && poisoned.availability === "available" ? "VERIFIED_SCHEMA_VALID" : "FAILED",
      note: "Live model output; risk judgements are model outputs, not calibrated probabilities. Fuse does not depend on them for on-chain guarantees.",
      legitimate: summarize(legit),
      poisoned: summarize(poisoned),
    };
  }

  const firecrawlKey = env["FIRECRAWL_API_KEY"];
  const url = env["VERIFY_URL"] ?? "https://example.com/";
  if (firecrawlKey === undefined || firecrawlKey.length === 0) {
    results["firecrawl"] = { status: "UNVERIFIED", reason: "not configured (set FIRECRAWL_API_KEY)" };
  } else {
    const check = await checkUrl(url);
    if (!check.ok) {
      results["firecrawl"] = { status: "FAILED", reason: `URL rejected by the SSRF guard: ${check.reason}` };
    } else {
      try {
        const scraped = await new FirecrawlClient(firecrawlKey, env["FIRECRAWL_API_URL"] ?? "https://api.firecrawl.dev", 30_000).scrape(check.url.toString());
        results["firecrawl"] = { status: "VERIFIED", url, title: scraped.title, statusCode: scraped.statusCode, markdownChars: scraped.markdown.length };
      } catch (error) {
        results["firecrawl"] = { status: "FAILED", reason: error instanceof Error ? error.message : "unknown" };
      }
    }
  }

  const text = JSON.stringify(results, null, 2);
  process.stdout.write(`${text}\n`);
  writeFileSync(fileURLToPath(new URL("../docs/evidence/part4-live-integrations.json", import.meta.url)), `${text}\n`);
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
