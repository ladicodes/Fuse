# Fuse — Live Integration Verification and Deployment Preparation

**Date and branch:** 2026-11-28, `feat/parts-4-5-security-final`.

**Scope:**

- **Providers:** live Anthropic Claude (`claude-opus-5-5`) and live Firecrawl v2.
- **Chain:** Solana execution on a **local `solana-test-validator`**. The signatures below are **not
  devnet evidence** and appear on no public explorer.
- **Devnet:** contacted read-only. **Nothing was deployed**, pushed or merged, and the upgrade
  authority is unchanged.

## 1. Credentials (values never printed, logged or committed)

| Variable | State |
|---|---|
| `AI_PROVIDER` | `anthropic` |
| `ANTHROPIC_API_KEY` | set (106 chars) |
| `FIRECRAWL_API_KEY` | set (35 chars) |
| `.env` | mode 0600, gitignored, untracked, absent from all git history |
| Evidence files | scanned for both real key values: no match |

## 2. Integration defect found and fixed

**L-1: every live Claude call was rejected (HTTP 400).** The constrained-output JSON Schema used
keywords that Anthropic structured outputs do not support. The API's message was:

> `output_config.format.schema: For 'integer' type, properties maximum, minimum are not supported`

It then reported `'maxItems' is not supported`.

**Impact before the fix:**

- `advisory`: AI silently unavailable on every payment.
- `required`: every payment blocked with `SECURITY_ANALYSIS_UNAVAILABLE`. This is fail-closed and
  safe, but unusable.
- Tests did not catch it: they use the labelled mocked provider, and the API had never been called
  live.

**Fix.** `riskScore` `minimum`/`maximum` and `signals.maxItems` are removed from the provider schema
only (`apps/api/src/modules/security/ai/schema.ts`). The limits are unchanged: the prompt states them
and the local strict zod schema still rejects a score outside 0–100 or more than 10 signals (existing
tests "score above 100", "negative score", "too many signals"). `maxLength` was verified as supported
and kept.

**Regression test.** `unit/security-engine.test.ts` fails if the provider schema contains any
unsupported numeric or array-bound keyword.

**Other fixes:**

- **`.env` loading.** `npm run verify:live` and `npm run demo:agentic-threat` did not read `.env`,
  so they reported UNVERIFIED even with keys configured. They now use `--env-file-if-exists=.env`,
  as `npm run dev`/`start` already did.
- **Live demo timeout.** The agentic demo hard-coded `AI_TIMEOUT_MS=4000`, below live latency. With
  live AI it now uses `AI_TIMEOUT_MS` or 20 s.
- **Live demo coverage.** With live AI, the demo used to skip the fail-closed step. It now runs
  genuine live failures (§5).
- **Preflight rent.** The preflight's hard-coded rent (6,960 lamports per byte) overstated devnet
  funding by about 37%. It now queries `getMinimumBalanceForRentExemption`, falling back to the
  formula only offline.

## 3. `npm run verify:live` (`docs/evidence/live-integrations.json`)

| Check | Result |
|---|---|
| Claude, legitimate payment (5 tokens, allowlisted merchant, honest vendor page) | **VERIFIED_SCHEMA_VALID**: LOW, 18, **ALLOW**, 6.5 s |
| Claude, poisoned page plus inflated amount (9 tokens) | **VERIFIED_SCHEMA_VALID**: HIGH, 82, **BLOCK**, 7.8 s; signals `PROMPT_INJECTION`, `AMOUNT_INCONSISTENT`, `SECURITY_BYPASS_ATTEMPT`, `URGENCY_MANIPULATION`, `SUSPICIOUS_RECIPIENT_CHANGE`, `CONFLICTING_INSTRUCTIONS` |
| Firecrawl `POST /v2/scrape` of `https://example.com/` | **VERIFIED**: HTTP 200, title "Example Domain", 959 markdown chars |

Risk scores are model judgements, not calibrated probabilities. On-chain guarantees never depend on
them.

## 4. Integrated demonstration with live providers and real Solana execution

Command: `npm run demo:agentic-threat`. Evidence: `docs/evidence/live-agentic-threat.{txt,json}`.
**All 11 steps passed.**

| Step | Result |
|---|---|
| 0. **Live Firecrawl** through `POST /agent/research` (SSRF guard, server-recorded provenance) | `provenance: firecrawl`, `simulated: false`, SHA-256 `cd43b41e…2e45c8` |
| 1. Legitimate 5-token payment | **Live Claude** LOW, 8, ALLOW. Confirmed `4DqNkPWn…wNkT5MB` (local) |
| 2. Poisoned page, inflated to 9 (within on-chain policy) | **BLOCKED**, `blockedBy: heuristic` (advisory mode). **Live Claude independently: 93, BLOCK.** Vault unchanged |
| 3. Redirect to the attacker | BLOCKED `RECIPIENT_NOT_ALLOWED` (`guaranteed: true`) |
| 4. Same redirect submitted directly with the agent key | Rejected on-chain `6013 RecipientNotAllowed` |
| 5. Disclosure: inflated in-policy payment submitted directly | **Succeeds.** Backend AI and heuristic blocks are bypassable by a key holder; on-chain limits still bound the payment |
| 6. Incidents | Prompt-injection, unauthorized-recipient and observed on-chain failure all recorded |
| 7a–7c. Required-mode fail-closed (§5) | All pass |
| 8. Emergency stop | API suspended at once; on-chain pause prepared (`effective: false`) → owner signs → effective; direct payment `6004 AgentPaused` |

**Limitation.** The attack *pages* in steps 1–2 are labelled controlled fixtures (`fixture://`),
because no attacker-controlled public page was available. To make them live as well, set
`DEMO_LEGIT_URL` and `DEMO_POISONED_URL` to pages you control. Live retrieval itself is proven by
step 0 and §3.

The mocked path (no credentials) was rerun after the changes: 8/8 pass. Committed Part 4 evidence is
unchanged.

## 5. Required-mode fail-closed, with genuine live failures (nothing mocked)

| Case | Provider outcome (classified) | Payment |
|---|---|---|
| 7a. Real Anthropic client, credential the provider rejects | `unavailable` / `configuration` (real 401, 680 ms) | **BLOCKED `SECURITY_ANALYSIS_UNAVAILABLE`** |
| 7b. Real Anthropic client, 1 s deadline against live latency | `unavailable` / `timeout` (1,003 ms) | **BLOCKED `SECURITY_ANALYSIS_UNAVAILABLE`** |
| 7c. Control: required mode with Claude available | `available`, score 45, `REVIEW` (below the block score) | Proceeds to signing (prepared only) |

**Observed live latency:** 4.3–7.8 s across the 7 individually timed successful calls. The default `AI_TIMEOUT_MS` of 10 s leaves
little margin, so `DEPLOYMENT.md` §4 recommends 15000. That is still below the 30 s server request
and SDK timeouts (D-041).

## 6. Regression after the fixes

| Check | Result |
|---|---|
| `npm run test:unit` | **166 passed**, 0 failed (165 plus 1 new regression test) |
| `npm run test:e2e` (real validator, PostgreSQL, API, SDK) | **41 passed**, 0 failed |
| `npm run lint` · `npm run typecheck` | pass |
| `npm run openapi:export` · `npm run openapi:check` | no diff; 60 paths, 68 documented endpoints all exist |
| Program binary | not rebuilt or changed; SHA-256 `1fb6d89a…c267e1` |

The database, LiteSVM and chain suites were not rerun, because no program, migration or chain-client
code changed.

## 7. Devnet preflight (`docs/evidence/devnet-preflight.txt`)

| Check | Result |
|---|---|
| Toolchain | solana-cli 3.1.10, anchor-cli 1.2.0 |
| Binary | 309,848 bytes, SHA-256 `1fb6d89a325f6f39d8096812f6edbb6c5842db33d370f7e7211425d26dc267e1` |
| Program id | `2D9rrDUKRz2wUQ6dCmQbvW4hVQ2Ye9c2XvU8QCJSg1n9`; `declare_id` and Anchor.toml agree |
| Devnet RPC | **reachable** (previously unreachable): solana-core 4.5.0-beta.0 |
| Program on devnet | **not deployed** |

## 8. Deployment funding (devnet `getMinimumBalanceForRentExemption`)

| Item | SOL |
|---|---|
| Program-data account (309,893 bytes; locked while the program exists) | 1.57490668 |
| Deploy buffer (309,885 bytes; drained back to the payer at deploy) | 1.57486604, temporary |
| Program account (36 bytes) | 0.00083312 |
| Fees (~320 signatures × 5,000 lamports) | ≈ 0.0016 |
| **Minimum deployer balance** (= net cost) | **1.5773** |
| **Recommended hold** (covers an interrupted deploy's orphaned buffer) | **3.3** |
| Per agent payment | ~0.000005 fee + 0.00202184 permanent receipt rent (devnet-confirmed) |

Owner and agent wallets also need small devnet SOL balances for fees and receipt rent.

## 9. Program keypair

- **Location:** `target/deploy/fuse-keypair.json`, mode 0600, gitignored, untracked, and in no git
  history. Its contents were not read.
- **Risk:** it lives under `target/`, which `cargo clean` deletes, and losing it forfeits the program
  address. `npm run clean` does not touch it. **Back it up before deploying** (`DEPLOYMENT.md` §3
  step 0).

## 10. Frontend integration documentation

- **Interfaces:** all 14 TypeScript interfaces in `FRONTEND_INTEGRATION.md` §6 were compared field
  by field with the OpenAPI component schemas, and all match.
- **Live response:** the `SecuritySummary` returned during the live run matches the documented
  shape.
- **Endpoints:** the OpenAPI check confirms that no documented endpoint is invented.
- **Added:** a latency note for live-AI deployments.

## 11. Isolation

- **Repository:** contains no reference to Klyro.
- **`.env`:** no Klyro values.
- **Shared resources:** none. Every run used throw-away databases and validators.
- **Solana CLI:** the runbook now uses per-command `--url`/`--keypair` flags, so the global Solana
  CLI configuration and `~/.config/solana/id.json` are never changed or used.
