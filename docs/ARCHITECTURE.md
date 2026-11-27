# Fuse — Architecture

> Status: Part 1 implemented. Sections marked **[Planned: Part N]** are binding design contracts
> for later stages; they will be refined (and any change recorded in `DECISIONS.md`) when that
> stage is authorized. Nothing marked planned exists in code yet.

## 1. What Fuse is

Fuse is a programmable financial firewall for autonomous AI agents on Solana. Owners deposit SPL
tokens into program-controlled vaults and delegate **narrowly bounded** spending authority to
agent signer keys. The Solana program — not the backend, not the AI — is the authority that
decides whether a payment may move funds.

> **AI can propose financial actions, but it cannot override financial authority.**

## 2. Trust layers

```text
                 ┌────────────────────────────────────────────────────────────┐
 untrusted  ───► │ Agent (LLM, prompts, external content, agent API key,       │
                 │ delegated signer key)                                       │
                 └───────────────┬────────────────────────────────────────────┘
                                 │ HTTPS + API key            ▲ may bypass API entirely
                                 ▼                            │ (direct program call)
 advisory   ───► ┌───────────────────────────────┐            │
                 │ Fuse backend (this repo)      │            │
                 │  auth · orchestration ·       │            │
                 │  prechecks · simulation ·     │            │
                 │  AI security analysis [P4] ·  │            │
                 │  indexing · reconciliation    │            │
                 └───────────────┬───────────────┘            │
                                 │ transactions               │
                                 ▼                            │
 authoritative ► ┌──────────────────────────────────────────────┴──────────┐
                 │ Fuse Solana program [P2]: vault PDA, policy PDA,         │
                 │ checked counters, allowlists, receipts, pause/revoke     │
                 └─────────────────────────────────────────────────────────┘
```

| Layer | Role | Can it move funds? |
|---|---|---|
| Solana program | Enforces every financial rule on every payment, however submitted | Only when all on-chain checks pass |
| Vault owner wallet (human) | Creates vaults, deposits, withdraws, sets policy, pauses, revokes | Yes (owner authority) — key never touches Fuse servers |
| Backend | Authenticates callers, prepares/simulates/submits transactions, indexes, reconciles | **No.** Holds no owner key and no vault authority |
| AI security engine [P4] | Contextual risk analysis; can recommend BLOCK | **No.** Can only cause the backend to refuse to *help*; cannot approve anything the program rejects |
| PostgreSQL | Identity, tenancy, credentials, audit, cached chain state | **No.** Never authoritative for balances or permissions |

## 3. Repository layout (actual)

```text
apps/api/                 Fastify modular monolith (TypeScript, strict, ESM)
  src/config/             environment validation → typed AppConfig
  src/db/                 Drizzle schema, client, migrator, seed
  src/plugins/            error handling, security (helmet/CORS/rate limit), OpenAPI, auth guards
  src/modules/
    auth/                 wallet challenges (SIWS), sessions, signature verification, principals
    organizations/        organizations, memberships, permission matrix
    agents/               agent registry, signer-key binding routes, agent self endpoint
    api-keys/             agent API credential lifecycle
    audit/                append-only audit log
    health/               liveness / readiness
  src/shared/             errors, crypto, credentials, redaction, clock, pagination, schemas, views
  tests/unit/             no-database tests (incl. real-outage HTTP tests)
  tests/integration/      real PostgreSQL tests (per-file isolated databases)
packages/shared/          cross-boundary contracts: amounts (u64 base units), error codes, envelopes
database/migrations/      forward-only SQL migrations (drizzle-kit generated + custom)
docs/                     specification, architecture, threat model, contracts, tracking
.github/workflows/        CI (authored, not yet executed)
```

Planned additions (created only when the stage needs them — no placeholders now):
`programs/fuse/` [P2], `apps/api/src/blockchain/` [P2], `apps/api/src/workers/` [P3],
`packages/sdk/` [P3], `packages/security-engine/` [P4], `tests/e2e/`, `scripts/` [P3–P5].

## 4. Module dependencies

```text
routes ──► services ──► db (Drizzle/postgres-js)
   │          │
   │          ├──► audit.recordAudit (same transaction as the change it records)
   │          └──► organizations.requireOrganizationPermission (tenancy + RBAC gate)
   └──► plugins/authentication (principal resolution)

auth.service ──► organizations.permissions   (signer-key binding is an owner action)
api-keys.service ──► agents.loadAuthorizedAgent
shared/* ◄── everything;  @fuse/shared ◄── api (and SDK in P3)
```

Rules: services never import routes; modules talk through exported service functions, not each
other's tables, except the explicitly shared gates above. Every write that changes security state
records its audit event inside the same database transaction.

## 5. Database

### 5.1 Conventions

- PostgreSQL 16 (local Homebrew/Docker or Supabase hosted Postgres via `DATABASE_URL`).
- UUIDv4 primary keys (`gen_random_uuid()`); `timestamptz` for every timestamp, sessions run in UTC.
- Expiry-relevant timestamps (`issued_at`, `expires_at`, `created_at` of sessions/keys) are written
  from the injectable application clock, so expiry is deterministic and testable.
- Integrity lives in the database: FKs, UNIQUE, CHECK, partial unique indexes, triggers.
- **Financial amounts** (from P2): `NUMERIC(20,0)` with `CHECK (x >= 0 AND x <= 18446744073709551615)`;
  never float. postgres-js returns NUMERIC as string; the API carries canonical decimal strings;
  in memory they are `bigint` (`@fuse/shared/amounts`).
- Forward-only migrations in `database/migrations`, generated from `apps/api/src/db/schema.ts` by
  drizzle-kit plus hand-written custom migrations (triggers). Applied with `npm run db:migrate`;
  `/ready` fails until every shipped migration is applied.

### 5.2 Part 1 tables (implemented — migrations 0000, 0001)

| Table | Purpose | Key constraints |
|---|---|---|
| `users` | Human principal | display name length |
| `user_wallets` | Verified wallet associations | `address` globally UNIQUE; one primary per user (partial unique); FK + UNIQUE to the consumed `wallet_challenges` row that proved ownership |
| `wallet_challenges` | Signed-message challenges | nonce UNIQUE + format; expiry ≤ 15 min after issue; `action ∈ {sign_in, link_wallet, associate_agent_key}`; CHECK binds action ↔ (user_id, agent_id) presence; message ≤ 2048 chars |
| `user_sessions` | Opaque bearer sessions | `token_digest` UNIQUE, must be 64-hex (a plaintext token cannot be stored); expiry > creation |
| `organizations` | Tenant | name length; deletion RESTRICTed while agents exist |
| `organization_memberships` | User ↔ org with role | PK (org, user); `role ∈ {owner, operator}` |
| `agents` | Agent registry | name UNIQUE per org case-insensitively; `public_key` globally UNIQUE + base58 format; key ⇔ verified-at consistency; `status ∈ {active, disabled}`; metadata object ≤ 8 KiB; UNIQUE (id, organization_id) for composite FKs |
| `agent_api_keys` | Agent credentials | composite FK (agent_id, organization_id) → agents (key cannot point at another tenant's agent); prefix/digest UNIQUE + format; revocation fields consistent; `rotated_from_key_id` UNIQUE (one successor per key) |
| `audit_events` | Append-only audit log | UPDATE/DELETE rejected by trigger; action format `a.b`; metadata object ≤ 16 KiB |

Triggers: `fuse_set_updated_at` (ignores pure activity heartbeats such as `last_observed_at`),
`fuse_reject_audit_mutation`. Production must not grant `TRUNCATE` on `audit_events` to the app role.

### 5.3 Planned tables

| Table | Stage | Notes |
|---|---|---|
| `vaults` | P2/P3 | Reference to on-chain vault: cluster, program id, vault PDA (UNIQUE), owner wallet, vault index, mint, token account, `last_synced_slot`. A **cache**; reads for decisions go to chain. |
| `policy_snapshots` | P2/P3 | Append-only observations of on-chain policy accounts (policy PDA, policy version, limits as NUMERIC strings, counters, observed slot). Never used as authority. |
| `admin_transactions` | P3 | Owner-prepared transactions (kind, message hash, signature, status). A policy change is reported effective only after confirmation. |
| `transaction_requests` | P3 | Logical payment: org, agent, vault, recipient, mint, `amount NUMERIC(20,0)`, purpose, metadata, `idempotency_key` UNIQUE per agent, intent hash, payment id, state, failure class. |
| `transaction_attempts` | P3 | Each signed message: message hash, signature UNIQUE, blockhash + last valid block height, submitted at, outcome. |
| `transaction_confirmations` | P3 | Slot, commitment, error, observed at; idempotent upsert by signature. |
| `security_incidents` | P4 | Severity, reason codes, evidence, detection source (`deterministic` / `ai` / `chain` / `simulated`), status. |
| `webhook_endpoints`, `webhook_deliveries` | P4 (optional) | HMAC secret (encrypted), bounded retries, delivery state. |

## 6. Authentication and authorization

### 6.1 Users: wallet sign-in (implemented)

One coherent mechanism: **Sign-In-With-Solana style signed messages → opaque session tokens.**

1. `POST /api/v1/auth/wallet/challenge {address, action}` — server generates nonce + id, builds the
   message (domain, address, statement, URI, version, chain id, nonce, issued-at, expiration,
   request id, `urn:fuse:*` resources), stores the exact text, returns it.
2. Wallet signs the UTF-8 bytes (`signMessage`).
3. `POST /api/v1/auth/wallet/verify {challengeId, signature}` — server **atomically consumes** the
   challenge (`UPDATE … WHERE consumed_at IS NULL RETURNING`, committed on its own), then checks
   action, expiry, bound principal, domain/cluster, and the Ed25519 signature against the stored
   message. Any failure leaves the challenge consumed (single use).
4. Sign-in creates the user on first use (with the wallet as verified primary) and issues
   `fuse_sess_<base58(32B)>`. Only `HMAC-SHA256(SESSION_TOKEN_PEPPER, token)` is stored.

The same challenge machinery proves possession for `link_wallet` (additional wallets) and
`associate_agent_key` (agent signer keys). Supabase Auth was considered and not used (D-004).

### 6.2 Agents: API keys (implemented)

`fuse_ak_<prefix12>_<base58(32B)>`. Lookup by public prefix; constant-time comparison of
`HMAC-SHA256(API_KEY_PEPPER, key)`. Specific failure reasons (revoked/expired/agent disabled) are
returned only after the secret has been proven. Rotation creates exactly one successor and retires
the old key immediately or after a ≤ 24 h grace period. **An API key authenticates an agent to the
API; it never authorizes an on-chain transfer.** From Part 3 a payment additionally requires the
agent's delegated Ed25519 signature and passes the program's checks.

### 6.3 Principals and roles

Two principal types, never interchangeable (prefix-checked before any lookup):

| Principal | Credential | Can do |
|---|---|---|
| `user` | `fuse_sess_…` | Everything below, subject to role |
| `agent` | `fuse_ak_…` | Act as itself only (`GET /api/v1/agent/me`; payments in P3). Cannot manage keys, agents, orgs. |

| Permission | owner | operator |
|---|---|---|
| organization:read, members:read, agents:read, api_keys:read, audit:read | ✓ | ✓ |
| agents:create, agents:update, agents:disable, api_keys:revoke | ✓ | ✓ |
| organization:update, members:manage, agents:enable, agents:bind_signer_key, api_keys:issue | ✓ | ✗ |

Principle: operators may **contain** (disable, revoke); only owners may **grant or restore**
capability. Tenancy: non-members get `404` for every org-scoped resource (no existence oracle).
Org roles grant **no on-chain authority**; on-chain authority belongs to the vault owner wallet.

## 7. On-chain account structure [Implemented: Part 2 — normative spec in PROTOCOL.md]

> The design below was implemented with one refinement: receipts are vault-scoped
> (`["receipt", vault, payment_id]`) rather than policy-scoped. PROTOCOL.md is authoritative.

Single Anchor program `fuse`. No global admin key with power over funds (no "upgrade-authority
can withdraw" path in program logic). Supported token program: SPL Token (classic) only;
Token-2022 deferred (transfer hooks / fees change the semantics of "amount received").

| Account | Seeds | Key fields |
|---|---|---|
| `Vault` | `["vault", owner, vault_index: u64 LE]` | version, bump, owner, vault_index, mint, token_account, token_account_bump, status (Active/Paused), created_at, delegation_count |
| Vault token account | `["vault_tokens", vault]` (authority = `Vault` PDA) | SPL token account for `mint` |
| `AgentPolicy` | `["policy", vault, agent_signer]` | version, bump, vault, agent_signer, status (Active/Paused/Revoked), policy_version u32, max_per_tx u64, daily_limit u64, lifetime_limit u64, valid_from i64, valid_until i64, recipient_mode (Allowlist/Unrestricted), allowlist [Pubkey; ≤ 10] (token-account **authorities**), day_index i64, spent_in_day u64, lifetime_spent u64, payment_count u64 |
| `PaymentReceipt` | `["receipt", policy, payment_id: [u8; 32]]` | version, bump, policy, payment_id, amount, recipient_authority, slot, unix_timestamp |

Instruction set (planned): `create_vault`, `deposit`, `withdraw` (owner), `delegate_agent`
(creates policy), `update_policy` (owner; cannot touch counters), `pay` (agent signer),
`pause_vault`/`resume_vault`, `pause_agent`/`resume_agent`, `revoke_agent` (terminal).

`pay` validates, in order: account relationships and PDAs; agent signature equals
`policy.agent_signer`; vault Active; policy Active; `valid_from ≤ now < valid_until` (Clock);
mint and token program; recipient token account mint and **authority**; allowlist; amount > 0 and
≤ max_per_tx; daily window (`day_index = floor(unix_timestamp / 86400)`, a **fixed UTC day**, not
rolling 24 h) with checked addition; lifetime with checked addition; `PaymentReceipt` init (fails
if `payment_id` reused → duplicate protection); vault balance. Then CPI transfer and counter
updates in the same instruction (atomic; any failure reverts all state).

Concurrency: every `pay` writes the policy account, so Solana's account write-locks serialize
payments per policy; concurrent transactions cannot jointly exceed limits.

Lifecycle: revocation is terminal for the (vault, agent_signer) pair; policies and receipts are
not closable in the MVP, so close-and-recreate cannot reset `lifetime_spent` or reuse a
`payment_id`. Re-authorizing an agent requires a new signer key (new policy PDA). Rationale and
the alternative (monotonic nonce) are in D-014.

## 8. Transaction lifecycle [Implemented: Part 3 — normative spec in TRANSACTIONS.md]

States: `REQUESTED → VALIDATING → (BLOCKED | AWAITING_SIGNATURE) → SUBMITTED → (CONFIRMED | FAILED | EXPIRED | UNKNOWN)`;
`UNKNOWN → (CONFIRMED | FAILED | EXPIRED)` only via reconciliation.

| Failure class | Meaning | Retry policy |
|---|---|---|
| backend_rejection | Deterministic precheck/security block; nothing signed | New request only |
| simulation_rejection | Simulation shows program error | New request only |
| onchain_failure | Landed and failed (counters unchanged by construction) | New request only |
| rpc_failure | Never reached the cluster (provably) | Re-submit same signed tx |
| blockhash_expired | Last valid block height passed without landing | Rebuild with same `payment_id` (receipt prevents double settlement) |
| unknown | Outcome not determinable yet | **Never blind-retry**; reconcile via signature status and receipt PDA |

Intent binding: the backend computes an intent hash over (vault, policy, recipient authority,
mint, amount, payment_id, program id) and only co-signs/submits a message whose decoded
instructions match it exactly (no extra instructions, no substituted accounts). Simulation is
advisory; the program decides. `payment_id = SHA-256("fuse:payment:v1" ‖ agent_id ‖ idempotency_key)`.

## 9. SDK interface [Implemented: Part 3 — packages/sdk; signer interface is `{ publicKey, signMessage }`]

```ts
interface FuseSigner { publicKey: string; signMessage(message: Uint8Array): Promise<Uint8Array> } // external/KMS
const fuse = new FuseClient({ apiKey, baseUrl, signer });
fuse.validate(req)            // deterministic prechecks, no signature
fuse.pay(req)                 // prepare → sign externally → submit → returns PaymentResult
fuse.getPayment(id) / fuse.waitForConfirmation(id, { timeoutMs })
fuse.getPolicy(vaultId) / fuse.getAllowance(vaultId)
// PaymentResult.status: "blocked" | "pending" | "confirmed" | "failed" | "unknown"; amounts are strings.
```

## 10. Security engine [Planned: Part 4]

Deterministic rules (stable reason codes, guaranteed violations vs heuristics) run first; an
LLM analysis behind a provider-independent interface returns schema-validated JSON. Modes:
`deterministic_only`, `advisory` (continue if deterministic checks pass; record unavailability),
`required` (fail closed). The AI never holds keys or secrets and can only make the backend refuse
to assist; the program remains authoritative — and backend blocking cannot stop an agent that
signs and submits a policy-compliant payment directly.

## 11. Operational foundation (implemented)

Structured JSON logs (pino) with layered redaction; request ids (`x-request-id`, inbound honoured
only if well-formed); centralized error envelope with stable codes, no stack traces in any
response; Zod validation of params/query/body and allow-list response serialization; helmet;
CORS allow-list (no credentials); per-IP global and auth-route rate limits; 64 KiB default body
limit; JSON-only content type (415 otherwise); `/health` (liveness) and `/ready` (DB + migrations);
OpenAPI 3.1 at `/docs/json` (UI at `/docs`, off in production by default); graceful shutdown.

## 12. Hackathon priorities and deferred functionality

Mandatory path: P2 program (vault, delegation, limits, allowlist, revocation, receipts) and the
direct-bypass demonstration are the core proof. Deferred unless authorized: Token-2022, multiple
mints per vault, rolling windows, guardian circuit breakers (P4 optional), webhooks (P4 optional),
x402, org invitations for users who never signed in, wallet unlinking, session listing/revocation
UI, distributed rate-limit store, pepper rotation, Docker images (no Docker available locally).
