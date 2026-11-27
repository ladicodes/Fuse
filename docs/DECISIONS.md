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
| D-014 | On-chain replay protection via PaymentReceipt PDA; terminal revocation | Proposed (P2) |
| D-015 | Solana client library: @solana/kit family | Accepted for P1 use; P2 to confirm |
| D-016 | SPL Token classic only; Token-2022 deferred | Proposed (P2) |
| D-017 | Fixed UTC day spending window | Proposed (P2) |
| D-018 | Test isolation via per-file template-cloned databases | Accepted (P1) |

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

### D-014 (Proposed) Replay protection and lifecycle
Option A — `PaymentReceipt` PDA `["receipt", policy, payment_id]` created with `init` in `pay`:
duplicate `payment_id` fails on-chain; receipt existence lets reconciliation resolve UNKNOWN
outcomes authoritatively; costs rent (~0.0016 SOL per payment, paid by the fee payer).
Option B — monotonic nonce in the policy: no rent, but no durable per-payment evidence and nonce
assignment couples to backend sequencing. **Proposed: A.** Policies and receipts are not closable in
the MVP; revocation is terminal per (vault, signer) so close/recreate cannot reset lifetime spend
or reuse payment ids. Final decision at Part 2.

### D-015 Solana client libraries
Part 1 uses only `@solana/addresses`, `@solana/keys`, `@solana/codecs-strings` (8.6.0, part of
`@solana/kit`) for address validation and Ed25519 verification via WebCrypto. Part 2 will evaluate
Codama-generated `@solana/kit` clients from the Anchor 1.2 IDL; `@anchor-lang/core` depends on
`@solana/web3.js` v1 and would introduce a second Solana library — only acceptable for tests, if at
all, with justification recorded here.

### D-016 (Proposed) Token program scope
SPL Token classic only. Token-2022 extensions (transfer fees, hooks, confidential transfers) change
"amount received" semantics and add CPI surface; deferred.

### D-017 (Proposed) Spending window
Fixed UTC day: `day_index = floor(unix_timestamp / 86400)` from the Clock sysvar; `spent_in_day`
resets when a payment observes a new day index. Documented as fixed, never as rolling.

### D-018 Test isolation
Per-file databases cloned from a migrated template give real-PostgreSQL isolation with parallel
files and no cross-test leakage, without mocking. Concurrent clone conflicts are retried.

## Environment versions recorded at Part 1

Node 24.19.0, npm 12.0.2, PostgreSQL 16.15 (Homebrew), rustc 1.98.1, cargo 1.98.1,
solana-cli 3.1.10 (Agave), cargo-build-sbf 3.1.10 / platform-tools v1.52 (rustc 1.89.0),
anchor-cli 1.2.0 (avm 1.1.2), Docker not installed. Key packages: fastify 5.12.8, zod 4.6.7,
fastify-type-provider-zod 7.0.0, drizzle-orm 0.45.4, drizzle-kit 0.31.11, postgres 4.1.1,
pino 10.4.0, @solana/* 8.6.0, vitest 5.1.2, eslint 10.15.0, typescript-eslint 8.74.0, typescript 6.0.3.
