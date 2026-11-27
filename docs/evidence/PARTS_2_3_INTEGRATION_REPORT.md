# Combined Integration Report: Parts 2 and 3

Environment: a local `solana-test-validator` (Agave 3.1.10) running the compiled Fuse program, PostgreSQL 16, the Fuse HTTP API with its reconciliation worker, and `@fuse/sdk`. **This is local execution, not devnet.** The token is a freshly created development mint, `FUSE-DEV` (6 decimals; 1 token = 1,000,000 base units), and is not USDC. The signatures below come from the final run of each script on the final build (program SHA-256 `1fb6d89a…c267e1`). They exist on a throwaway local ledger and are not visible on any public explorer.

## 1. Combined end-to-end demonstration (`npm run demo:e2e`)

Full output: `parts-2-3-end-to-end.txt` and `.json`. **Result: all 16 steps passed.**

| # | Step | Observed |
|---|---|---|
| 1 | Owner authenticates | Wallet-signature sign-in (`2bnoGb8k…6mMB`) |
| 2 | Owner creates an organization | `821bb6a6-…` |
| 3 | Agent registered; proves possession of its key | Signer `5kjRGdvx…gQgoo` verified; API key issued |
| 4 | Owner creates a program-controlled vault | Owner-signed `5PogpiyjQFKz…HxzU`, confirmed |
| 5 | Owner deposits 100 tokens | `2NnHkvthijYe…2khse`, confirmed; vault = 100.000000 |
| 6–7 | Agent authorized at 10 per payment, 25 daily, allowlist = merchant | `5e6WodRxRvKU…1h4r`, confirmed |
| 8–9 | Agent pays 5 via the SDK; confirmed and persisted | AWAITING_SIGNATURE → SUBMITTED → CONFIRMED; `34tNN9Fw3CvU…UhZo`; confirmation row `receipt_verified=true` |
| 10 | Balance and allowance update | Vault 100 → 95; spentInDay 0 → 5,000,000; remainingDaily 20,000,000; maxPayableNow 10,000,000 |
| 11 | Excessive payment (11) | BLOCKED `EXCEEDS_PER_PAYMENT_LIMIT` (guaranteed); never signed; state unchanged |
| 12 | Unauthorized recipient | BLOCKED `RECIPIENT_NOT_ALLOWED`; attacker balance 0 |
| 13 | Direct bypass with the agent key (no API) | On-chain `RecipientNotAllowed`, `3us4P4McGGrH…7pfJ`; vault, merchant, attacker and counters unchanged |
| 14 | Duplicate logical payment | API retry returned the same payment, settled once (+1.000000); conflicting reuse → `IDEMPOTENCY_CONFLICT`; direct replay with a fresh blockhash → on-chain `PaymentAlreadyProcessed`, `5XZ32yQmnRSW…zTBLK` |
| 15 | Owner revokes the agent's authority | `5dJAS4FkigYh…fh3w1`, confirmed; on-chain policy status `revoked` |
| 16 | Valid payment after revocation | API: BLOCKED `AGENT_REVOKED`. Direct: on-chain `AgentRevoked`, `4FPKzTqoqgVA…tFqp`; balances unchanged |

Final state: vault 94.000000, merchant 6.000000, attacker 0, lifetimeSpent 6,000,000, 2 payments, policy revoked.

## 2. Compromised-signer demonstration (`npm run demo:compromised-signer`)

The real agent key is used directly against the program; the Fuse API is never touched. **Result: 11 of 11 steps held every invariant.** Each rejection left the vault, merchant, attacker and agent balances unchanged, left all counters and limits unchanged, and created no receipt.

| Step | Program result | Signature (local) | Vault | spentInDay |
|---|---|---|---|---|
| 1. Permitted 5 | success | `QofT1V1m6ncx…4pQB` | 100 → 95 | 0 → 5,000,000 |
| 2. 11 (> 10 per payment) | `ExceedsPerPaymentLimit` | `5sazZ5p87hZ3…HaUui` | 95 → 95 | unchanged |
| 3. Attacker's wallet | `RecipientNotAllowed` | `amnAra1qypey…ddcyF` | unchanged | unchanged |
| 3b. Agent's own account | `RecipientNotAllowed` | `3qjTbQobp7Hm…FR1Ti` | unchanged | unchanged |
| 8. Duplicate payment ID, fresh blockhash | `PaymentAlreadyProcessed` | `4QuXShEjXrfd…RFiyXE` | unchanged | unchanged |
| 9. Four concurrent 8-token payments, 20 remaining | 2 succeed, 2 `ExceedsDailyLimit` | `3H2NkgFU…`, `5J6BkRhF…` (+2 rejected) | 95 → 79 | 5,000,000 → 21,000,000 (≤ 25,000,000) |
| 4. 5 over the cumulative daily limit | `ExceedsDailyLimit` | `5Y6JK1HeoZUV…AoesY` | unchanged | unchanged |
| 6. Agent rewrites its own policy | `NotVaultOwner` | `4qFmNmKQqheQ…Mq3A1x` | unchanged | unchanged |
| 7. Agent withdraws to itself | `NotVaultOwner` | `5F5uSmJZtBLS…UsAbxV` | unchanged | unchanged |
| 5a. Owner revokes (confirmed) | success | `48ZuF6iz9MJV…thJkoTV` | unchanged | unchanged |
| 5b. Valid 1-token payment after revocation | `AgentRevoked` | `42FAnnLc8iDw…3MR6LCW` | unchanged | unchanged |

## 3. Replay and concurrency results

| Property | Where tested | Result |
|---|---|---|
| Same payment ID with a new signature and fresh blockhash | LiteSVM; validator demo step 8; e2e; combined step 14 | Rejected on-chain (`PaymentAlreadyProcessed`) |
| Same payment ID with different amount or recipient | LiteSVM | Rejected; the original receipt is preserved |
| Replay across policy update, key rotation and revocation | LiteSVM | Rejected (receipts are scoped to the vault) |
| Runtime signature dedup vs logical replay | LiteSVM | Distinguished explicitly |
| Same idempotency key via the API | e2e, combined step 14, SDK safe-retry example | Same payment returned; settled once; different parameters → 409 |
| Concurrent first use of an idempotency key | Code path (unique constraint) + e2e | One request |
| Concurrent payments over the allowance | LiteSVM (2 of 5), validator demo (2 of 4), e2e via API + SDK (2 of 3; third FAILED `EXCEEDS_DAILY_LIMIT`) | Never exceeded |
| Lost RPC response after submission | e2e resilience (simulated fault) | UNKNOWN, reconciled to CONFIRMED, settled once |
| Broadcast swallowed | e2e resilience (simulated fault) | EXPIRED only after the finalized height passed, then a single settlement on re-prepare |
| Real blockhash expiry | e2e resilience (fast-slot validator) | Submit refused (409); re-prepare → attempt 2 → confirmed |
| Crash before or after broadcast | e2e resilience (fault hooks) | Recovered by a different process; settled exactly once |
| Two reconcilers racing | e2e resilience | One confirmation row, one audit event |

## 4. SDK usage

```ts
import { FuseClient, signerFromCryptoKeyPair } from "@fuse/sdk";
const fuse = new FuseClient({ apiKey: process.env.FUSE_API_KEY!, baseUrl: process.env.FUSE_API_URL!, signer: await signerFromCryptoKeyPair(agentKeyPair) });
const payment = await fuse.pay({ vaultId, recipient, mint, amount: "5000000", purpose: "Research API payment", idempotencyKey: "research-task-001" });
switch (payment.status) { case "confirmed": /* payment.confirmedSignature */ break; case "blocked": /* payment.reason */ break; /* pending | failed | expired | unknown */ }
```

The five executable examples live in `packages/sdk/examples`: legitimate payment, unauthorized attempt, allowance retrieval, confirmation tracking, and safe retry. All five run unmodified against the real stack in `tests/e2e/examples.e2e.test.ts` (5 of 5 pass), and three of them also drive the combined demo.

## 5. Cumulative regression (final run after `npm run clean`)

Lint, type check, all builds, the program build and the IDL comparison: pass. Fresh-database migrations: 6 of 6 applied, and a re-run applies 0.

| Suite | Passed | Failed | Skipped |
|---|---|---|---|
| Rust policy units | 9 | 0 | 0 |
| Unit / HTTP | 89 | 0 | 0 |
| Real PostgreSQL | 85 | 0 | 0 |
| LiteSVM program (actual SVM) | 52 | 0 | 0 |
| Validator RPC (actual Solana) | 5 | 0 | 0 |
| End-to-end (actual Solana + DB + HTTP + SDK) | 31 | 0 | 0 |
| **Total** | **271** | **0** | **0** |

Demonstrations: 16 of 16 and 11 of 11.

Mutation testing:
- On-chain: 5 of 5 mutants detected.
- Part 1: 4 of 4 detected.
- F3-01 regression test: fails against the old behaviour.

Credential scan of the staged diff: no keys, tokens, keypairs or `.env` files.

## 6. Frontend integration readiness

Ready for integration, with the contract described in API_CONTRACT §6:
- every endpoint, marked with whether it needs a wallet signature;
- the serialization formats (amounts as strings, `messageBase64`, `transactionBase64`);
- the payment and admin-transaction states, and the error and reason codes;
- the integration flows, with observed example payloads.

OpenAPI 3.1 is in `docs/openapi.json` (43 paths). The frontend must:
- show owner changes as in force only when `effective`;
- treat SUBMITTED as pending, never as done;
- keep polling on `unknown`, never re-pay;
- re-prepare with the same key on `expired`.

A complete `FRONTEND_INTEGRATION.md` is a Part 5 deliverable and has not been written.

## 7. Remaining security risks

- **Upgrade authority** can replace the program (PROTOCOL §9). No external audit.
- **Spending within policy:** a compromised agent can still spend up to its limits to allowlisted recipients.
- **Revocation race:** a payment that lands before the revocation is valid.
- **Receipt rent:** each payment locks about 0.00202 SOL, permanently.
- **External execution:** transactions executed outside Fuse are enforced on-chain but only partially indexed (TRANSACTIONS §5).
- **Single instance:** the rate-limit store is in-memory per process.
- **Not yet built:**
  - AI security analysis (Part 4).
  - Guardian.
  - Purging expired challenges and sessions.
- **CI:** Solana jobs are not configured, and CI has never been executed.

## 8. Readiness for Part 4

The financial protocol, transaction infrastructure and SDK are verified, and the Part 4 seams already exist:
- a typed `SecurityAnalyzer` interface (currently a pass-through);
- `securityAnalysis` stored on every request;
- shared reason codes that separate guaranteed from heuristic findings;
- persisted BLOCKED and FAILED requests and audit events, which incident management can build on.

I recommend proceeding to Part 4 once you've reviewed these reports. Nothing must be corrected first.
