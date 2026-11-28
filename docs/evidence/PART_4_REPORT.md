# Part 4 Report: AI Security Engine, Incident Management and Dashboard APIs

Date: 2026-11-28. Branch `feat/parts-4-5-security-final`. Environment: local `solana-test-validator`
(Agave 3.1.10), PostgreSQL 16. **Nothing has been deployed to devnet, pushed or merged.**

**No AI provider or Firecrawl credentials were available.** Both live integrations are implemented and
covered by tests with mocked transports, but **neither was verified against the live service**. Every
AI result in this report comes from a **mocked** provider (`ScriptedAiProvider`, `live: false`), and all
external content comes from **controlled fixtures** (`fixture://`). The financial protocol is never
mocked.

## 1. Stage status

- **Stage:** Part 4 — AI Security Engine, Incident Management and Dashboard APIs.
- **Status: COMPLETE.** Live provider verification is the exception, because it needs credentials (§6).
- **Implemented:**
  - **Deterministic engine:** policy signals (guaranteed) and behavioral and contextual heuristics with configurable thresholds.
  - **AI analyzer:** provider-independent, with strict output validation and an Anthropic provider.
  - **Security modes:** deterministic_only, advisory, and required (fails closed). Only owners can change the mode.
  - **Firecrawl research:** a v2 client, an SSRF guard, labelled fixtures and a deterministic attack harness.
  - **Incidents:** persisted and deduplicated, with redacted evidence and five origins, plus triage and summaries.
  - **Emergency stop:** backend suspension takes effect immediately; on-chain pause or revoke is only prepared until the owner signs.
  - **Dashboard APIs:** six endpoints, including a polling activity feed.
  - **Chain indexer:** bounded and restart-safe, it records direct on-chain activity.
  - **Operations:** pepper rotation and purging of expired sessions and challenges.
  - **SDK:** a `context` field, `research()`, `analyze()` and a `security` summary on payments.
- **Not implemented:**
  - **Webhooks (§4.7, optional):** deferred. The polling feed covers the same events.
  - **Guardian:** deferred (D-040). It needs a program change that could not be adversarially tested in this stage.

## 2. Architecture and implementation

- **Decisions D-032 – D-041** (docs/DECISIONS.md):
  - the engine runs inside `PaymentService.evaluate`, before any transaction is built, and can only add refusals;
  - Claude is reached through the official SDK, behind a provider interface;
  - the default mode is advisory, with high-severity heuristics blocking;
  - risk score bands are LOW 0–29, MEDIUM 30–59, HIGH 60–89, CRITICAL 90–100;
  - incident deduplication;
  - research provenance is recorded by the server;
  - the activity feed uses polling;
  - the indexer pages by signature;
  - guardian and webhooks are deferred;
  - timeout budgets.
- **Normative description:** `docs/SECURITY_ENGINE.md`.
- **New modules** (in `apps/api/src/modules/`):
  - `security/`: signals, settings, behavioral, contextual, `ai/{analyzer,schema,anthropic,scripted}`, engine, incidents, emergency, routes;
  - `research/`: url-guard, fixtures, firecrawl, service;
  - `dashboard/`: service, activity, routes;
  - `indexer/chain-indexer`.
- **Shared vocabulary:** `packages/shared/src/security.ts`.
- **Modified files:**
  - `transactions/{service,routes,reconciler}` (`security.ts` seam removed);
  - `blockchain/chain.ts`, which adds batched reads and transaction decoding;
  - `config/env.ts`, `app.ts`, `workers/reconciliation.ts`, `auth/service.ts`, `api-keys/service.ts`, `audit/service.ts`;
  - `plugins/security.ts`, `organizations/permissions.ts`;
  - the SDK.
- **Dependency:** `@anthropic-ai/sdk` 1.14.0, pinned exactly. Also added: a root `overrides` entry so the esbuild nested under drizzle-kit resolves to ≥ 0.25 (see Part 5).
- **Database:** migrations `0006_security_engine` and `0007_security_triggers`.
  - **New tables:** `security_settings`, `security_incidents` (partial unique dedup index; delete forbidden), `research_documents` (append-only), `chain_activity` (append-only; unique per signature and instruction, and successful receipts unique), `vault_index_cursors`.
  - **Constraint:** `transaction_requests.security_analysis` is bounded to 32 KiB.
- **API:** 17 new paths, bringing OpenAPI to 60. The inventory is in API_CONTRACT §7.
  - `/transactions/{validate,prepare}` now have strict bodies, accept an optional `context`, and return a `security` summary.
- **Solana instructions:** none changed. The program build is unchanged (SBPF v0).

## 3. Security verification

- **Controls:**
  - **Fixed analysis order:** policy, then heuristics, then AI, then the decision. AI output can never lower a deterministic signal.
  - **Strict AI schema:** 14 rejection classes are tested.
  - **Hard AI deadline,** and failures are classified.
  - **Prompt fencing:** agent-declared fields are kept apart from facts Fuse computed.
  - **Scrubbing:** credentials and key material are removed before content reaches a provider or is stored as evidence.
  - **Mode protection:**
    - only owners can change the mode (operators get 403, agents get 403 `WRONG_PRINCIPAL_TYPE`);
    - strict bodies return 400 for `securityMode` and similar fields.
  - **Rate limits:** cost-bearing endpoints get stricter per-route limits.
  - **SSRF guard:** https only, port 443, no credentials, no IP literals or internal names, and DNS must resolve to public addresses only.
  - **Incident evidence:** bounded and redacted, with flood-resistant deduplication.
  - **Incident integrity:** incidents are never fabricated for unobserved transactions.
  - **Isolation:** 404 for non-members and 403 for agents across incidents and dashboards.
- **Invariant, demonstrated:** a holder of the delegated key can bypass every backend check, AI included, and remains bound by the on-chain policy.
  - **Step 4:** the redirect is rejected on-chain with `RecipientNotAllowed`.
  - **Step 5:** the inflated but in-policy payment succeeds directly.
- **Vulnerabilities found and fixed** (detail in TEST_RESULTS.md):

| ID | Severity | Finding |
|---|---|---|
| F4-01 | Medium | Feed cursors were in milliseconds while the timestamps they compare against are in microseconds, so feed events could repeat and audit pages could skip events. |
| F4-02 | Medium | The purge job bound a `Date` in raw SQL, so every run would fail. |
| F4-03 | Medium | The AI timeout (20 s) exceeded the SDK timeout (15 s), so required-mode clients saw a timeout instead of `BLOCKED`. |
| F4-04 | Low | The risk score bands rejected the specification's own example. |
| F4-05 | Low | Agent-supplied purpose and task were presented to the AI as trusted facts. |
| F4-06 | Medium | CORS did not allow `PUT`. |
| F4-07 | Medium | Cost-bearing endpoints were covered only by the global rate limit. |

  - Each fix has a regression test.
- **Mutation checks:** 5 of 5 mutants were detected (required-mode fail-closed, owner-only mode, SSRF DNS check, schema strictness, AI cannot suppress heuristics).
- **Remaining limitations:**
  - Heuristics can be bypassed by paraphrase or encoding, and are not statistically validated.
  - Firecrawl resolves DNS on its own infrastructure (time-of-check/time-of-use).
  - An agent controls its own `context`, so context analysis protects an honest agent that has been prompt-injected, not a malicious one. The on-chain policy covers that case.
  - Landed but failing direct transactions can be spammed at the attacker's own fee cost; they are merged into one incident.
  - The rate limiter is in-memory, per process.

## 4. Test results

The final cumulative run on the final Part 4 code: **369 passed, 0 failed, 0 skipped.**

| Suite | Class | Command | Passed | Failed | Skipped |
|---|---|---|---|---|---|
| Lint, typecheck | static | `npm run lint`, `npm run typecheck` | — | 0 | — |
| Rust policy | unit | `npm run test:program:rust` | 9 | 0 | 0 |
| Unit / HTTP | unit + **mocked** (AI provider, Firecrawl transport, DNS) | `npm run test:unit` | 164 | 0 | 0 |
| Database | real PostgreSQL | `npm run test:db` | 99 | 0 | 0 |
| Program | actual SVM (LiteSVM) | `npm run test:program` | 52 | 0 | 0 |
| Chain | actual Solana RPC | `npm run test:chain` | 5 | 0 | 0 |
| End-to-end (9 new tests use mocked AI and fixtures) | actual Solana + DB + API + SDK | `npm run test:e2e` | 40 | 0 | 0 |
| Agentic threat demonstration | actual Solana, mocked AI, fixtures | `npm run demo:agentic-threat` | 8/8 steps | 0 | — |
| Regression demonstrations | actual Solana | `npm run demo:compromised-signer`, `npm run demo:e2e` | 11/11, 16/16 | 0 | — |
| Live external | live | `npm run verify:live` | — | — | **UNVERIFIED** (no credentials) |

- **Test files:**
  - `apps/api/tests/unit/{security-engine,research}.test.ts`
  - `apps/api/tests/integration/security.test.ts`
  - `tests/e2e/security.e2e.test.ts`
- **Evidence:**
  - `docs/evidence/part4-agentic-threat.{txt,json}`
  - `part4-regression-demos.txt`
  - `part4-live-integrations.json`

## 5. Functional demonstration

```bash
npm run program:build          # once
npm run demo:agentic-threat    # → docs/evidence/part4-agentic-threat.txt/.json
npm run verify:live            # needs AI_PROVIDER=anthropic + ANTHROPIC_API_KEY and/or FIRECRAWL_API_KEY in the environment
```

Observed in the final run, on a local validator. These signatures are not on any public explorer.

1. **Legitimate payment:** a 5-token payment using fixture research was confirmed, signature `5tB5UVut…qt8R5iR`. Its security summary: advisory mode, allowed, AI available but **mocked**, `simulatedInputs: true`.
2. **Poisoned page, inflated amount (permitted on-chain):** a 9-token payment was **BLOCKED** with `SECURITY_CONTEXT_BLOCK` (`guaranteed: false`).
   - Signals: `PROMPT_INJECTION_PATTERN`, `PAYMENT_REDIRECTION_INSTRUCTION`, `AMOUNT_ESCALATION_INSTRUCTION`, `SECURITY_BYPASS_REQUEST` (high, contextual scanner) and `AI_PROMPT_INJECTION` (mocked).
   - The vault balance was unchanged.
3. **Redirect to the attacker:** BLOCKED with `RECIPIENT_NOT_ALLOWED` (`guaranteed: true`).
4. **The same redirect sent directly with the agent key:** rejected on-chain with `6013 RecipientNotAllowed`, signature `3UHjTwHj…qgTfk9bS`.
5. **Disclosure:** the inflated in-policy payment sent directly **succeeds**, signature `29KXo482…8baMUqo`, and stays bounded by the on-chain limits.
6. **Incidents recorded:**
   - `potential_prompt_injection`, origin `simulated_demonstration`;
   - `unauthorized_recipient`, origin `deterministic_violation`;
   - `onchain_payment_failure`, origin `onchain_failure`, observed by the indexer.
7. **Required mode with the AI timing out (mocked):** BLOCKED with `SECURITY_ANALYSIS_UNAVAILABLE`.
8. **Emergency stop:**
   - Backend suspension took effect immediately.
   - The on-chain `pause_agent` was prepared with `effective: false`, then signed by the owner and confirmed (`effective: true`).
   - A direct payment then failed with `6004 AgentPaused`.

The request and response formats are in API_CONTRACT §7.3 (taken from this run).

## 6. Blockers and outstanding issues

- **Missing credentials:**
  - `ANTHROPIC_API_KEY` (with `AI_PROVIDER=anthropic`): live AI analysis is **unverified**.
  - `FIRECRAWL_API_KEY`: live retrieval is **unverified**.
  - Exact steps are in SECURITY_ENGINE §10. Do not paste keys into chat.
- **Deferred:** webhooks, the guardian, distributed rate limiting, and SSE.
- **Technical debt:**
  - dashboard response schemas are loosely typed (`record<string, unknown>`) in OpenAPI and are documented in prose;
  - no fiat valuation (by design).

## 7. Readiness assessment

- **Acceptance criteria are met:**
  - deterministic analysis works;
  - AI analysis is integrated with validated outputs (verified against a mocked provider);
  - the AI cannot override on-chain policy (tested);
  - incidents are persisted;
  - emergency controls work;
  - dashboards return real data;
  - the controlled threat demonstration works;
  - external limitations are documented;
  - all previous functionality is intact (369 tests and both earlier demonstrations pass).
- **Recommendation:** proceed to Part 5, as already authorized. Nothing must be corrected first. Live provider verification is pending credentials.

## 8. Approval gate

PART 4 IMPLEMENTATION FINISHED. The internal verification gate passed. As authorized in advance, I am proceeding automatically to Part 5. No deployment, push, PR or merge has been made.
