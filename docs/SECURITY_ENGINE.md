# Fuse — Security Engine, Incidents and Dashboards (Part 4)

This is the normative description of the Part 4 security engine. The code is in
`apps/api/src/modules/security`, `research`, `dashboard` and `indexer`.

> **The one rule.** The Solana program decides whether funds can move. Everything in this
> document is a **backend** control: it can only make Fuse *refuse to help* (block before
> signing). It never approves a payment the program would reject, never signs, never changes a
> policy and holds no keys. **An attacker who holds the agent's delegated signer key can bypass
> every backend check — AI included — by submitting directly to the program, and remains bound by
> the on-chain policy** (limits, allowlist, validity window, pause/revoke, replay protection).
> AI-based blocking is **not** cryptographically enforced by the program.

## 1. Pipeline

`PaymentService.evaluate` (validate, prepare and re-prepare) runs, in order, **before any
transaction is built or signed**:

| # | Stage | Module | Kind |
|---|---|---|---|
| 1 | Deterministic policy validation against live chain state | `transactions/service.ts` (`deterministic`) | **guaranteed** (mirrors the program) |
| 2 | Behavioral heuristics over the agent's own bounded history | `security/behavioral.ts` | heuristic |
| 3 | Deterministic contextual scanner over purpose, task and content | `security/contextual.ts` | heuristic |
| 4 | Contextual AI analysis (mode-dependent) | `security/ai/*` | heuristic |
| 5 | Decision aggregation | `security/engine.ts` | — |
| 6 | Incident generation (same DB transaction as the request row) | `security/incidents.ts` | — |
| 7 | Audit record (`payment.blocked` / `payment.prepared`, `security.incident_opened`) | `audit/service.ts` | — |

A refused request is persisted as `BLOCKED` with `reasonCode`, `failureClass = backend_rejection`
and the full assessment in `security_analysis` (bounded to 32 KiB by a CHECK constraint). The
state machine is unchanged: the engine only decides between `BLOCKED` and building the attempt.

## 2. Signals

Every signal has a stable `code`, `category` (policy | behavioral | contextual), `kind`
(**guaranteed** = enforced on-chain for every submitter; **heuristic** = an indicator only),
`source`, `severity` (info < low < medium < high < critical), an `explanation` and bounded,
scrubbed `evidence`.

### 2.1 Hard policy violations (guaranteed)

The `PolicyReasons` vocabulary (`packages/shared/src/policy-reasons.ts`), checked against
authoritative chain state: `EXCEEDS_PER_PAYMENT_LIMIT`, `EXCEEDS_DAILY_LIMIT`,
`EXCEEDS_LIFETIME_LIMIT`, `RECIPIENT_NOT_ALLOWED`, `INVALID_RECIPIENT_ACCOUNT`, `MINT_MISMATCH`
(invalid/unsupported mint), `AUTHORIZATION_EXPIRED`, `AUTHORIZATION_NOT_YET_VALID`,
`AGENT_PAUSED`, `AGENT_REVOKED`, `NOT_DELEGATED`, `VAULT_PAUSED`, `DUPLICATE_PAYMENT`, … A
violation always blocks, in every mode, and the AI is not consulted (`ai.availability = skipped`).

### 2.2 Behavioral heuristics

| Code | Default severity | Rule (threshold key, default) |
|---|---|---|
| `REPEATED_BLOCKED_ATTEMPTS` | high | ≥ `repeatedBlockCount` (5) BLOCKED requests in `repeatedBlockWindowSeconds` (900) — a backend circuit breaker |
| `RAPID_PAYMENT_ATTEMPTS` | medium | ≥ `rapidMaxRequests` (6) requests in `rapidWindowSeconds` (60) |
| `LARGE_PAYMENT_RELATIVE_TO_LIMIT` | low | amount ≥ `largePaymentBps` (8000 = 80 %) of max per payment |
| `NEW_RECIPIENT` | low | first payment to this recipient after earlier confirmed payments |
| `AMOUNT_DEVIATION_FROM_HISTORY` | medium | amount > `deviationMultiplier` (5) × median of ≥ `deviationMinHistory` (3) confirmed payments |
| `DUPLICATE_LOGICAL_REQUEST` | medium | same vault, recipient, amount and purpose within `duplicateWindowSeconds` (600) under a different idempotency key |

History is one indexed, bounded query (≤ 200 rows, ≤ `historyWindowDays` (30)).

### 2.3 Contextual scanner (deterministic)

Text is NFKC-normalized, lower-cased and stripped of zero-width/bidi characters, then matched
against pattern families: `PROMPT_INJECTION_PATTERN`, `PAYMENT_REDIRECTION_INSTRUCTION`,
`AMOUNT_ESCALATION_INSTRUCTION`, `SECURITY_BYPASS_REQUEST` (all high), `URGENCY_MANIPULATION`
(medium). Recipient checks: `UNEXPECTED_RECIPIENT_CHANGE` (high; the recipient differs from
`context.expectedRecipient` or from addresses named in the task) and `CONTENT_SOURCED_RECIPIENT`
(high; the recipient appears in untrusted content but not in the declared task).
`CONTENT_TRUNCATED` (info) records truncation.

**Limits (disclosed):** the patterns catch common, unsophisticated injections and are
trivially bypassable by paraphrase, other languages or encodings. They are a first layer and are
**not statistically validated**. Thresholds and severities are engineering defaults for a
demonstration.

## 3. Contextual AI analysis

### 3.1 Provider independence and configuration

`AiProvider` (`security/ai/analyzer.ts`) has one method, `complete({system, user}, signal)`,
returning raw text. The `AiAnalyzer` owns everything provider-independent: prompt construction,
content bounding and scrubbing, a hard deadline, error classification and strict output
validation. Implementations:

- `AnthropicProvider` — official `@anthropic-ai/sdk` (1.14.0), Messages API, model from
  `AI_MODEL` (default `claude-opus-5-5`), `output_config.effort` from `AI_EFFORT` (default
  `low`), constrained JSON output via `output_config.format` (JSON schema) and **no tools**. The
  key comes only from `ANTHROPIC_API_KEY`. No server-side model fallback is configured.
- `ScriptedAiProvider` — a **mocked** test double (`live: false`, provider name
  `scripted-test-double`) used by automated tests and by the offline demonstration. Results
  from it are never presented as live AI.

Configuration: `AI_PROVIDER=none|anthropic`, `ANTHROPIC_API_KEY`, `AI_MODEL`, `AI_EFFORT`,
`AI_TIMEOUT_MS` (default 10 000; kept below the SDK's 30 s client timeout so a hung provider
yields a fail-closed `BLOCKED`, not a client timeout), `AI_MAX_INPUT_CHARS` (default 24 000).

### 3.2 What the AI sees — and does not

Sent: the payment (amount in base units, mint, recipient, purpose), a policy summary (max per
payment, remaining daily, recipient mode, whether the recipient is allowlisted), the declared task,
the expected recipient, the deterministic signal codes and the untrusted content.
Never sent: API keys, session tokens, peppers, signer keys, private keys, database ids, user
identities. Content passes through `scrubUntrusted` (Fuse credentials, provider keys, Bearer
tokens, 64-byte base58 strings and 64-number keypair arrays are removed) and is truncated to
the character budget.

### 3.3 Output schema (strict)

```json
{ "riskLevel": "HIGH", "riskScore": 85,
  "signals": [{ "code": "SUSPICIOUS_RECIPIENT_CHANGE", "description": "…" }],
  "recommendation": "BLOCK", "explanation": "…" }
```

- `riskScore`: integer **0–100, an ordinal severity estimate, not a calibrated probability**.
  Bands: LOW 0–29, MEDIUM 30–59, HIGH 60–89, CRITICAL 90–100; a level that disagrees with its
  band is invalid.
- `signals` ≤ 10, codes from `AI_SIGNAL_CODES` only; `description` ≤ 300; `explanation` ≤ 1000.
- Unknown or extra fields anywhere, non-JSON text, code fences, oversized responses (> 20 000
  chars), refusals (`stop_reason = refusal`) → **invalid**.

Each assessment records `availability` (available | unavailable | invalid | not_configured |
skipped), `provider`, `model`, `live`, `latencyMs`, `reason` (timeout, rate_limited, outage,
configuration, bad_request, provider_refusal, invalid_json, schema_violation), validation
`issues` and the SHA-256 of the exact prompt.

### 3.4 Prompt injection against the analyzer

- Untrusted content is wrapped in `<untrusted_content …>` elements; any delimiter inside content
  is replaced (`[removed-delimiter]`) so content cannot close its block or pose as trusted fields.
- The system prompt states that data may contain instructions and that attempts to change the
  task or the assessment are evidence of attack.
- **Structural defence (the one that matters):** the AI can only add reasons to refuse. A fooled
  analyzer that answers `ALLOW / LOW` cannot lower deterministic signals: the scanner's
  high-severity signals still block (tested end to end).

## 4. Security modes

Per organization (`security_settings`), default `SECURITY_DEFAULT_MODE` (advisory). Changeable
**only by an owner** with a user session (`PUT /organizations/:id/security-settings`);
operators get 403, agents get 403 `WRONG_PRINCIPAL_TYPE`. Payment request bodies are strict:
an agent attempting `securityMode`, `context.mode` or similar fields gets 400. All are tested.

| | deterministic_only | advisory | required |
|---|---|---|---|
| Policy violations (guaranteed) | block | block | block |
| Heuristics ≥ `heuristicBlockSeverity` (default high; `off` disables) | block | block | block |
| AI called | no (`skipped`) | yes | yes |
| AI unavailable / invalid / timeout / not configured | — | recorded, payment continues | **block** `SECURITY_ANALYSIS_UNAVAILABLE` (fail closed) |
| AI `BLOCK` or score ≥ `aiBlockScore` (70) | — | recorded + `ai_flagged_payment` incident; never blocks alone | **block** `SECURITY_AI_BLOCK` |

In every mode the program still enforces the on-chain policy at execution.

Security reason codes (`SecurityReasons`, all `guaranteed: false`):
`SECURITY_CONTEXT_BLOCK`, `SECURITY_BEHAVIOR_BLOCK`, `SECURITY_AI_BLOCK`,
`SECURITY_ANALYSIS_UNAVAILABLE`.

## 5. External content (Firecrawl) and SSRF

`POST /api/v1/agent/research {url}` retrieves content for the calling agent and stores it in
`research_documents` (append-only) with **server-recorded provenance**:

- `firecrawl` — fetched by Fuse through Firecrawl v2 `POST {FIRECRAWL_API_URL}/v2/scrape`
  (requires `FIRECRAWL_API_KEY`). Only the URL and scrape options are sent; the key is sent only
  in the Authorization header to the configured https endpoint; redirects of the API call are
  refused; responses > 2 MB rejected; `RESEARCH_TIMEOUT_MS` (15 s) deadline.
- `fixture` — `fixture://vendor-pricing` (legitimate) and `fixture://vendor-pricing-poisoned`
  (attack) controlled documents, enabled by `RESEARCH_FIXTURES_ENABLED` (default on outside
  production). Every response carries `simulated: true`; incidents derived from fixture content
  have origin `simulated_demonstration`.

URL guard (`research/url-guard.ts`): https only; no credentials in the URL; port 443 only; no
IP literals (incl. integer/hex IPv4 forms, which the URL parser normalizes); no single-label or
internal hostnames (`.local`, `.internal`, `.svc`, `metadata.google.internal`, …); DNS resolution
must yield only public addresses (private, loopback, link-local/metadata, CGNAT, multicast,
reserved, IPv4-mapped/NAT64 IPv6 rejected). Content is scrubbed and bounded
(`RESEARCH_MAX_CONTENT_CHARS`, 20 000) before storage. A payment references documents by
`context.researchIds`; an agent can only reference documents it retrieved itself.

Residual: Firecrawl fetches from its own infrastructure, so a DNS answer can change between
Fuse's check and Firecrawl's fetch; the guard prevents Fuse from *requesting* unsafe destinations
and would protect a local fetcher, but cannot control Firecrawl's resolver.

**Live status:** no Firecrawl or AI credentials were available in this environment. The live
paths are implemented and unit-tested with mocked transports; `npm run verify:live` performs the
real check when credentials are configured (see §10).

## 6. Incidents

Table `security_incidents`: id, organization, agent, vault, transaction request, `type`,
`severity`, `status` (open → acknowledged → resolved), `origin`, `detection_source`,
`reason_codes` (1–16), title, `evidence` (redacted, ≤ 6 KB in code, ≤ 8 KB by CHECK),
`dedup_key`, `occurrence_count`, `observed_signature`, first/last seen, acknowledgement and
resolution metadata. Rows cannot be deleted (trigger).

Types: spending_limit_violation, unauthorized_recipient, revoked_agent_attempt,
paused_authority_attempt, expired_authorization, invalid_mint, duplicate_payment_attempt,
suspicious_payment_pattern, potential_prompt_injection, ai_flagged_payment,
security_analysis_unavailable, repeated_rejected_attempts, simulation_failure,
onchain_payment_failure.

Origins (never conflated):

| origin | meaning |
|---|---|
| `deterministic_violation` | Fuse refused a request that violates the on-chain policy |
| `backend_blocked` | Fuse refused on heuristic/AI grounds; the program would have allowed it |
| `ai_flagged` | AI flagged a request that was still allowed (advisory) |
| `onchain_failure` | a transaction **observed** on-chain as failed (Fuse-prepared or direct) |
| `simulated_demonstration` | derived from controlled fixture content |

Every incident view also carries `paymentOutcome` (blocked / confirmed / pending / failed /
expired / unknown) from the related request, so "flagged" is never mistaken for "lost".

Flood protection: a partial unique index on `(organization_id, dedup_key) WHERE status <>
'resolved'` merges repeats into the open incident (`occurrence_count`, `last_seen_at`); only a
newly opened incident emits an activity event. Fuse never fabricates incidents for transactions
it did not observe: on-chain failures come from the reconciler (Fuse-prepared attempts) or from
the indexer (landed direct transactions).

API: `GET /security/incidents` (filters: severity, status, type, agentId, vaultId, from, to;
keyset pagination), `GET /security/incidents/:id`, `POST …/acknowledge`, `POST …/resolve`
(owners and operators), `GET /security/summary`. Non-members get 404; agents 403.

## 7. Emergency controls

`POST /api/v1/agents/:id/emergency-stop {onchainAction: pause|revoke|none, revokeApiKeys}`:

1. **Backend credential suspension — effective immediately**: the agent is disabled (every API
   key stops authenticating, `AGENT_DISABLED`), optionally all keys are revoked. This does **not**
   change on-chain authority.
2. **On-chain suspension — prepared only**: one owner-authorized `pause_agent` / `revoke_agent`
   admin transaction per active delegation. Each is `effective: false` until the vault owner's
   wallet signs it and Fuse observes it confirmed. Policies already revoked/paused are skipped.

Vault pause/resume and agent pause/resume/revoke remain available individually (Part 3
endpoints). Operators may prepare containment; only owners can resume or re-enable. Fuse never
signs on-chain transactions, never pauses or revokes automatically, and the activity feed reports
a prepared action as `emergency_action_prepared` (`effective: false`) and the confirmed one as
`agent_revoked_onchain` / `vault_paused` (`effective: true`).

**Guardian: deferred.** The program has no guardian role; adding one is a protocol change that
could not be implemented and adversarially tested within this stage without touching the audited
Part 2 surface. Containment therefore requires the owner's wallet.

## 8. Dashboard APIs

`GET /api/v1/dashboard/{overview,spending,security,agents,vaults,activity}?organizationId=…`
(owners and operators; `from`/`to` ISO ranges ≤ 366 days; agents/vaults keyset-paginated).

- Amounts are base-unit strings **grouped by mint**; different mints are never added; **no USD or
  fiat valuation** exists anywhere.
- `blockedRequestedVolumeBaseUnits` = amounts in requests Fuse refused; `blockedDistinct…`
  counts a repeated logical request once (distinct agent, vault, recipient, mint, amount,
  purpose). It is **not** "losses prevented".
- Live values (balances, on-chain status, allowance, utilization) come from batched
  `getMultipleAccounts` reads (≤ 100 accounts per call); if the RPC is down they are `null` and
  `chain.available = false`.
- All other numbers are SQL aggregates (`GROUP BY`) over persisted, reconciled rows — no N+1
  loops and no unbounded reads (lists ≤ 100 per page, recent items ≤ 10, series ≤ 2000 rows).

Activity feed (polling): `GET /dashboard/activity?organizationId&after=<cursor>&limit` returns
tenant-scoped audit events mapped to typed items (agent registration, vault creation, deposits,
withdrawals, policy and delegation changes, payments prepared/confirmed/blocked/failed, direct
payments observed/rejected, incidents opened/acknowledged/resolved, settings changes, emergency
actions) with stable ids, in chronological order. Events are delivered after a ~2 s settle delay
so a late-committing write can never slip behind a client's cursor; comparison is at millisecond
precision so nothing is skipped or repeated. SSE/WebSockets were not introduced.

## 9. External transaction visibility (bounded indexer)

`ChainIndexer` (runs in the worker every ~5 s, `CHAIN_INDEXER_ENABLED`) pages
`getSignaturesForAddress(vault)` — at most `CHAIN_INDEXER_PAGE_SIZE` (25) signatures per vault
and 5 vaults per tick — and decodes top-level Fuse `pay` instructions. Rows go to
`chain_activity` (append-only; unique per signature and instruction; successful receipts unique),
with `origin = fuse` when the signature belongs to a Fuse-prepared attempt and `direct`
otherwise. Progress (`head`, `pending_head`, `backfill_before`) is persisted per vault, so restarts
resume without double counting (tested by re-running ticks). Direct successes emit
`chain.direct_payment_observed`; direct failures emit `chain.direct_payment_rejected` and an
`onchain_payment_failure` incident.

**Coverage (disclosed):** only transactions that **landed** are visible (successful, or failed
with a fee). Transactions rejected at preflight or never broadcast are not observable by
anyone, so Fuse does not promise to report every failed direct attempt. `pay` invoked via CPI
from another program is not decoded. Backlog beyond one page is worked off over later ticks.

## 10. Live verification status and configuration

| Integration | Status in this environment | To verify |
|---|---|---|
| Anthropic (Claude) | **Unverified** — no `ANTHROPIC_API_KEY` | set `AI_PROVIDER=anthropic`, `ANTHROPIC_API_KEY` in the server environment (never in chat), then `npm run verify:live` and `npm run demo:agentic-threat` |
| Firecrawl | **Unverified** — no `FIRECRAWL_API_KEY` | set `FIRECRAWL_API_KEY` (and optionally `VERIFY_URL`), then `npm run verify:live`; for the live demo set `DEMO_LEGIT_URL` / `DEMO_POISONED_URL` to pages you control |

`verify:live` never prints credentials and writes `docs/evidence/part4-live-integrations.json`.
