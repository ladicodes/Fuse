# Fuse — Transaction Infrastructure (Part 3)

Normative description of how Fuse prepares, signs, submits, confirms and reconciles transactions.
Code: `apps/api/src/modules/transactions/*`, `apps/api/src/modules/onchain/*`,
`apps/api/src/blockchain/*`, `apps/api/src/workers/reconciliation.ts`, `packages/sdk`.

## 1. Two-phase signing (D-026)

Fuse never holds an owner or agent private key and exposes no general signing service.

1. **Prepare.** Fuse builds the only instructions it supports (owner instructions, or exactly one `pay`) with a
   no-op signer, compiles a v0 message (fee payer = the required signer), and stores the exact
   `messageBase64` and its SHA-256.
2. **Sign externally.** The owner wallet signs (`signMessage` over `messageBase64`, or `signTransaction`
   over `transactionBase64`); the agent's external signer signs `signing.messageBase64` (the SDK does this
   after verifying the message, §6).
3. **Submit.** The client returns only a base58 `signature`, or a signed wire transaction. Fuse verifies
   the Ed25519 signature against the **stored** bytes and the expected signer. A wire transaction whose
   message differs by one byte → `TRANSACTION_MESSAGE_MISMATCH`; any other signature →
   `TRANSACTION_SIGNATURE_INVALID`. Amount, recipient, mint, accounts, program and instructions therefore
   cannot be substituted after validation.

The program remains the final authority: simulation is advisory, and an agent holding its key can always
bypass Fuse and call the program directly. In that case the on-chain rules still apply (PROTOCOL.md).

## 2. Payment request lifecycle and state machine

Request fields: agent, vault, recipient (authority wallet) and recipient token account (default: its
associated token account), mint, `amount` (integer base units, decimal string), purpose, idempotency
key, metadata. The following are derived and frozen at prepare time: the payment id
(`derivePaymentId(vault, agentId, idempotencyKey)`), the agent signer, the policy PDA and the intent hash.

```text
REQUESTED → VALIDATING → BLOCKED                      (terminal; nothing signed; reason code)
                       → AWAITING_SIGNATURE → SUBMITTED → CONFIRMED  (terminal; observed + receipt verified)
                              │                    ├──→ FAILED     (terminal; observed program error)
                              └──→ EXPIRED ←───────┤──→ EXPIRED    (proven dead) ─→ AWAITING_SIGNATURE (re-prepare)
                                                   └──→ UNKNOWN ─→ CONFIRMED | FAILED | EXPIRED (reconciliation only)
```

The allowed transitions are defined in `state-machine.ts`, and every write is conditional on the previous
state. `REQUESTED` and `VALIDATING` are transient: all chain reads and checks run **before** anything is
persisted, so an RPC outage during prepare returns `503 CHAIN_UNAVAILABLE` and persists nothing.

| Distinction | How Fuse reports it |
|---|---|
| Backend rejection | `BLOCKED`, `failureClass=backend_rejection`, `reason.code` (shared vocabulary; `guaranteed=true` when the program would also reject it) |
| Simulation rejection | `BLOCKED`, `failureClass=simulation_rejection` (mapped program error, or `SIMULATION_FAILED`) |
| On-chain failure | `FAILED`, `failureClass=onchain_failure`, mapped program error |
| RPC communication failure | `UNKNOWN`, `failureClass=rpc_failure` (outcome unknown, never assumed) |
| Expired blockhash | `EXPIRED`, `failureClass=blockhash_expired` |
| Unknown outcome | `UNKNOWN` until reconciliation observes the chain |
| Confirmed execution | `CONFIRMED` with `confirmedSignature` and `confirmedSlot` |

The prepare sequence follows spec §3.2: authenticate → check agent scope and vault ownership (404 for
other tenants) → validate → read authoritative chain state (vault, policy, recipient token account,
Clock sysvar, vault balance, existing receipt) → deterministic prechecks (`precheckPayment`, a
mirror of `policy.rs`, randomized parity-tested against the program) → security hook (a pass-through in
Part 3, D-029) → build `pay` → simulate (advisory) → `AWAITING_SIGNATURE` (attempt #1 persisted). Audit
events are written for each state change.

## 3. Idempotency

- Scope: `(agent, idempotencyKey)` is unique. The payment id is unique per vault.
- Same key with the same intent: the same payment is returned (`200`). Fuse never creates a second
  settlement. A new attempt is built only after the previous one is **proven expired** and no receipt
  exists.
- Same key with a different intent (vault, recipient, recipient token account, mint, amount or purpose): `409 IDEMPOTENCY_CONFLICT`.
- Concurrent first use: exactly one insert wins; the others return the winner.
- A fresh blockhash cannot bypass logical uniqueness: the on-chain receipt PDA rejects a reused payment id
  (`PaymentAlreadyProcessed`) whoever submits it.

## 4. Persistence before broadcast (D-028)

On submit, Fuse persists the attempt as `signed` (signature plus the exact signed wire bytes) and the request
as `SUBMITTED` in one transaction, and **then** broadcasts with `maxRetries: 0`. Outcomes:

- broadcast acknowledged → attempt `submitted`;
- RPC error or timeout → attempt and request `UNKNOWN` (`rpc_failure`); never re-signed;
- crash between persistence and broadcast → the attempt stays `signed`; any worker later finds it and
  broadcasts the **same bytes**;
- crash after broadcast but before the next write → reconciliation observes the landed transaction.

Re-broadcasting identical bytes is safe: a signed transaction executes at most once.

## 5. Confirmation, finality and reconciliation (D-027)

- **Effective commitment:** `SOLANA_COMMITMENT` (default `confirmed`). A request becomes `CONFIRMED` only
  when (a) `getSignatureStatuses` reports success at or above that commitment **and** (b) the on-chain
  receipt matches the intent field by field: vault, policy, agent signer, mint, amount, recipient token
  account and payment id (F2-05). A confirmation row is written once per attempt (unique), with
  `receipt_verified = true` enforced by a database check.
- **Failure:** a landed transaction with an error becomes `FAILED` with the mapped program error. If the
  error is `PaymentAlreadyProcessed` and the receipt matches this intent, an earlier attempt settled it,
  so the request is `CONFIRMED` with the original signature (found via the receipt's signature history).
- **Expiry:** a not-found transaction becomes `EXPIRED` only when the **finalized** block height exceeds
  its `lastValidBlockHeight`, at which point no fork can still include it. A matching receipt is checked
  first.
- **Pending:** a not-found transaction whose blockhash is still valid stays pending. `signed` and `unknown`
  attempts are re-broadcast with identical bytes.
- **Worker:** `ReconciliationWorker` claims due attempts and admin transactions with `FOR UPDATE SKIP
  LOCKED` plus a lease (`next_check_at`), and backs off exponentially. Several processes may run at once;
  conditional writes and unique confirmations prevent double application (tested with two racing
  reconcilers). `GET /transactions/:id/status` and `GET /admin-transactions/:id` reconcile on demand.
- **Synchronization:** confirmed payments and admin operations append an observed `policy_snapshots` row;
  vault and policy references switch from `pending` to `active` only after confirmed creation or delegation.

### Limitations of detecting external execution

- Fuse tracks transactions **it prepared** through the state machine. Since Part 4 a bounded indexer
  (`ChainIndexer`, SECURITY_ENGINE.md §9) also records top-level Fuse `pay` instructions that touch
  Fuse vaults, including **direct** submissions, in `chain_activity` (origin `fuse` or `direct`), and
  opens `onchain_payment_failure` incidents for landed direct failures. It sees only transactions that
  landed; preflight rejections and never-broadcast transactions are unobservable, and CPI-invoked `pay`
  is not decoded. Balances and counters are always read live, so they reflect all external activity.
  A direct payment of a logical payment id later prepared through Fuse is still detected by its receipt
  and marked `CONFIRMED` (or `BLOCKED DUPLICATE_PAYMENT` on mismatch).
- If a payment prepared by Fuse is signed and broadcast by the agent outside `/submit`, the request stays
  `AWAITING_SIGNATURE` until the next prepare call for that key detects the receipt.
- Signature-history lookup inspects the 20 newest signatures touching a receipt. More than 20 later failed
  replays could hide the creating transaction. The request then stays unresolved, which is never a false
  confirmation.

## 6. SDK intent verification

Before asking the signer to sign, `@fuse/sdk` decodes the message and refuses (`FuseIntentMismatchError`,
nothing signed) unless all of the following hold:
- It is a v0 message whose fee payer is the agent signer, with exactly one required signer.
- It contains exactly one instruction, addressed to the Fuse program, and that instruction is `pay`.
- The amount and payment id match the payment, and the mint and recipient token-account accounts match.
- The token program is SPL Token.
- The payment matches the caller's original request (amount, mint, recipient).

This protects agents from a compromised or buggy backend.

## 7. Owner (admin) transactions

`create_vault`, `deposit`, `withdraw`, `pause_vault`/`resume_vault`, `delegate_agent`, `update_policy`,
`pause_agent`/`resume_agent`/`revoke_agent` are prepared for the vault **owner wallet** and follow
`prepared → submitted → confirmed | failed | expired | unknown`, with `effective = (state == confirmed)`.
Preparing changes nothing; database effects (vault active, policy active, status cache, snapshots) are
applied only from observed confirmation, idempotently (`effects_applied`). Operators may prepare
containment (pause, revoke), but only the owner wallet's signature makes it effective.

## 8. Fee payer

The agent signer pays fees and receipt rent (≈ 0.00202 SOL rent + 5000 lamports per payment, measured;
D-023). Owner transactions are paid by the owner wallet. Fuse holds no hot wallet.
