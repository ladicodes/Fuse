# Fuse — Internal Adversarial Security Review (Part 5)

> **This is an internal review by the implementing engineer. It is not an external security
> audit.** Passing internal tests does not make the protocol production-secure.
>
> **Verdict:** no open critical or high-severity implementation finding remains. Fuse is suitable
> for a **devnet / hackathon demonstration**. It is **not ready for real-value (mainnet) financial
> use** until three things happen:
> 1. an independent external audit;
> 2. upgrade-authority governance (multisig or finalization);
> 3. the residual risks in §4 are accepted by the owner.

Date: 2026-11-28. Scope: everything in the repository:

- the Anchor program `programs/fuse`;
- `apps/api` (auth, tenancy, transactions, reconciler, security engine, research, incidents,
  dashboards, indexer);
- `@fuse/sdk` and `@fuse/program-client`;
- migrations, configuration and CI.

Method:

- an attacker-perspective walkthrough of the code paths;
- review of every Part 2–4 finding;
- new targeted probes (§3);
- mutation checks: 14 deliberate mutants (4 in Part 1, 5 in the program, 5 in Part 4), all detected, plus the F3-01 regression test proven to fail without its fix;
- the cumulative suites and demonstrations recorded in TEST_RESULTS.md.

## 1. Trust assumptions

| Trusted | Why it matters |
|---|---|
| Solana consensus and the runtime (SBPF v0 execution) | The program's checks are only as good as their execution |
| The **program upgrade authority** | It can replace the program and remove every on-chain guarantee (PROTOCOL §9; DEPLOYMENT §5) |
| The vault owner's wallet | It is the only key that administers vaults, delegates, withdraws and resumes |
| The SPL Token program | Transfers and account semantics |
| PostgreSQL integrity and the server host | Idempotency, audit, incidents and the security mode live there. Balances and permissions do **not**: they are re-read from the chain |
| The Fuse API operator, for **backend** controls only | A compromised backend can refuse to help or misreport, but it cannot sign: it holds no owner or agent keys, and the SDK verifies messages before signing |

**Not trusted:**

- the agent, its prompts and everything it reads;
- the agent's API key and delegated signer key;
- other tenants and operators (role-limited);
- browsers;
- the RPC transport (outcomes are verified);
- AI provider output (schema-validated, and it can only add refusals);
- Firecrawl content.

## 2. Attack attempts

The **Result** column records whether the attempt succeeded. "Prevented" means the control held.

| # | Attempt | Result | Enforcement | Evidence |
|---|---|---|---|---|
| 1 | **Drain the vault** with a stolen agent key | Prevented beyond policy: spend is bounded by per-payment, daily and lifetime limits and the allowlist | On-chain | Compromised-signer demo 11/11; Scenario D; LiteSVM `payments` |
| 2 | **Bypass spending limits**: oversize, cumulative, or concurrent racing payments | Prevented | On-chain, with checked arithmetic | LiteSVM 2 of 5 racers; validator 2 of 4; e2e 2 of 3; Scenario E (exactly 1 of 2) |
| 3 | **Pay unauthorized recipients**: attacker wallet, the agent's own account, vault self-transfer, a token account whose authority differs | Prevented | On-chain (`RecipientNotAllowed`, `InvalidRecipientAccount`) | LiteSVM; demo step 3/3b; Scenario C2/D |
| 4 | **Reuse payment authorizations**: replay the payment id, or replay across a policy update, key rotation or revocation | Prevented | Receipt PDA (on-chain) | LiteSVM replay matrix; Scenario G1 (`6027`) |
| 5 | **Reset spending counters**: day-window manipulation, re-delegation | Prevented: only a later UTC day resets; revocation is terminal; re-delegating a revoked signer is refused | On-chain | LiteSVM window tests; e2e re-delegation 409 |
| 6 | **Modify policies without owner approval**: the agent rewrites its own policy | Prevented (`NotVaultOwner`) | On-chain | Demo step 6 |
| 7 | **Bypass revocation or pause** | Prevented after confirmation. Payments that land **before** the revocation are valid (race, §4) | On-chain | e2e and Scenario F (`6006`); demo step 5b; agentic demo step 8 (`6004`) |
| 8 | **Substitute token accounts** (vault token account, mint, recipient account) | Prevented | PDA and constraint checks on-chain; the backend checks too | LiteSVM; e2e message substitution |
| 9 | **Exploit account initialization**: pre-create or prefund the receipt PDA, front-run vault creation | Prevented: receipt creation fails if the account exists, so prefunding cannot forge a receipt; vault PDA seeds include the owner, who must sign | On-chain | LiteSVM prefund test (D-022) |
| 10 | **Exploit account closure** | Not applicable: the program has no close instructions, so there is no revival or re-initialization path. The cost is permanent receipt rent | Design | PROTOCOL §5 |
| 11 | **Execute duplicate payments**: API retry, concurrent same key, lost RPC response, swallowed broadcast | Prevented: one settlement | Backend idempotency plus on-chain receipt | e2e resilience; Scenario G2 (UNKNOWN reconciled exactly once) |
| 12 | **Manipulate transaction messages**: tampered bytes, other signer, extra instructions, a backend that lies | Prevented | Server two-phase signing; SDK intent verification | e2e substitution tests; SDK mismatch test |
| 13 | **Access another organization's resources** across vaults, payments, incidents, dashboards, activity, research and emergency stop | Prevented: 404 | Backend (tenant checks on every query) | Part 1 integration; `integration/security`; e2e outsider ×6 |
| 14 | **Leak credentials** via logs, evidence, AI prompts, research storage or errors | Prevented for Fuse credentials, provider keys, Bearer tokens and key-shaped material (scrubbed). Seed phrases are **not** pattern-detected | Backend redaction | `unit/redact`, `unit/security-engine` (prompt and evidence), `integration/secret-redaction` |
| 15 | **Forge wallet authentication**: replayed, expired, other-domain or other-action challenges, signature swaps | Prevented | Backend (single-use bound challenges, Ed25519) | `integration/auth` (concurrent replay ×8, binding tests) |
| 16 | **Misrepresent confirmation**: report CONFIRMED without evidence, or on a mismatched receipt | Prevented: CONFIRMED requires the observed status at the configured commitment and a field-by-field receipt match; expiry requires the finalized height | Backend reconciler | e2e resilience; F2-05 |
| 17 | **Exploit webhook delivery** | Not applicable: **webhooks were not implemented** (deferred, D-040). There is no outbound URL delivery | — | — |
| 18 | **Manipulate AI risk analysis**: injected content, a fooled AI, malformed output, timeouts, downgrading the mode | Contained: AI output can only add refusals, schema is strict, required mode fails closed, mode is owner-only | Backend (heuristic) | `unit/security-engine`; e2e security ×9; mutants M1, M4, M5 |
| 19 | **Abuse API authentication**: principal confusion, disabled agent, expired or revoked keys, brute force | Prevented, with rate limits | Backend | Part 1 suites; `unit/http-foundation` (rate limits) |
| 20 | **Exploit reconciliation races**: two reconcilers, worker against on-demand status, crash before or after broadcast | Prevented: conditional writes, unique confirmations, SKIP LOCKED leases | Backend | e2e resilience (racing reconcilers, crash hooks); Scenario G2 (worker against submit) |

## 3. Findings

### 3.1 Found and fixed in Part 5

| ID | Severity | Component | Reproduction | Impact | Fix | Regression test |
|---|---|---|---|---|---|---|
| SR-01 (F5-01) | Medium | `POST /transactions/validate` | Call validate in a loop with a valid agent key while AI is configured | Unbounded AI-provider spend, capped only by the global 300/min limit | Per-route cost limit (≤ 30 per window), the same as `/security/analyze` and `/agent/research` | `unit/http-foundation` "stricter cost limit" |
| SR-02 (F5-02) | Low | `GET /dashboard/overview` | An organization with more than 500 active vaults or 2,000 delegations | Live totals silently undercounted | A `truncated: true` flag; the documentation says to paginate `/dashboard/vaults` and `/dashboard/agents` | Code path; documented (no 500-vault fixture) |
| SR-03 | Low | SDK quickstart example | The example set `expectedRecipient` to the payment's own recipient | Integrators copying it would disable the recipient-change check | The example takes `expectedRecipient` from the task | e2e `examples` test 6 (`blocked_by_fuse`) |
| SR-04 | Moderate (dependency) | drizzle-kit → `@esbuild-kit/core-utils` → esbuild 0.18.20 | `npm audit` (GHSA-67mh-4wv8-2f99, esbuild dev-server CORS) | Development tooling only; drizzle-kit does not run the esbuild server | Root `overrides`: esbuild ≥ 0.25 under `@esbuild-kit/core-utils` | `npm audit` 0 vulnerabilities; `drizzle-kit generate` → "No schema changes" |
| SR-05 | Info | Demo G2 | Worker running during a simulated lost response | Not a defect: the worker confirmed the landed transaction before submit returned, and there was one settlement | The demo pauses the worker to show UNKNOWN, then restarts it for recovery | `demo:hackathon` G2 |

New probes, all held (added to `integration/security`):

- an agent referencing another agent's research id gets `NOT_FOUND`, and nothing is analysed or leaked;
- emergency stop: outsiders get 404 and agents 403; operators can contain but cannot re-enable.

### 3.2 Earlier internal findings (all fixed, with regression tests)

| Stage | IDs | Details |
|---|---|---|
| Part 2 | F2-01 type confusion, F2-02 error-index parsing, F2-05 receipt matching | PART_2_REPORT |
| Part 3 | F3-01 in-flight signer rebinding, F3-02 unsigned-expiry constraint | PART_3_REPORT |
| Part 4 | F4-01 … F4-07 | TEST_RESULTS.md, PART_4_REPORT §3 |

**Critical or high findings open: none.**

## 4. Remaining limitations (accepted for the hackathon, disclosed)

| ID | Severity for real-value use | Limitation | Mitigation or owner action |
|---|---|---|---|
| L-01 | **High** (trust) | The upgrade authority can replace the program | Multisig with timelock, or `--final` after audit (DEPLOYMENT §5). Needs authorization |
| L-02 | Medium (inherent) | A stolen signer key can still spend up to the policy limits to allowlisted recipients | Tight limits, short validity windows, small allowlists; emergency stop (owner must sign) |
| L-03 | Medium (inherent) | AI and heuristic blocks are backend-only: a signer-key holder bypasses them by submitting directly, but stays within on-chain policy | Documented everywhere; shown in Scenario C3 and demo step 5 |
| L-04 | Low | Revocation race: a payment that lands before the revocation is valid | Pause first; low limits |
| L-05 | Low | Contextual heuristics are pattern-based, bypassable and not statistically validated; agent-supplied `context` protects honest-but-injected agents, not malicious ones | The on-chain policy is the guarantee |
| L-06 | Low | Rate limiting is in-memory per process and keyed by IP (agents behind one NAT share a bucket) | Single instance, or a shared limiter in front (DEPLOYMENT §6) |
| L-07 | Low | Firecrawl resolves DNS on its own infrastructure: the SSRF guard prevents unsafe *requests*, but cannot pin Firecrawl's resolution (time-of-check/time-of-use) | Use a local fetcher with pinned resolution if one is introduced |
| L-08 | Low | The indexer sees only landed transactions and top-level `pay`; failing direct transactions can be spammed at the attacker's own fee cost (rows grow; incidents are merged) | Bounded per tick; disclosed coverage |
| L-09 | Low | Receipt-signature lookup inspects the 20 newest signatures | Request stays unresolved, never falsely confirmed |
| L-10 | Low | Seed phrases in untrusted content are not pattern-redacted | Agents must never handle owner seed phrases |
| L-11 | Info | Incident evidence, AI explanations and purposes contain untrusted text | The frontend must render them as text, never HTML (FRONTEND_INTEGRATION §9) |
| L-12 | Info | Live AI and Firecrawl paths are unverified (no credentials); the guardian and webhooks are deferred | `npm run verify:live` once configured |
| L-13 | Info | No external audit; CI authored but never executed on a hosted runner | — |
