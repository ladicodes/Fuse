# Fuse — Threat Model

> Covers the whole system. Controls marked **[P1]**/**[P2]** are implemented and tested; others are
> the required design for the stage indicated. Part 2 internal review findings: evidence/PART_2_REPORT.md §3.

## 1. Assets

1. Tokens held in Fuse vaults (primary asset).
2. Spending authority: on-chain policies (limits, allowlists, validity, status).
3. Credentials: user sessions, agent API keys, peppers, (P3) backend fee-payer key.
4. Tenant data: organizations, agents, audit history, transaction history.
5. Integrity of reported state: transaction outcomes, balances, incidents.

## 2. Trust assumptions

| Assumed trustworthy | Not trusted |
|---|---|
| Vault owner's signing key and wallet | Agent prompts and LLM reasoning |
| Solana consensus and the SPL Token program | External content consumed by agents |
| The deployed Fuse program code (as audited/tested by us — **not externally audited**) | Agent API requests and payment parameters |
| The operator's infrastructure secrets (peppers, DB credentials) | Delegated agent signing keys (assume stolen) |
| PostgreSQL integrity (for identity/tenancy, not for funds) | Recipient accounts and their owners |
| | Request timing / concurrency / replays |
| | Any browser origin other than the configured frontend |
| | RPC responses beyond their cryptographic content (P3) |

## 3. Attacker capabilities (explicitly assumed)

The attacker controls: agent prompts; external content an agent reads; arbitrary agent API
requests (with a valid API key); the delegated agent signing key; payment parameters; recipient
accounts; and request timing. The attacker may call the Solana program directly, bypassing Fuse.

## 4. What Fuse protects — and what it does not

**Protects (by on-chain enforcement, P2):** an attacker holding the agent key and API key cannot
exceed per-transaction, daily or lifetime limits; pay a non-allowlisted recipient; pay before
`valid_from` or after `valid_until`; pay while the vault or agent is paused or after revocation;
use another mint or token program; settle the same `payment_id` twice; modify its own policy; or
withdraw/change ownership. These hold even if the backend is bypassed or compromised.

**Does not protect:**
- Spending **within** the granted policy. A stolen agent key can spend up to the remaining limits
  to allowlisted recipients (or anyone, in owner-enabled unrestricted mode). Policy design is the
  owner's responsibility; Fuse bounds the blast radius, it does not make it zero.
- Allowlisted recipients that are themselves malicious or compromised.
- A compromised owner wallet (out of scope by assumption).
- Bugs in the Fuse program (mitigated by adversarial and mutation tests; no external audit yet).
- A malicious or compromised **program upgrade authority**, which can replace the program (PROTOCOL.md §9).
- Payments that land on-chain before a revocation transaction executes (ordering race, PROTOCOL.md §7).
- AI-based detection is **heuristic**: it may miss prompt injection, and a backend BLOCK cannot
  stop an agent that signs and submits a policy-compliant payment directly to the program.
- API key revocation stops API access only; it does **not** revoke on-chain delegation. On-chain
  revocation requires an owner-signed `revoke_agent` (P2/P3).
- Availability (DoS against API/RPC) beyond basic rate limiting.

## 5. Threats and controls

### 5.1 Wallet authentication [P1 — implemented]

| Threat | Control | Test evidence |
|---|---|---|
| Replay of a captured signature | Challenge consumed atomically before verification; single use even on failure | `auth.test.ts` replay, concurrent replay (8 parallel → 1 session) |
| Use after expiry | Server-side expiry from app clock (TTL ≤ 15 min, DB CHECK) | expired / exactly-at-expiry tests |
| Signature by another key / tampered message | Ed25519 verification over the server-stored message only | wrong key, modified message, nonce-swap tests |
| Cross-site relay (phishing clone) | Message binds `domain`, `URI`, chain id; verifier re-checks domain/cluster; SIWS-aware wallets warn on origin mismatch | cross-domain challenge rejected |
| Cross-action reuse | Action stored and bound; endpoint supplies expected action | link challenge cannot sign in; agent-A challenge cannot bind agent B |
| Completing another user's challenge | `user_id` bound to challenge; must match session | `CHALLENGE_PRINCIPAL_MISMATCH` test |
| Signing as a PDA | Off-curve addresses rejected | PDA rejection tests |
| Challenge flooding | Per-IP auth rate limit; bounded TTL | rate-limit test. *Gap:* expired rows are not yet purged (P3 worker) |
| Stale token blocking sign-in | Sign-in never evaluates credentials | regression test |

### 5.2 Sessions and API keys [P1 — implemented]

| Threat | Control |
|---|---|
| DB leak exposes usable credentials | Only keyed HMAC-SHA256 digests stored (separate peppers per credential type, domain-separated); DB CHECKs forbid non-digest values |
| Online guessing | 256-bit secrets; uniform `INVALID_CREDENTIALS`; constant-time digest comparison; dummy comparison for unknown prefixes |
| Credential confusion | Distinct prefixes; user routes reject `fuse_ak_`, agent routes reject `fuse_sess_` before lookup |
| Compromised agent escalates | Agent principals cannot reach any administrative endpoint (tested for 7 endpoints) |
| Key leak via logs | Credentials only accepted in `Authorization`; request serializer logs no headers/bodies; three redaction layers; end-to-end log scan test including secrets in query strings |
| Key leak via responses | Secret returned only in create/rotate response with `Cache-Control: no-store`; response schemas are allow-lists (digest can never serialize) |
| Rotation forks / races | One successor per key (UNIQUE + explicit check under row lock); concurrent-rotation test → exactly one 201 |
| Unbounded key issuance | Active-key cap per agent enforced under agent row lock; concurrent-creation test |
| Stale access after incident | Revocation immediate and idempotent; disabling an agent blocks all its keys; operators can contain, only owners restore |

### 5.3 Tenancy and roles [P1 — implemented]

| Threat | Control |
|---|---|
| Cross-organization access | Every org-scoped query is gated by membership; non-members get 404; tested across get/patch/list/keys/signer-key |
| API key pointing at another tenant's agent | Composite FK (agent_id, organization_id) |
| Privilege escalation by operator | Permission matrix (owner-only grant/restore); self-promotion test |
| Lockout via last-owner removal / concurrent demotion | Org row lock serializes membership changes; LAST_OWNER guard; concurrent test keeps exactly one owner |
| Role change between challenge and completion | Signer-key binding re-authorizes at verify time under lock |
| **Agent key equals a human wallet** (agent would hold owner authority) | Human wallets and agent signer keys are disjoint, enforced under a per-address advisory lock across both tables; an agent key also cannot sign in as a user |
| Signer-key squatting by another tenant | Binding requires proof of possession by the key itself |

### 5.4 On-chain protocol [P2 — implemented; see PROTOCOL.md §8 for the invariant→test map]

Signer validation; account owner/PDA/bump validation; mint and token-program validation;
recipient token-account mint and **authority** validation; vault↔policy and agent↔policy binding
(PDA seeds); account-substitution tests; checked arithmetic everywhere; safe `init` (no
re-initialization); receipt PDA for duplicate/replay protection; owner-only policy updates that
cannot touch counters; terminal revocation; no closure of policies/receipts; no arbitrary CPI;
only SPL Token classic. Every adversarial case in spec §2.7 gets an actual-execution test that
asserts balances and counters unchanged on rejection.

### 5.5 Transaction orchestration [P3 — implemented; see TRANSACTIONS.md and PART_3_REPORT §3]

Intent hash binding and decoded-message validation (no substituted amount, recipient, mint,
accounts or extra instructions); idempotency keys unique per agent; no blind retries of UNKNOWN;
reconciliation via signature status and receipt PDA existence; never report CONFIRMED before the
configured commitment; failed transactions never decrement allowances (guaranteed on-chain).

### 5.6 AI security engine [P4 — implemented; see SECURITY_ENGINE.md]

- **Bypass statement:** an attacker holding the agent's delegated signer key can bypass backend
  AI and heuristic analysis entirely by submitting directly to the program, and remains subject to
  the on-chain policy. AI-based blocking is not cryptographically enforced (demonstrated in
  `demo:agentic-threat` step 5 and `tests/e2e/security.e2e.test.ts`).
- External content is data; the analyzer receives no secrets and no tools; output is strictly
  schema-validated; timeout/outage/invalid → fail closed in `required` mode (tested); the model
  cannot change policies, sign or approve what deterministic rules reject (tested: AI `ALLOW`
  does not unblock a policy violation or a high-severity scanner signal).
- Prompt injection against the analyzer: delimiter neutralization + the structural rule that
  AI output can only add refusals. Pattern scanning is heuristic and bypassable; not
  statistically validated.
- Mode downgrade by agents: impossible through the API (owner-only settings; strict bodies).
- Incident flooding: dedup per open incident; bounded, redacted evidence.

### 5.7 URL fetching [P4 — implemented]; webhooks [deferred]

Research URLs: https only, no credentials, port 443, no IP literals or internal names, DNS must
resolve to public addresses only (private, loopback, link-local/metadata, CGNAT, reserved and
mapped IPv6 blocked), size and time limits, provenance recorded by the server. Residual: the
fetch is performed by Firecrawl, whose resolver Fuse does not control. Webhooks were not built.

## 6. Off-chain status vs on-chain authority

| Control | Effect | Scope |
|---|---|---|
| Revoke API key | Agent can no longer call the Fuse API with that key | Off-chain only |
| Disable agent (`status=disabled`) | All the agent's API keys stop working | Off-chain only |
| Pause agent / revoke agent (P2) | Program rejects the agent's payments | **On-chain** |
| Pause vault (P2) | Program rejects all agent payments from the vault | **On-chain** |
| Emergency stop (P4) | Disables API access now; PREPARES on-chain pause/revoke for the owner to sign | Off-chain now; on-chain only after confirmation |
| Security mode / AI block (P4) | Fuse refuses to prepare the payment | Off-chain only (bypassable with the signer key) |

The UI, API and SDK must never present an off-chain control as an on-chain one.

## 7. Residual risks (Part 1)

- In-memory rate-limit store: limits are per process; multiple instances need a shared store.
- Behind a proxy, `TRUST_PROXY` must be enabled or all clients share one rate-limit bucket.
- Expired challenges and sessions are purged by the worker after 7 days (Part 4); challenges
  that prove a linked wallet are retained as evidence.
- Peppers can be rotated: the previous pepper is accepted for verification via
  `*_PEPPER_PREVIOUS` until old sessions expire and old keys are rotated (Part 4).
- API keys survive removal of the member who created them (by design: keys belong to agents);
  owners should rotate keys whose secret a departing member saw.
- `x-request-id` values supplied by clients are trusted for correlation if well-formed.
- No external security audit.
