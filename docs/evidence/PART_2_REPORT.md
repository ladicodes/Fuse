# Part 2 Completion Report — Solana Vault and Financial Policy Engine

## 1. Stage status

- **Stage:** Part 2, Solana Vault and Financial Policy Engine.
- **Status:** COMPLETE. Every mandatory acceptance criterion and internal-gate item is met (§7).
- **Scope implemented:**
  - Anchor program with vaults (PDA token authority), deposits and owner withdrawals.
  - Delegation, policy updates, vault and agent pause/resume, and terminal revocation.
  - Policy-checked agent payments with vault-scoped receipt PDAs.
  - Program-client library and the backend blockchain foundation.
  - Vault, policy and snapshot migrations.
  - The compromised-signer demonstration.
- **Not implemented, by design:** account closure. None is necessary, and closing accounts would weaken replay and lifetime guarantees (PROTOCOL.md §5). There is no Token-2022 support and no guardian.

## 2. Architecture and implementation

**Decisions** (DECISIONS.md D-014 now Accepted, D-016/D-017 Accepted, D-019 to D-025 new):
- **SBPF v0 build.** Anchor 1.2's `build` defaults to `--arch v3`, which LiteSVM 0.10 can't load and which clusters don't run broadly yet. All builds use `anchor build --arch v0` (D-019).
- **Test harness: LiteSVM** (npm 1.6.2) executing the real `.so` and the real SPL Token program. Rust unit tests cover the pure policy math. `solana-test-validator` covers RPC (D-020).
- **Client: Codama-generated `@solana/kit` client** (D-021). Consumers type-check against its `.d.ts`; only the generated folder has relaxed flags.
- **Receipt scope: per vault** (`["receipt", vault, payment_id]`). The payment ID is derived from the agent UUID and idempotency key, so it survives key rotation (D-014).
- **Receipt creation is manual,** to return the stable `PaymentAlreadyProcessed` error and to handle pre-funded addresses (D-022).
- **The agent signer pays fees and receipt rent.** The backend holds no hot key (D-023).
- **Chain reads verify the owner program and discriminator before decoding.** A type mismatch returns `null`; only an RPC failure raises `RpcUnavailableError` (D-024).
- **Mainnet is refused by configuration** (D-025).

**Modules:**
- `programs/fuse`: `constants`, `errors` (35 stable codes), `events` (8), `state`, `policy` (pure rules plus 9 unit tests), and the instructions `vault_admin`, `policy_admin` and `pay`.
- `packages/program-client`: generated client plus helpers (PDAs, `derivePaymentId`, receipt decoder, error table).
- `apps/api/src/blockchain`: `chain.ts` (RPC reader), `allowance.ts` (mirror of the on-chain rules), `instructions.ts` (builders with no-op signers), `program-errors.ts`.

**New files:**
- Workspace config: `Anchor.toml`, `Cargo.toml`, `Cargo.lock`, `rust-toolchain.toml`.
- Code: `programs/fuse/**`, `packages/program-client/**`, `apps/api/src/blockchain/*`, `packages/shared/src/policy-reasons.ts`.
- Migrations: `database/migrations/0002_vault_references.sql`, `0003_policy_snapshot_append_only.sql`.
- Tests and scripts: `tests/program/*`, `tests/chain/*`, `scripts/demo-compromised-signer.ts`.
- Docs: `docs/PROTOCOL.md`.

**Modified:** `apps/api/src/config/env.ts` (Solana settings, mainnet refusal), `apps/api/src/db/schema.ts`, the root `package.json` scripts, `vitest.config.ts` (`program` and `chain` projects), `eslint.config.js`, `tsconfig.check.json` (replaces `apps/api/tsconfig.test.json`).

**Dependencies (exact pins):**
- Rust: `anchor-lang` 1.2.2 and `anchor-spl` 1.2.2 (features `token`, `token_2022` (codegen only), `solana-v3`).
- npm runtime: `@solana/kit` and `@solana/sysvars` 8.6.0, `@solana-program/token` 0.18.0, `@solana-program/system` 0.16.0.
- npm dev: `litesvm` 1.6.2, `codama` 1.11.0, `@codama/nodes-from-anchor` 1.5.6, `@codama/renderers-js` 2.9.1.

**Database:**
- `vaults`: u64 `vault_index` as `NUMERIC(20,0)` with a range check; unique by chain address; unique (id, organization).
- `policies`: composite foreign keys to the vault **and** the agent of the same organization.
- `policy_snapshots`: append-only via trigger; every u64 column range-checked; allowlist of at most 10.
- All three are a cache of chain state and never authoritative.

**API endpoints:** none new in Part 2. The chain foundation is consumed by the Part 3 APIs.

**Solana instruction inventory:** `create_vault`, `deposit`, `withdraw`, `pause_vault`, `resume_vault`, `delegate_agent`, `update_policy`, `pause_agent`, `resume_agent`, `revoke_agent`, `pay`. Account structures and the full invariant-to-test map are in **docs/PROTOCOL.md**.

## 3. Security verification

**Controls implemented:**
- Signer validation.
- Account owner and discriminator validation (Anchor `Account<T>`).
- PDA seeds and stored bumps on every account.
- Mint and token-program pinning (`Program<Token>` and `Account<TokenAccount|Mint>`, with the CPI hardcoded to `spl_token`).
- Recipient authority validated from the actual token account; vault-owned and aliased recipients rejected.
- Vault↔policy and agent↔policy binding through seeds plus `has_one`.
- Checked arithmetic.
- `init`-once delegation; policies and receipts are never closed.
- Counters written only by `pay`.
- Fixed UTC-day window with no reset on a backwards clock.
- Terminal revocation.
- Vault-scoped receipts.
- No arbitrary CPI and no admin key.

**Threats tested with actual SVM execution** (all within the 52 LiteSVM tests and the validator demonstration):
- **Signers:** unauthorized signer, and an agent signature stripped from the transaction.
- **Account substitution:** incorrect vault, policy and PDAs; incorrect mint; a Token-2022 or fake token program; a Token-2022-owned spoofed recipient account; a forged vault owned by another program.
- **Recipients:** unauthorized recipient, wrong recipient authority, a vault-owned side account, and aliasing the vault account as recipient.
- **Limits:** per-payment, daily and lifetime limits, each at exactly the limit and one base unit over; zero amount; insufficient balance; u64 overflow.
- **Time:** expired and not-yet-valid authorizations at the exact boundaries; UTC rollover at 23:59:59 vs 00:00:00; a backwards clock.
- **Status:** paused vault, paused agent, revoked agent, and a payment signed before revocation but landing after it.
- **Administration:** unauthorized policy modification, unauthorized withdrawal, and cross-vault administration.
- **Replay and duplicates:** a replay with a new signature and fresh blockhash; a duplicate with different parameters; replays across a policy update, key rotation and revocation; a pre-funded receipt address; the all-zero payment ID; signature dedup vs logical replay.
- **Lifecycle:** policy updates trying to reset counters; lowering limits below consumption; close-and-recreate (re-delegating a revoked signer).
- **Concurrency:** concurrent spending in LiteSVM and racing broadcasts on the real validator.

**Internal adversarial review** (hostile-reviewer pass over program, client and backend chain code):

| ID | Severity | Finding | Status |
|---|---|---|---|
| F2-01 | High | `FuseChain.getPolicy(<vault>)` decoded a Vault as an AgentPolicy (type confusion) and reported the decode error as an RPC outage, which a reconciler would treat as "unknown" | **Fixed**: owner and discriminator verified before decoding, mismatches return `null`. Regression test: `tests/chain` "returns null for addresses that are not Fuse accounts" |
| F2-02 | Medium | `extractCustomError` ignored kit's `bigint` instruction index, leaving simulation rejections unclassified | **Fixed**. Regression test: `tests/chain` "maps a rejected simulation and a failed on-chain transaction to the same reason code" |
| F2-03 | Medium (test integrity) | The harness reused blockhashes, so identical transactions were rejected by runtime **signature dedup** (`AlreadyProcessed`) and replay tests could pass for the wrong reason | **Fixed**: fresh blockhash per transaction, plus an explicit test separating signature dedup from receipt replay protection |
| F2-04 | Medium (trust) | The upgrade authority can replace the program, and with it every rule | **Documented** (PROTOCOL §9). Governance recommendation: multisig plus timelock and verified builds, or immutability after audit. No authority change performed |
| F2-05 | Low | A compromised agent in the **same vault** that learns another agent's payment ID before it lands can front-run it. The victim's payment then fails as a duplicate; nothing can be stolen, because the attacker pays its own allowlisted recipients from its own allowance | **Documented**. Part 3 requirement: never mark a payment CONFIRMED from receipt existence alone; compare the receipt's policy, agent, amount and recipient with the intent |
| F2-06 | Low | Receipts are permanent: about 0.00202 SOL of rent per payment, growing linearly | **Documented** (PROTOCOL §5) |
| F2-07 | Info | A mint's freeze authority can freeze the vault account (for example USDC) | Documented trust assumption |
| F2-08 | Info | Unrestricted mode lets an agent pay any non-vault account, including its own | Owner opt-in; documented |
| F2-09 | Info | The `token_2022` crate feature is compiled only for Anchor codegen | Runtime rejection tested |
| F2-10 | Info | Four moderate npm advisories in dev-only `drizzle-kit` (bundled esbuild dev-server issue) | Not in the runtime; not fixed (the fix downgrades drizzle-kit) |

No critical or high findings remain open.

**Mutation testing on the program** (rebuilt `.so` per mutant): five defects were introduced and all five were detected:

| Mutation | Failing tests |
|---|---|
| Allowlist check removed | 2 |
| Vault-owned-recipient constraint removed | 1 |
| Backwards-clock daily reset | 1 |
| `<` instead of `<=` on the daily limit | 5 |
| Receipt existence check removed | 4 |

**Remaining limitations:** upgrade-authority trust; no external audit; the revocation race (a transaction landing before the revocation is valid); permanent receipt rent; classic SPL Token only.

## 4. Test results

Command run on 2026-11-27 after `npm run clean`; nothing is mocked.

| Suite | Class | Command | Passed | Failed | Skipped |
|---|---|---|---|---|---|
| Lint | static | `npm run lint` | — | 0 | — |
| Type check | static | `npm run typecheck` | — | 0 | — |
| Backend build | build | `npm run build` | — | 0 | — |
| Program build plus IDL | build | `npm run program:build`, `cmp target/idl/fuse.json packages/program-client/idl/fuse.json` | — | 0 | — |
| Rust policy unit tests | unit (host) | `npm run test:program:rust` | 9 | 0 | 0 |
| Program tests | **actual SVM execution** (LiteSVM, real `.so` and SPL Token) | `npm run test:program` | 52 | 0 | 0 |
| Backend chain over RPC | **actual Solana execution** (solana-test-validator 3.1.10) | `npm run test:chain` | 5 | 0 | 0 |
| Part 1 unit/HTTP | unit | `npm run test:unit` | 80 | 0 | 0 |
| Part 1 + Part 2 DB | real PostgreSQL 16 | `npm run test:db` | 83 | 0 | 0 |
| Migrations on a fresh database | real PostgreSQL | `npm run db:migrate` | 4/4 applied | — | — |
| Compromised-signer demonstration | **actual Solana execution** (validator) | `npm run demo:compromised-signer` | 11/11 steps | 0 | — |
| Mocked tests | — | — | 0 | — | — |
| Live external integrations / devnet | — | — | not performed | — | — |

That is **229 automated tests, all passing.** The program artifact is SBPF v0 with SHA-256 `1fb6d89a…c267e1`, reproduced identically by a clean rebuild.

## 5. Functional demonstration: compromised signer bypasses the API

Run `npm run program:build && npm run demo:compromised-signer`. The script starts a local validator (not devnet), creates the FUSE-DEV mint, a vault holding 100 tokens, and a 10/25/100 policy allowlisting the merchant. It then attacks with the **real agent key, directly against the program**.

The full output is in `docs/evidence/part2-compromised-signer.txt`, and the JSON with before/after state per step is in `part2-compromised-signer.json`. Observed results:

| Step | Program result | Vault balance (FUSE-DEV) | spentInDay |
|---|---|---|---|
| 1. Permitted 5-token payment | success | 100 → 95 | 0 → 5 |
| 2. 11 tokens | `ExceedsPerPaymentLimit` | 95 → 95 | unchanged |
| 3. 5 tokens to the attacker's wallet | `RecipientNotAllowed` | unchanged | unchanged |
| 3b. 5 tokens to the agent's own account | `RecipientNotAllowed` | unchanged | unchanged |
| 8. Duplicate payment ID, new signature and blockhash | `PaymentAlreadyProcessed` | unchanged | unchanged |
| 9. Four concurrent 8-token payments, 20 tokens remaining | 2 succeed, 2 `ExceedsDailyLimit` | 95 → 79 | 5 → 21 (≤ 25) |
| 4. 5 tokens over the cumulative daily limit | `ExceedsDailyLimit` | unchanged | unchanged |
| 6. Agent rewrites its own policy | `NotVaultOwner` | unchanged | unchanged |
| 7. Agent withdraws to itself | `NotVaultOwner` | unchanged | unchanged |
| 5a. Owner revokes the agent | success (confirmed) | unchanged | unchanged |
| 5b. Valid 1-token payment after revocation | `AgentRevoked` | unchanged | unchanged |

For every rejection, the script verified that the vault, merchant, attacker and agent token balances, all counters, and the policy limits were unchanged, and that no receipt was created. Transaction signatures from the local validator are recorded per step in the evidence files. They are local-ledger signatures and are **not** visible on any public explorer.

## 6. Blockers and outstanding issues

- **Missing dependencies and credentials:** none.
- **Devnet:** not deployed and not authorized.
- **Unverified:** behaviour on devnet; the CI workflow, which still covers Part 1 jobs only and has not been executed.
- **Deferred:** guardian (Part 4, optional), Token-2022, receipt archival.
- **Technical debt:** the `PaymentReceipt` decoder is hand-written because the account isn't in the IDL (tested against real receipts); Anchor CLI 1.2.0 requires the `anchor-lang = "1.2.0"` requirement string.

## 7. Readiness assessment

- Program builds: ✓.
- Vaults are program-controlled: ✓.
- Owners can deposit and withdraw: ✓.
- Agents get restricted delegated authority: ✓.
- Authorized payments succeed: ✓.
- Unauthorized payments fail on-chain: ✓.
- Counters stay correct: ✓.
- Replay and duplicate protection work: ✓.
- Revocation works: ✓.
- Direct backend-bypass attempts fail: ✓ (on a real validator).
- Actual execution evidence: ✓.
- Part 1 is intact: ✓ (80 unit and 83 DB tests).
- IDL verified, adversarial review done, critical and high findings fixed with regression tests, mutation testing done: ✓.

**Internal gate: PASSED.** No critical or high issues remain, no mandatory tests fail, and nothing blocks actual Solana execution. As authorized, I'm proceeding to Part 3.

Git: branch `feat/parts-2-3-protocol`. Commit hashes are recorded in IMPLEMENTATION_STATUS.md.
