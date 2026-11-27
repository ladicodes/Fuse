# Fuse — On-Chain Protocol Specification

> Program `fuse`, ID `2D9rrDUKRz2wUQ6dCmQbvW4hVQ2Ye9c2XvU8QCJSg1n9` (local/test key; see §9).
> Source `programs/fuse`. Anchor 1.2.2, SBPF v0, classic SPL Token only. Implemented in Part 2.
> This document is normative: tests in `tests/program`, `tests/chain` and `programs/fuse/src/policy.rs`
> are mapped to each invariant in §8.

## 1. Accounts

| Account | PDA seeds | Size | Owner | Closable |
|---|---|---|---|---|
| `Vault` | `["vault", owner, vault_id u64 LE]` | 8 + `Vault::INIT_SPACE` | Fuse | No |
| Vault token account | `["vault_token", vault]` | 165 | SPL Token (authority = `Vault` PDA) | No |
| `AgentPolicy` | `["policy", vault, agent_signer]` | 8 + `AgentPolicy::INIT_SPACE` (allowlist bounded at 10) | Fuse | **No** |
| `PaymentReceipt` | `["receipt", vault, payment_id (32 bytes)]` | **270 bytes** (measured) | Fuse | **No** |

Relationships (each enforced by seeds + explicit checks on every instruction that uses them):

```text
owner wallet ──(seeds)──► Vault ──(seeds, == vault.token_account)──► vault token account (authority = Vault PDA)
                           │  mint ───────────────────────────────► SPL mint (classic)
                           ├──(seeds: vault, agent)──► AgentPolicy  (has_one vault, has_one agent, has_one mint)
                           └──(seeds: vault, payment_id)──► PaymentReceipt (policy, agent, amount, recipient …)
```

Every account carries `version = 1`; instructions reject other versions (`UnsupportedAccountVersion`).
There is no global configuration account and **no admin key**: no instruction lets anyone except a
vault's owner move its funds other than through a policy-compliant `pay`.

### 1.1 Field semantics

`Vault`: `owner` (human authority), `vault_id`, `mint`, `token_account`, `status ∈ {Active, Paused}`,
`delegation_count` (monotonic), bumps, timestamps.

`AgentPolicy`: `vault`, `agent` (delegated Ed25519 signer), `mint`, `status ∈ {Active, Paused, Revoked}`,
`operations` bitmask (only `0b1` = SPL transfer exists), `policy_version` (starts at 1, +1 per update),
`max_per_payment`, `daily_limit`, `lifetime_limit` (u64 base units), `valid_from`, `valid_until`
(unix seconds; `i64::MAX` = no expiry), `recipient_mode ∈ {Allowlist, Unrestricted}`, `allowlist`
(≤ 10 recipient **authorities**, i.e. token-account owners), counters `day_index`, `spent_in_day`,
`lifetime_spent`, `payment_count`, `last_payment_at`, timestamps, `revoked_at`.

## 2. Instructions

| Instruction | Signer | Effect | Key checks |
|---|---|---|---|
| `create_vault(vault_id)` | owner (payer) | Init vault PDA + PDA token account | `init` (no re-init); mint is `Account<Mint>` (classic SPL) |
| `deposit(amount)` | anyone | Source → vault token account | amount > 0; source mint = vault mint; source authority = signer; source ≠ vault account; allowed while paused |
| `withdraw(amount)` | owner | Vault → any token account of the mint | `has_one owner`; amount > 0; ≤ balance; destination ≠ vault account; **allowed while paused** |
| `pause_vault` / `resume_vault` | owner | Toggle vault status | `has_one owner`; state transition must be valid |
| `delegate_agent(agent, params)` | owner (payer) | Init policy for (vault, agent) | `has_one owner`; agent ∉ {owner, vault, default}; params valid (§3); `init` ⇒ once per pair |
| `update_policy(params)` | owner | Replace configuration | `has_one owner`; policy belongs to vault; not revoked; params valid; **counters untouched**; `policy_version += 1` |
| `pause_agent` / `resume_agent` | owner | Active ⇄ Paused | not revoked; valid transition |
| `revoke_agent` | owner | → Revoked (terminal) | not already revoked |
| `pay(amount, payment_id)` | agent (+ payer) | Policy-checked transfer + receipt | §4 |

Events (Anchor `emit!`): `VaultCreated`, `Deposited`, `Withdrawn`, `AgentDelegated`, `PolicyUpdated`,
`VaultStatusChanged`, `AgentStatusChanged`, `PaymentExecuted`.

## 3. Policy parameter rules

`max_per_payment > 0`, `daily_limit > 0`, `lifetime_limit > 0`, and
`max_per_payment ≤ daily_limit ≤ lifetime_limit`; `valid_from < valid_until`; `operations` non-zero and
only supported bits; allowlist ≤ 10, no duplicates, no default key, not the vault PDA; `Allowlist` mode
requires ≥ 1 entry, `Unrestricted` mode requires 0 (no ambiguous configurations).

## 4. Payment evaluation (`pay`)

Account constraints (evaluated before the handler): vault PDA & program ownership & version; policy
PDA `["policy", vault, agent.key()]` (binds THIS vault and THIS signer) with `has_one vault/agent/mint`;
mint = vault mint; vault token PDA = `vault.token_account`; recipient is a classic SPL token account
of the vault mint that is **not** the vault token account and **not owned by the vault PDA**; receipt
address = PDA of (vault, payment_id); token program = SPL Token; agent is a signer.

Handler order (spec §2.4): (0) payment_id ≠ 0³²; (3) vault Active; (4) policy Active; operation
permitted; (5) `valid_from ≤ now < valid_until` (Clock sysvar); (7–8) recipient authority in allowlist
(Allowlist mode); (9) `0 < amount ≤ max_per_payment`; (10) daily window (§6) with `checked_add`;
(11) lifetime with `checked_add`; (12) receipt PDA empty and system-owned; (13) `amount ≤ vault balance`.
Effects (same instruction, atomic): create receipt, write counters, CPI `transfer_checked` signed by the
vault PDA, emit `PaymentExecuted`. Any failure aborts the transaction: **rejected payments change no
balance, no counter and create no receipt** (asserted by every adversarial test).

## 5. Payment receipt PDA (replay protection) — D-014

- **Seeds:** `["receipt", vault, payment_id]`. **Uniqueness scope:** the vault. A payment id can settle
  at most once per vault, whichever delegation (agent key) executes it.
- **Logical payment id (32 bytes):** `SHA-256("fuse:payment:v1" ‖ 0x00 ‖ vault(32) ‖ agentId ‖ 0x00 ‖ idempotencyKey)`
  (`derivePaymentId` in `@fuse/program-client`). `agentId` is the stable Fuse agent UUID, so the id is
  unchanged by key rotation. Payment parameters are deliberately not inputs: re-using an idempotency
  key with different parameters maps to the same receipt and cannot settle again. The program treats the
  id as opaque; a direct caller can choose any id (that only affects their own replay protection).
- **Binding to parameters:** the receipt records `vault, policy, agent, payment_id, mint, amount,
  recipient_token_account, recipient_authority, policy_version, day_index, slot, unix_timestamp`.
  Reconciliation (Part 3) must compare these to the intended payment before reporting success.
- **Initialization:** created only inside a successful `pay` (manually, so an existing receipt yields the
  stable `PaymentAlreadyProcessed` (6027) error). A pre-funded receipt address (griefing) is handled by
  top-up + allocate + assign. A failed `pay` leaves no receipt (the transaction aborts).
- **Rent payer:** the `payer` signer (the agent signer in Fuse-built transactions).
  **Measured cost:** 270 bytes → **2,021,840 lamports (≈ 0.00202 SOL)** per payment on the local
  validator rent schedule, plus the signature fee. `pay` consumed **22,924 compute units** (measured).
- **Lifecycle and growth:** receipts are **permanent** (no close instruction). Storage and rent grow
  linearly with settled payments: e.g. 10,000 payments lock ≈ 20.2 SOL of rent. This is the price of
  durable, backend-independent replay protection and authoritative reconciliation evidence. A future
  version may add archival/compression only with a design that preserves replay protection.
- **Across lifecycle events:** policy updates don't touch receipts; key rotation creates a new policy but
  receipts are vault-scoped, so a retried logical payment under the new key still fails (tested);
  revocation doesn't remove receipts; policies and receipts are never closed, so close-and-recreate
  cannot reset counters or re-open a payment id (tested).
- **Not signature dedup:** Solana's runtime rejects a byte-identical transaction (`AlreadyProcessed`)
  only while its blockhash is recent. A retry with a fresh blockhash is a new transaction; only the
  receipt stops it (both behaviours tested explicitly).

## 6. Spending semantics

- **Daily window:** fixed UTC calendar day, `day_index = floor(unix_timestamp / 86400)` from the Clock
  sysvar. It resets at 00:00:00 UTC — **not** a rolling 24-hour window (a payment at 23:59 and one at
  00:01 fall in different windows). The window resets only when the clock reports a *later* day; a
  backwards clock keeps the stored window (cannot reopen an allowance).
- **Lifetime:** `lifetime_spent` is the total ever paid under that (vault, agent signer) delegation. It
  never decreases. The owner may raise or lower `lifetime_limit`; lowering below consumption leaves zero
  remaining. A new signer key gets a new delegation with its own lifetime counter (owner decision).
- **Limit changes mid-window:** `update_policy` changes limits but never counters; remaining =
  `limit − consumed` (saturating at 0).
- **Concurrency:** every `pay` writes the policy account, so the runtime serializes payments per policy;
  each is evaluated against the state left by the previous one. Concurrent transactions cannot jointly
  exceed limits (LiteSVM test and real-validator race: 4 × 8 tokens with 20 remaining → exactly 2 settle).
- **Failed transactions consume nothing** (atomicity).

## 7. Emergency controls and revocation races

`pause_vault` stops every agent payment; `pause_agent` stops one delegation; both are reversible by the
owner. `revoke_agent` is terminal. Ordering: Solana executes transactions in the order the leader
includes them. A payment signed earlier but **landing after** a confirmed revocation is rejected (tested);
a payment that lands **before** the revocation executes is valid and settles — revocation cannot claw
back funds already paid. Revoking an agent's Fuse API key does **not** affect its on-chain authority;
only `revoke_agent`/`pause_agent`/`pause_vault` (owner-signed) do.

## 8. Security invariants → tests

| Invariant | Enforced by | Tests (actual execution) |
|---|---|---|
| Only the owner withdraws | `has_one owner` | `administration` "only the owner withdraw"; demo step 7 |
| Only the owner administers policies | `has_one owner`, policy seeds | `administration` update/pause/resume/revoke by agent; cross-vault admin; demo step 6 |
| Delegated signer authentication | `Signer` + policy seeds on `agent.key()` | `payments` unsigned agent (AccountNotSigner); other signer with real policy (ConstraintSeeds) |
| Per-payment limit | `evaluate_payment` | boundary exact / +1; Rust unit; demo step 2 |
| Daily limit (fixed UTC) | `evaluate_payment` | cumulative exact / +1; 23:59:59 vs 00:00:00; backwards clock; demo steps 4, 9 |
| Lifetime limit | `evaluate_payment` | multi-day exact / +1; lowered below consumption |
| Recipient allowlist by actual authority | constraint + `evaluate_payment` | stranger; agent-owned account; second merchant account allowed; demo 3, 3b |
| No self/aliased transfers | constraints | vault account as recipient; vault-PDA-owned side account; withdraw to self |
| Mint restriction | `address`/`has_one mint` | wrong mint; recipient of other mint; deposit of other mint |
| Token program restriction | `Program<Token>`, `Account<TokenAccount>` | Token-2022 and fake program ids; Token-2022-owned spoof account |
| Account substitution / PDA validation | seeds + bumps + owner checks | other vault, other vault token PDA, other vault's policy, bogus receipt, forged vault owned by another program |
| Validity window | `evaluate_payment` | from inclusive / until exclusive; i64::MAX |
| Pause controls | status checks | vault & agent pause/resume; owner-only |
| Terminal revocation | status + never-closed PDA | resume/pause/update/re-delegate after revoke; pre-signed-then-revoked; demo 5 |
| Replay / duplicate protection | receipt PDA | fresh blockhash + new signature; different params; across update/rotation/revocation; pre-funded receipt; demo 8 |
| Atomic balances & counters | single instruction | every rejection asserts unchanged balances, counters and absent receipt |
| Checked arithmetic | `checked_add` | u64::MAX overflow (LiteSVM) + Rust unit |
| Counters cannot be reset | no instruction writes them except `pay` | update during window; re-delegation after revoke |

Mutation testing (5 deliberate defects, rebuilt `.so`): allowlist check removed, vault-owned-recipient
constraint removed, clock-backwards reset, daily `<` instead of `≤`, receipt check removed — each was
detected by 1–5 failing tests. See TEST_RESULTS.md.

## 9. Program upgrade authority and trust

- Locally and in tests the program is loaded either non-upgradeable (`--bpf-program`) or upgradeable
  with an ephemeral, never-persisted authority (demonstration). **No devnet/mainnet deployment exists.**
- A Solana program deployed with the upgradeable loader can be replaced by its upgrade authority.
  **Whoever holds that key can change every rule in this document** (e.g. add a drain instruction).
  Fuse's guarantees therefore assume the upgrade authority is trustworthy, exactly as they assume the
  program code is correct. Fuse is **not trustless** and has **not been externally audited**.
- Recommended production governance: upgrade authority held by a multisig (e.g. Squads) with a timelock
  and published, verifiable builds (`solana-verify`); or make the program immutable
  (`solana program set-upgrade-authority --final`) once audited. Not performed — requires authorization.
- Other trust assumptions: the vault owner's key; Solana consensus and the SPL Token program; the mint's
  freeze authority (a mint with a freeze authority, e.g. USDC, can freeze the vault's token account —
  owner's choice of mint).
