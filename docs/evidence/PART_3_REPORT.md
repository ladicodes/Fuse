# Part 3 Completion Report: Transaction Infrastructure and Developer SDK

## 1. Stage status

- **Stage:** Part 3, Transaction Infrastructure and Developer SDK.
- **Status:** COMPLETE. Every acceptance criterion in spec §3 and the authorization brief §3 is met (see §7).
- **Implemented:**
  - Vault and policy APIs, with owner-wallet-signed admin transactions that take effect only after confirmation.
  - The full payment lifecycle: validate, prepare, external signature, submit, confirmation, reconciliation, audit.
  - The state machine, idempotency, intent binding, the reconciliation worker, the SDK with five examples, OpenAPI and the API contract.
- **Not implemented, by design:**
  - AI security analysis. Only a typed pass-through seam exists (D-029); nothing claims AI analysis.
  - A relayer/fee-payer service. The agent pays its own fees (D-023).
  - A full chain indexer for transactions executed outside Fuse (documented in TRANSACTIONS.md §5).

## 2. Architecture and implementation

**Decisions:**
- **D-026, two-phase signing.** Fuse stores the exact compiled message, the signer signs those bytes, and Fuse verifies the signature against its stored copy. Clients send only a signature (or a byte-identical signed transaction).
- **D-027, confirmation and finality.** A payment is CONFIRMED only when the signature status reaches the required commitment (default `confirmed`) **and** the on-chain receipt matches the intent field by field. It is EXPIRED only when the **finalized** block height exceeds its last valid block height.
- **D-028, persist before broadcast.** The signed bytes are written to the database before broadcasting. Only identical bytes are ever re-broadcast. UNKNOWN is never retried with a new transaction.
- **D-029, security seam.** A pass-through interface for Part 4. An analyzer can only make Fuse refuse to help; it can never approve what a rule rejects.
- **D-030, consistent reads.** All chain reads happen before anything is persisted, so an RPC outage returns 503 with nothing stored.
- **D-031, frozen signer.** The request stores the agent signer and policy PDA at prepare time (fix for finding F3-01).

**Modules:**
- `apps/api/src/modules/onchain`: vaults, policies and admin transactions.
- `apps/api/src/modules/transactions`: intent, state machine, service, reconciler, security seam, routes.
- `apps/api/src/blockchain/messages.ts`: compiling messages and accepting signatures.
- `apps/api/src/workers/reconciliation.ts`: the background worker.
- `packages/sdk`: the SDK and its five examples.

**New files:** the modules above; `database/migrations/0004_transactions.sql` and `0005_transaction_triggers.sql`; `tests/e2e/*` (stack, world, fault proxy, 4 suites); `apps/api/tests/unit/transactions-core.test.ts`; `scripts/demo-end-to-end.ts`; `docs/TRANSACTIONS.md`.

**Modified:** `app.ts` (wiring, worker, `servicesOf`), `config/env.ts` (worker settings), `chain.ts` (finalized height, mint, associated token addresses, signature history, unsigned simulation), `schema.ts`, `authentication.ts` (`requireAny`), `permissions.ts` (vault permissions), `shared/errors.ts` (10 new codes), `policy-reasons.ts`, `docs/API_CONTRACT.md`, `docs/openapi.json` (43 paths), `.env.example`.

**Dependencies:** none new beyond Part 2. `@fuse/sdk` depends on `@fuse/program-client` and `@solana/kit` 8.6.0.

**Database:**
- `admin_transactions`: the owner wallet signer, the exact message and its hash, state, signature, confirmed slot, and an effects-applied flag.
- `transaction_requests`:
  - unique per (agent, idempotency key) and per (vault, payment ID);
  - amount is a positive u64 stored as `NUMERIC(20,0)`;
  - CONFIRMED requires a signature and slot, and BLOCKED requires a reason;
  - the signer and policy are frozen at prepare time.
- `transaction_attempts`: every signed state requires the signature and the exact signed bytes. The partial index on pending rows serves the worker.
- `transaction_confirmations`: append-only, one per attempt, and a success requires a verified receipt.

**API endpoints:** 25 Part 3 routes. The full inventory is in API_CONTRACT §6.1.

## 3. Security verification

**Controls:**
- **Owner operations** can't be performed as plain database writes. Fuse only prepares the transaction; the vault owner's wallet must sign, and the signature is verified against the stored bytes.
- **Payment integrity.** Substituting the amount, recipient, mint, program, accounts or instructions is impossible, whether by signing a modified message, sending a different signed transaction, or using another key. Every one of these is tested.
- **Idempotency.** Each key is scoped to its agent. Reusing a key with different parameters returns 409. Concurrent first use produces exactly one request. A fresh blockhash can't bypass the on-chain receipt.
- **Confirmation is never fabricated.** CONFIRMED requires an observed status plus a matching receipt, both enforced in the database.
- **Resource ownership.** Agents can use only their own organization's vaults (404 otherwise). Users get 404 across organizations. Operators may prepare containment, but only owners may prepare grant or restore operations. Agent API keys are rejected on every administration endpoint.
- **SDK pre-signing check.** The SDK decodes the prepared message before signing, protecting agents against a compromised backend.
- **No unrestricted signing service.** Fuse builds only the supported Fuse instructions.

**Threats tested** (31 end-to-end, 4 unit, 2 DB):
- Message and signature substitution, and the SDK's intent mismatch check.
- Idempotency conflicts, concurrent duplicate requests, and racing payments, where on-chain enforcement settled 2 of 3.
- A direct backend bypass, a duplicate logical payment, and revocation.
- Cross-organization access, role boundaries, and the wrong owner wallet.
- Non-canonical amounts.
- An RPC outage during prepare, and an RPC timeout after submission.
- A swallowed broadcast and a real blockhash expiry.
- A crash before broadcasting, and a crash or database failure after broadcasting.
- Two reconcilers racing on the same attempt, and an outage during reconciliation.
- Rebinding the agent's signer key while a payment is in flight.

**Internal adversarial review findings:**

| ID | Severity | Finding | Status |
|---|---|---|---|
| F3-01 | Medium | The reconciler and submit path used the agent's **current** signer key. If an owner rebinds the key while a payment is in flight, a payment that settled under the old key could never be verified and would stay UNKNOWN indefinitely. Never a false confirmation, but never resolved | **Fixed.** Signer and policy PDA are frozen on the request. The regression test fails against the old behaviour and passes after the fix |
| F3-02 | Medium | The attempt check constraint rejected `expired` for attempts that were never signed, so re-preparing after an expired, unsigned prepare returned 500 | **Fixed.** Found by the real-expiry e2e test. DB regression test added |
| F3-03 | Low | Receipt signature lookup scans the 20 newest signatures; more than 20 failed replays could hide the creating transaction | Documented. Outcome: the request stays unresolved, never wrongly confirmed |
| F3-04 | Low | A payment prepared by Fuse but broadcast by the agent outside `/submit` stays AWAITING_SIGNATURE until the next prepare for that key detects the receipt | Documented (limits of detecting external execution) |
| F3-05 | Low | Vault rows whose creation is prepared but never signed stay `pending` | Documented. Harmless; no on-chain effect |
| F3-06 | Low | After a signer-key rebinding, re-preparing a pending idempotency key returns IDEMPOTENCY_CONFLICT, because the intent includes the signer | Documented. Safe failure: nothing is paid twice |
| F3-07 | Info | `GET …/status` triggers RPC reads on demand | Bounded by rate limits |

No critical or high findings are open. The F2-05 requirement (never confirm from receipt existence alone) is implemented and tested.

## 4. Test results (final cumulative run, 2026-11-27, after `npm run clean`)

| Suite | Class | Command | Passed | Failed | Skipped |
|---|---|---|---|---|---|
| Lint | static | `npm run lint` | — | 0 | — |
| Type check | static | `npm run typecheck` | — | 0 | — |
| Backend + packages build | build | `npm run build` | — | 0 | — |
| Program build + IDL comparison | build | `npm run program:build`; `cmp` | — | 0 | — |
| Rust policy unit tests | unit (host) | `npm run test:program:rust` | 9 | 0 | 0 |
| Unit / HTTP (incl. Part 3 core) | unit (no DB; real outage where relevant) | `npm run test:unit` | 89 | 0 | 0 |
| Database integration | real PostgreSQL 16 | `npm run test:db` | 85 | 0 | 0 |
| Program tests | actual SVM execution (LiteSVM + real `fuse.so`) | `npm run test:program` | 52 | 0 | 0 |
| Chain client over RPC | actual Solana execution (solana-test-validator) | `npm run test:chain` | 5 | 0 | 0 |
| End-to-end (payments, resilience, ownership, SDK examples) | actual Solana + real PostgreSQL + HTTP + SDK; RPC faults **simulated** by a proxy in the resilience suite | `npm run test:e2e` | 31 | 0 | 0 |
| Fresh-DB migrations, then re-run | real PostgreSQL | `npm run db:migrate` (×2) | 6 applied, then 0 | — | — |
| Combined demonstration | actual Solana + PostgreSQL + API + SDK | `npm run demo:e2e` | 16/16 steps | 0 | — |
| Compromised-signer demonstration | actual Solana | `npm run demo:compromised-signer` | 11/11 | 0 | — |

**Total: 271 automated tests, all passing, none skipped.** Mocked tests: none. The simulated RPC faults are transport-level only; everything they forward runs on the real validator. Devnet and live external services: not exercised.

## 5. Functional demonstration

Run `npm run program:build && npm run demo:e2e`. The output is in `docs/evidence/parts-2-3-end-to-end.txt` and `.json`. Observed API payloads are in API_CONTRACT §6.6.

SDK usage, as exercised by `tests/e2e/examples.e2e.test.ts` and the demo:
```ts
const fuse = new FuseClient({ apiKey: process.env.FUSE_API_KEY!, baseUrl: process.env.FUSE_API_URL!, signer }); // external signer
const payment = await fuse.pay({ vaultId, recipient, mint, amount: "5000000", purpose: "Research API payment", idempotencyKey: "research-task-001" });
// payment.status: "confirmed" | "blocked" (reason.code, reason.guaranteed) | "failed" | "expired" | "unknown" | "pending"
const allowance = await fuse.getAllowance(vaultId); // { remainingDaily: "20000000", maxPayableNow: "10000000", … }
```

To run an example as a CLI:
```bash
FUSE_API_URL=… FUSE_API_KEY=… FUSE_AGENT_KEYPAIR_FILE=… FUSE_VAULT_ID=… FUSE_MINT=… FUSE_RECIPIENT=… \
  npx tsx --conditions=source packages/sdk/examples/<example>.ts
```

## 6. Blockers and outstanding issues

- **Missing tools or credentials:** none for the Parts 2–3 scope.
- **Not verified:** devnet deployment (not authorized), the CI workflow (never executed), and Solana jobs in CI (not configured).
- **Deferred:**
  - Relayer and fee-payer service.
  - Chain indexer for externally executed transactions.
  - Purging expired challenges and sessions.
  - AI security analysis (Part 4, not started).
- **Technical debt:** the payment service's `resume` path is complex and should be refactored before Part 5. The e2e suite takes about 8 minutes.

## 7. Readiness assessment

Every Part 3 acceptance criterion is met:
- The backend communicates with the actual program.
- Owners can prepare administrative transactions.
- Agents can prepare, sign and submit payments.
- Outcomes are tracked accurately.
- Idempotency prevents duplicate settlement.
- Reconciliation handles uncertain outcomes.
- The SDK works against the real backend.
- The full workflow is demonstrated.
- Parts 1 and 2 remain intact.

Branch `feat/parts-2-3-protocol`; Part 3 implementation commit `de2ce8a`. The report commit is recorded in IMPLEMENTATION_STATUS.md.
