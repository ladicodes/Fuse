# Fuse — Architectural Decision Log

Status values: **Accepted** (implemented), **Proposed** (design for a later stage; finalized when
that stage is authorized). Changes to accepted decisions require a new entry.

| ID | Decision | Status |
|---|---|---|
| D-001 | Modular monolith: npm workspaces, Fastify API + shared package | Accepted (P1) |
| D-002 | TypeScript 6.0.x (not 7.0) | Accepted (P1) |
| D-003 | PostgreSQL + Drizzle ORM + postgres-js; forward-only SQL migrations | Accepted (P1) |
| D-004 | Fuse-native wallet auth (SIWS-style) + opaque sessions; no Supabase Auth | Accepted (P1) |
| D-005 | Bearer credential format and keyed HMAC digests | Accepted (P1) |
| D-006 | Two principal types; prefix-based rejection before lookup | Accepted (P1) |
| D-007 | Amounts: u64 base units, canonical strings, NUMERIC(20,0), bigint | Accepted (P1 foundation) |
| D-008 | Agent signer-key association requires proof of possession | Accepted (P1) |
| D-009 | Human wallets and agent signer keys are disjoint | Accepted (P1) |
| D-010 | Injectable application clock for all expiry decisions | Accepted (P1) |
| D-011 | Non-members get 404 for tenant resources | Accepted (P1) |
| D-012 | In-memory rate-limit store for the MVP | Accepted (P1) |
| D-013 | Operators contain, owners grant/restore | Accepted (P1) |
| D-014 | On-chain replay protection via vault-scoped PaymentReceipt PDA; terminal revocation | Accepted (P2; approved by user) |
| D-015 | Solana client library: @solana/kit family (no web3.js v1) | Accepted (P2) |
| D-016 | SPL Token classic only; Token-2022 deferred | Accepted (P2) |
| D-017 | Fixed UTC day spending window | Accepted (P2; approved by user) |
| D-018 | Test isolation via per-file template-cloned databases | Accepted (P1) |
| D-019 | Build the program as SBPF v0 (`anchor build --arch v0`) | Accepted (P2) |
| D-020 | Program tests: Rust unit (policy math) + LiteSVM (real .so) + solana-test-validator (RPC) | Accepted (P2) |
| D-021 | Codama-generated kit client; consumers type-check against its .d.ts | Accepted (P2) |
| D-022 | Receipt created manually in `pay` (stable error, pre-funded address handling) | Accepted (P2) |
| D-023 | Agent signer is fee payer and receipt rent payer; backend holds no hot key | Accepted (P2/P3) |
| D-024 | Chain reads verify owner + discriminator before decoding; only RPC failures raise RpcUnavailableError | Accepted (P2) |
| D-025 | Mainnet refused by configuration | Accepted (P2) |
| D-026 | Two-phase signing: verify signatures against stored message bytes | Accepted (P3) |
| D-027 | Confirmation = observed status at required commitment + matching receipt; expiry by finalized height | Accepted (P3) |
| D-028 | Persist signed bytes before broadcast; only identical bytes re-broadcast | Accepted (P3) |
| D-029 | Security-analysis seam is a pass-through until Part 4 | Accepted (P3) |
| D-030 | All chain reads before persistence in prepare (outage ⇒ 503, nothing stored) | Accepted (P3) |
| D-031 | Signer and policy PDA frozen on the payment request | Accepted (P3, fix F3-01) |

### D-001 Modular monolith
Spec §5 prefers a modular monolith without Redis/Kafka/K8s. npm workspaces (npm 12 is installed;
avoids adding pnpm-specific tooling). `@fuse/shared` holds contracts reused by the SDK in Part 3
(amount codec, error codes, envelopes); it exports TypeScript source under a `source` export
condition for dev/test and compiled `dist` otherwise.

### D-002 TypeScript 6.0
TypeScript 7.0.2 is the npm `latest`, but typescript-eslint 8.74 declares `typescript <6.1.0`.
Linting is a mandatory Part 1 gate, so 6.0.3 is pinned. Revisit when typescript-eslint supports 7.

### D-003 Data layer
Drizzle schema is the single source for generated SQL; custom SQL migrations hold triggers.
`drizzle-kit push` is never used. postgres-js leaves NUMERIC/INT8 as strings (no float path).
Note: drizzle replaces date parsers on the postgres-js client it wraps; raw queries via the same
client return timestamps as strings (tests use a separate client for raw SQL).

### D-004 Authentication architecture
Spec §1.5 asks for one coherent system. The wallet *is* the identity, and Fuse also needs
proof-of-possession for wallet linking and agent keys. A single challenge mechanism with action
binding serves all three. Supabase Auth (which offers Web3 sign-in) was considered: it would add
a second identity system and external dependency for tests, while still requiring a custom
mechanism for agent-key proofs. Supabase remains usable as hosted PostgreSQL (`DATABASE_URL`).
Sessions are opaque random tokens (revocable server-side, no JWT key management), 12 h default TTL.

### D-005 Credentials
`fuse_ak_<12 [a-z0-9] prefix>_<base58(32 random bytes)>`, `fuse_sess_<base58(32 bytes)>`.
Distinctive prefixes enable secret scanning, log redaction and pre-lookup type rejection.
Storage: `HMAC-SHA256(pepper, domain ‖ 0x00 ‖ token)` with independent peppers per credential type
(config refuses equal peppers). 256-bit random secrets make slow password hashing pointless; the
keyed digest means a database leak alone cannot validate guesses. DB CHECKs reject non-hex values,
so plaintext can never be stored by mistake. Peppers ≥ 32 chars; placeholders rejected in production.

### D-006 Principals
User routes reject `fuse_ak_` and agent routes reject `fuse_sess_` with `WRONG_PRINCIPAL_TYPE`
before any database access. Agents can reach only agent endpoints (Part 1: `GET /agent/me`).

### D-007 Amounts
Matches SPL token u64. API/SDK/JSON: canonical decimal strings; DB: `NUMERIC(20,0)` + range
CHECK; memory: `bigint`; helpers in `@fuse/shared/amounts` mirror Rust `checked_add/sub`.

### D-008 Signer-key proof of possession
Without it, any tenant could register (squat) another party's agent key and block or confuse
attribution. With it, global uniqueness of agent keys is safe. Externally managed signers (KMS)
can sign a message. Association grants no on-chain authority. Re-binding replaces the key
(owner-only, audited with the previous key); on-chain delegation is unaffected (Part 2 semantics).

### D-009 Wallet / agent-key disjointness
If an agent key were also an owner wallet, a compromised agent would hold owner authority
(violates invariant 5). Enforced on sign-in, wallet linking and key binding, serialized per address
with `pg_advisory_xact_lock(hashtextextended(...))` because the rule spans two tables.

### D-010 Clock
Challenges, sessions and API key expiry compare against `Clock.now()`; tests use `ManualClock`.
Values are stored explicitly, not via `DEFAULT now()`, where expiry depends on them.

### D-011 404 for non-members
Avoids leaking existence of organizations, agents and keys across tenants. Members lacking a
permission get 403 with the missing permission named.

### D-012 Rate limiting
`@fastify/rate-limit` in-memory store, keyed by client IP: global limit plus stricter auth routes;
health/readiness exempt. Sufficient for a single instance; multi-instance deployments need a shared
store (PostgreSQL-backed store is the candidate, as Redis is out of scope). `TRUST_PROXY` must be
set behind a reverse proxy.

### D-013 Role semantics
Mirrors the guardian rule in spec §4.5: actions that reduce capability (disable agent, revoke key)
are open to operators; actions that grant or restore it (issue/rotate keys, re-enable agents, bind
signer keys, manage members, rename org) are owner-only.

### D-014 Replay protection and lifecycle (Accepted — see PROTOCOL.md §5)
Option A — `PaymentReceipt` PDA `["receipt", policy, payment_id]` created with `init` in `pay`:
duplicate `payment_id` fails on-chain; receipt existence lets reconciliation resolve UNKNOWN
outcomes authoritatively; costs rent (~0.0016 SOL per payment, paid by the fee payer).
Option B — monotonic nonce in the policy: no rent, but no durable per-payment evidence and nonce
assignment couples to backend sequencing. **Chosen: A**, with the receipt scoped to the VAULT
(`["receipt", vault, payment_id]`, refined from the per-policy draft) so key rotation cannot re-open a
logical payment. Policies and receipts are not closable in
the MVP; revocation is terminal per (vault, signer) so close/recreate cannot reset lifetime spend
or reuse payment ids. Final decision at Part 2.

### D-015 Solana client libraries
Part 1 uses only `@solana/addresses`, `@solana/keys`, `@solana/codecs-strings` (8.6.0, part of
`@solana/kit`) for address validation and Ed25519 verification via WebCrypto. Part 2 will evaluate
Codama-generated `@solana/kit` clients from the Anchor 1.2 IDL; `@anchor-lang/core` depends on
`@solana/web3.js` v1 and would introduce a second Solana library — only acceptable for tests, if at
all, with justification recorded here.

### D-016 Token program scope (Accepted)
SPL Token classic only. Token-2022 extensions (transfer fees, hooks, confidential transfers) change
"amount received" semantics and add CPI surface; deferred.

### D-017 Spending window (Accepted)
Fixed UTC day: `day_index = floor(unix_timestamp / 86400)` from the Clock sysvar; `spent_in_day`
resets when a payment observes a new day index. Documented as fixed, never as rolling.

### D-018 Test isolation
Per-file databases cloned from a migrated template give real-PostgreSQL isolation with parallel
files and no cross-test leakage, without mocking. Concurrent clone conflicts are retried.

### D-019 SBPF v0
Anchor CLI 1.2.0's `build` passes `--arch v3` by default (`anchor build --help`). The v3 ELF
(e_flags = 3) is rejected by LiteSVM 0.10's loader (`InvalidAccountData`), and SBPF v3 is not the
broadly deployed format. Verified: `--arch v0` builds load and execute in LiteSVM and on
solana-test-validator 3.1.10. `npm run program:build` always passes `--arch v0`. The anchor-lang
requirement string must stay `"1.2.0"` (anchor-cli 1.2.0 refuses `=1.2.2`); Cargo.lock pins 1.2.2.

### D-020 Program test environments
(1) `cargo test -p fuse --lib`: pure policy rules (boundaries, overflow, windows) on the host.
(2) LiteSVM (npm 1.6.2): executes the compiled `.so` and the real SPL Token program in-process with a
controllable Clock — used for every adversarial case. (3) solana-test-validator: real JSON-RPC,
websockets, concurrency between independently broadcast transactions, and demonstrations.

### D-021 Generated client
Codama renders from `packages/program-client/idl/fuse.json` with `.js` import extensions and no nested
package.json. The generated code is not compatible with `exactOptionalPropertyTypes`, so only that
package relaxes the flag; its `exports` list `types` (dist .d.ts) before `source`, so strict consumers
type-check against declarations, while tsx/vitest load source.

### D-022 Manual receipt creation
`init` would surface a generic system-program error for duplicates. Manual creation returns
`PaymentAlreadyProcessed` (6027) and tops up/allocates/assigns a pre-funded address.

### D-023 Fee and rent payer
The Fuse-built `pay` transaction uses the agent signer as fee payer and receipt payer. The backend
therefore needs no hot wallet and cannot be drained of SOL by agents. Agents must hold SOL (≈ 0.0021 SOL
per payment including rent). A relayer remains possible on-chain (`payer` is separate) but is deferred.

### D-024 Typed chain reads
Owner program and Anchor discriminator are verified before decoding; mismatches return null. This
was a fix for internal finding F2-01 (type confusion reported as RPC outage).

### D-025 No mainnet
`SOLANA_CLUSTER=mainnet` fails configuration validation in every environment.

### D-026 – D-031 (Part 3)
Normative detail in docs/TRANSACTIONS.md. Rationale in brief: clients must not be able to alter what
was validated (D-026); a transaction outcome is a fact observed on-chain, never inferred, and a
blockhash is only dead when no fork can include it (D-027); a crash at any point must leave enough
persisted state to finish without paying twice (D-028); Part 3 must not claim AI analysis (D-029);
partial state after an RPC failure would force cleanup and invite double processing (D-030); a key
rebinding must not strand in-flight payments (D-031).

### D-032 Security engine placement (Part 4)
The engine runs inside `PaymentService.evaluate`, after deterministic policy checks and before any
transaction is built. It can only add refusals. Rationale: a single choke point that every API
payment passes, no change to the state machine, and an explicit, honest boundary — it does not
bind direct submissions.

### D-033 AI provider
Claude via the official `@anthropic-ai/sdk` (pinned 1.14.0) behind a provider-independent
interface; default model `claude-opus-5-5`, effort `low` for latency, JSON-schema constrained
output, no tools, local strict re-validation. No other provider is integrated (none was in use in
the project). Server-side model fallbacks are not configured: a refusal is treated as an invalid
analysis (fail closed in required mode) rather than silently re-routed.

### D-034 Default mode and heuristic blocking
Default mode `advisory`; deterministic heuristics of severity ≥ `high` block in every mode
(configurable, including `off`). Rationale: without credentials the AI is `not_configured`, and the
deterministic scanner still provides a working first layer; `required` must be an explicit owner
choice because it blocks all payments when the provider is down.

### D-035 Risk score bands
Integer 0–100, ordinal, not a probability. LOW 0–29, MEDIUM 30–59, HIGH 60–89, CRITICAL 90–100 —
chosen so the specification's example (`HIGH`, 85) validates.

### D-036 Incident dedup
One open incident per `(organization, dedup_key)` (partial unique index); repeats increment
`occurrence_count`. Rationale: flood resistance without dropping evidence of recurrence.

### D-037 Research provenance
External content enters the engine only via server-recorded `research_documents` (or explicitly
labelled agent-supplied content). Fixtures are a first-class, labelled provenance so demonstrations
never pass as live retrieval.

### D-038 Activity feed by polling
Audit events are the feed source (stable ids, tenant-scoped, transactional with the change). A ~2 s
settle delay and millisecond-precision cursors avoid skipped/repeated events. No SSE/WebSocket
infrastructure.

### D-039 Indexer by signatures, not program-account scans
`getSignaturesForAddress(vault)` pages with a persisted cursor and backfill pointer bound work per
tick; `getProgramAccounts` would be an unbounded read as receipts grow.

### D-040 Guardian deferred; webhooks deferred
A guardian requires a program change (new role and instruction) that could not be built and
adversarially tested in this stage without reopening the Part 2 surface; containment uses the owner
wallet. Webhooks are optional in the specification; the polling feed covers the events.

### D-041 Timeout budget
`AI_TIMEOUT_MS` default 10 s < SDK request timeout default 30 s (raised from 15 s), so a hung
provider produces a fail-closed BLOCKED response instead of a client timeout (found by the Part 4
demonstration, F4-03).

## Environment versions recorded at Part 1

Node 24.19.0, npm 12.0.2, PostgreSQL 16.15 (Homebrew), rustc 1.98.1, cargo 1.98.1,
solana-cli 3.1.10 (Agave), cargo-build-sbf 3.1.10 / platform-tools v1.52 (rustc 1.89.0),
anchor-cli 1.2.0 (avm 1.1.2), Docker not installed.
Part 2 additions: anchor-lang/anchor-spl 1.2.2 (crates), litesvm 1.6.2 (npm), @solana/kit 8.6.0,
@solana/sysvars 8.6.0, @solana-program/token 0.18.0, @solana-program/system 0.16.0, codama 1.11.0,
@codama/nodes-from-anchor 1.5.6, @codama/renderers-js 2.9.1, solana-test-validator 3.1.10. Key packages: fastify 5.12.8, zod 4.6.7,
fastify-type-provider-zod 7.0.0, drizzle-orm 0.45.4, drizzle-kit 0.31.11, postgres 4.1.1,
pino 10.4.0, @solana/* 8.6.0, vitest 5.1.2, eslint 10.15.0, typescript-eslint 8.74.0, typescript 6.0.3.
Part 4 additions: @anthropic-ai/sdk 1.14.0 (exact).
