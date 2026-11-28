# Fuse — Test Results

All results below were produced by actually running the commands on the development machine
(macOS, Node 24.19.0, PostgreSQL 16.15 local). Nothing is estimated.

## Part 1 — final regression run (2026-11-27)

| Suite | Class | Command | Passed | Failed | Skipped | Result |
|---|---|---|---|---|---|---|
| Lint | static | `npm run lint` | — | 0 errors | — | PASS |
| Type check (src + tests + shared) | static | `npm run typecheck` | — | 0 errors | — | PASS |
| Backend build | build | `npm run build` | — | 0 errors | — | PASS |
| Unit + HTTP (no database) | unit; HTTP with real DB outage | `npm run test:unit` | 80 | 0 | 0 | PASS |
| Database integration | real PostgreSQL 16 | `npm run test:db` | 81 | 0 | 0 | PASS |
| **Total automated tests** | | `npm test` | **161** | **0** | **0** | PASS (run twice, identical) |
| Migration verification (fresh DB, then re-run) | real PostgreSQL | `DATABASE_URL=…/fuse_migration_check npm run db:migrate` | 2 applied; re-run 0 applied | — | — | PASS |
| Live server demonstration | real HTTP server + real PostgreSQL | `FUSE_API_URL=http://127.0.0.1:3000 npm run demo:part1 -w @fuse/api` | 10/10 expectations | 0 | — | PASS — output in `evidence/part1-demo-output.txt` |
| Dev seed | real services + PostgreSQL | `npm run db:seed` | — | — | — | PASS |
| Server log credential scan after demo | live | `grep` for full credential patterns in server log | 0 matches | — | — | PASS |
| Actual Solana execution | — | — | — | — | — | N/A in Part 1 (no on-chain code yet) |
| Live external integrations | — | — | — | — | — | N/A in Part 1 |
| Mocked tests | — | — | 0 | — | — | None exist |
| CI workflow (`.github/workflows/ci.yml`) | — | — | — | — | — | **Not executed** (push not authorized) |

### Per-file breakdown

| File | Class | Tests |
|---|---|---|
| packages/shared/src/amounts.test.ts | unit | 15 |
| apps/api/tests/unit/config.test.ts | unit | 23 |
| apps/api/tests/unit/credentials.test.ts | unit | 12 |
| apps/api/tests/unit/http-foundation.test.ts | HTTP, no DB (real outage) | 16 |
| apps/api/tests/unit/permissions.test.ts | unit | 2 |
| apps/api/tests/unit/redact.test.ts | unit | 5 |
| apps/api/tests/unit/wallet-signature.test.ts | unit (real Ed25519) | 7 |
| apps/api/tests/integration/migrations.test.ts | real PostgreSQL | 5 |
| apps/api/tests/integration/constraints.test.ts | real PostgreSQL (raw SQL) | 11 |
| apps/api/tests/integration/auth.test.ts | real PostgreSQL + real Ed25519 | 23 |
| apps/api/tests/integration/organizations.test.ts | real PostgreSQL | 11 |
| apps/api/tests/integration/agents.test.ts | real PostgreSQL + real Ed25519 | 14 |
| apps/api/tests/integration/api-keys.test.ts | real PostgreSQL | 16 |
| apps/api/tests/integration/secret-redaction.test.ts | real PostgreSQL + log capture | 1 |

Durations: unit ≈ 0.8 s, db ≈ 3.7 s (7 files in parallel, each on its own cloned database).

### Mutation checks (do the tests detect real regressions?)

Each security-critical line was temporarily broken, the relevant suite run, and the code restored.

| Mutation | Suite | Result |
|---|---|---|
| Challenge consumption no longer requires `consumed_at IS NULL` (replay allowed) | auth.test.ts | 3 tests failed — detected |
| Challenge expiry check disabled | auth.test.ts | 2 tests failed — detected |
| API key digest mismatch ignored | api-keys.test.ts | 1 test failed — detected |
| Role permission check disabled | organizations + agents + api-keys | 5 tests failed — detected |

### Issues found and fixed during Part 1 verification

| # | Found by | Issue | Fix | Regression coverage |
|---|---|---|---|---|
| 1 | Live server smoke test | Process crash on first request: pino runs `formatters.log` before serializers; deep redaction copied the Fastify Request into a plain object, dropping the `url` getter, and the serializer threw | Redaction leaves class instances to dedicated serializers; serializers made non-throwing | `redact.test.ts` (class instances), every HTTP test with logging enabled |
| 2 | Self-review | A client attaching a stale/revoked session token to sign-in requests got `SESSION_EXPIRED` and could not sign in again | Sign-in never evaluates credentials; `link_wallet` authenticates on demand | `auth.test.ts` stale-token regression |
| 3 | Unit test | Config errors reported list entries as `CORS_ALLOWED_ORIGINS.0` | Variable name reported; entry index moved into message | `config.test.ts` |
| 4 | Self-review | API-key prefix retry after a unique violation would have run in an aborted transaction | Each insert attempt runs in a SAVEPOINT | covered indirectly (collision not reproducible) |
| 5 | Self-review | `<> NULL` comparison in a key-availability query would never match | Explicit `ne()` branch | agents disjointness/conflict tests |
| 6 | Lint | `CryptoKey`/`CryptoKeyPair` types from `@solana/keys` silently resolved to `any` (hidden by `skipLibCheck`) | Global type aliases to Node's `webcrypto` types | typecheck + lint now strict on those call sites |
| 7 | Review | `updated_at` trigger would bump on every activity heartbeat | Trigger ignores `last_observed_at` / `last_used_at`-only changes | `constraints.test.ts` trigger test |

## Part 2 — internal verification gate (2026-11-27)

Full detail: `docs/evidence/PART_2_REPORT.md` §4. Run after `npm run clean`.

| Suite | Class | Command | Passed | Failed | Skipped |
|---|---|---|---|---|---|
| Lint / typecheck / build / program build + IDL cmp | static/build | `npm run lint`, `npm run typecheck`, `npm run build`, `npm run program:build` | — | 0 | — |
| Rust policy unit tests | unit (host) | `npm run test:program:rust` | 9 | 0 | 0 |
| Program tests | actual SVM execution (LiteSVM + real fuse.so + SPL Token) | `npm run test:program` | 52 | 0 | 0 |
| Backend chain client | actual Solana execution over JSON-RPC (solana-test-validator 3.1.10) | `npm run test:chain` | 5 | 0 | 0 |
| Unit / HTTP (Part 1 regression) | unit | `npm run test:unit` | 80 | 0 | 0 |
| Database integration (Parts 1–2) | real PostgreSQL 16 | `npm run test:db` | 83 | 0 | 0 |
| Fresh-database migrations | real PostgreSQL | `npm run db:migrate` | 4 applied | — | — |
| Compromised-signer demonstration | actual Solana execution (validator) | `npm run demo:compromised-signer` | 11/11 steps | 0 | — |

Total automated: **229 passed, 0 failed, 0 skipped.** Mocked tests: none.

Program mutation testing (rebuilt .so per mutant): allowlist check removed → 2 failures; vault-owned
recipient constraint removed → 1; backwards-clock reset → 1; daily `<` vs `<=` → 5; receipt check
removed → 4. All detected. Genuine program rebuilt afterwards (IDL byte-identical, sha256
`1fb6d89a325f6f39d8096812f6edbb6c5842db33d370f7e7211425d26dc267e1`, reproducible from clean).

Issues found and fixed in Part 2: F2-01 type confusion in chain reads (High), F2-02 bigint error
index not parsed (Medium), F2-03 harness relying on signature dedup (test integrity) — each with a
regression test. Toolchain issue found and resolved: Anchor 1.2 defaults to SBPF v3 (D-019).

## Part 3 and final cumulative verification (2026-11-27)

Full detail: `docs/evidence/PART_3_REPORT.md` §4 and `PARTS_2_3_INTEGRATION_REPORT.md` §5.

| Suite | Class | Command | Passed | Failed | Skipped |
|---|---|---|---|---|---|
| Lint / typecheck / build / program build + IDL cmp | static/build | `npm run lint` · `npm run typecheck` · `npm run build` · `npm run program:build` | — | 0 | — |
| Rust policy units | unit (host) | `npm run test:program:rust` | 9 | 0 | 0 |
| Unit / HTTP | unit | `npm run test:unit` | 89 | 0 | 0 |
| Database integration | real PostgreSQL 16 | `npm run test:db` | 85 | 0 | 0 |
| Program | actual SVM (LiteSVM) | `npm run test:program` | 52 | 0 | 0 |
| Chain client | actual Solana over RPC | `npm run test:chain` | 5 | 0 | 0 |
| End-to-end | actual Solana + PostgreSQL + HTTP + SDK (RPC faults simulated by proxy where labelled) | `npm run test:e2e` | 31 | 0 | 0 |
| Migrations (fresh, then re-run) | real PostgreSQL | `npm run db:migrate` ×2 | 6 / 0 applied | — | — |
| Combined demonstration | actual Solana + DB + API + SDK | `npm run demo:e2e` | 16/16 steps | 0 | — |
| Compromised-signer demonstration | actual Solana | `npm run demo:compromised-signer` | 11/11 | 0 | — |

**Total: 271 passed, 0 failed, 0 skipped.** Mocked tests: none. Devnet/live external: not performed.

Issues found and fixed in Part 3: F3-01 in-flight signer rebinding left payments unresolvable
(Medium; regression test proven to fail without the fix); F3-02 attempt constraint rejected
unsigned expiry → 500 (Medium; found by the real-expiry e2e test; DB regression test).

## Part 4 — internal verification gate (2026-11-28)

Full detail: `docs/evidence/PART_4_REPORT.md` §4.

| Suite | Class | Command | Passed | Failed | Skipped |
|---|---|---|---|---|---|
| Lint / typecheck | static | `npm run lint` · `npm run typecheck` | — | 0 | — |
| Rust policy units | unit (host) | `npm run test:program:rust` | 9 | 0 | 0 |
| Unit / HTTP (incl. **mocked** AI provider, Firecrawl transport, DNS resolver) | unit + mocked | `npm run test:unit` | 164 | 0 | 0 |
| Database integration | real PostgreSQL 16 | `npm run test:db` | 99 | 0 | 0 |
| Program | actual SVM (LiteSVM) | `npm run test:program` | 52 | 0 | 0 |
| Chain client | actual Solana over RPC | `npm run test:chain` | 5 | 0 | 0 |
| End-to-end (incl. 9 security tests with **mocked AI** and fixture content; financial protocol real) | actual Solana + PostgreSQL + HTTP + SDK | `npm run test:e2e` | 40 | 0 | 0 |
| Migrations | real PostgreSQL | via `test:db` (fresh database, 8 migrations, idempotent re-run) | 8 / 0 | — | — |
| Agentic threat demonstration (mocked AI, fixtures, real chain) | actual Solana + DB + API + SDK | `npm run demo:agentic-threat` | 8/8 steps | 0 | — |
| Live provider check | live external | `npm run verify:live` | — | — | **unverified** (no credentials) |

**Total automated: 369 passed, 0 failed, 0 skipped** (Part 1–3 suites included and unchanged in
behaviour). Mocked tests are labelled in their names/headers and are never used to claim live
integration.

Mutation checks (Part 4) — each control deliberately broken, suite re-run, restored:

| Mutant | Detected by | Result |
|---|---|---|
| M1 required mode does not fail closed | `e2e/security` | 2 tests failed ✔ |
| M2 security mode writable by any member | `integration/security` | 1 test failed ✔ |
| M3 SSRF: DNS-resolved private addresses allowed | `unit/research` | 1 test failed ✔ |
| M4 AI output schema not strict | `unit/security-engine` | 1 test failed ✔ |
| M5 AI `ALLOW` suppresses heuristic blocks | `e2e/security` | 4 tests failed ✔ |

Issues found and fixed in Part 4 (internal review; regression tests added):

| ID | Severity | Finding | Fix / test |
|---|---|---|---|
| F4-01 | Medium | Activity feed and audit-log cursors carried ms timestamps vs µs column precision: events could be repeated (feed) or skipped (audit pages) | Compare/order at ms precision; e2e feed "no repeats" |
| F4-02 | Medium | Session/challenge purge bound a `Date` in raw SQL → every maintenance run would fail | ISO binding; DB purge test |
| F4-03 | Medium | Default AI timeout (20 s) > SDK request timeout (15 s): in required mode a hung provider surfaced as a client timeout instead of a fail-closed BLOCKED | AI 10 s, SDK 30 s (D-041); found by the demonstration |
| F4-04 | Low | Risk bands rejected the specification's own example (HIGH, 85) | Bands 0–29/30–59/60–89/90–100 (D-035); schema test |
| F4-05 | Low | AI prompt presented agent-supplied purpose/task as trusted facts | Split `factsComputedByFuse` / `agentDeclared`; unit test |
| F4-06 | Medium | CORS allow-list lacked `PUT` → browsers could not call the owner-only settings endpoint | Added; HTTP preflight test |
| F4-07 | Medium | Cost-bearing endpoints (AI analyze, Firecrawl research) only under the global rate limit | Per-route limit (≤ 30/window); DB test |

## Part 5 — final cumulative verification (2026-11-28)

The run started from `npm run clean`; the log is `docs/evidence/final-verification-log.txt`.

| Suite | Passed | Failed | Skipped |
|---|---|---|---|
| Rust 9 · unit 165 · PostgreSQL 101 · LiteSVM 52 · validator RPC 5 · end-to-end 41 | **373** | 0 | 0 |

Other checks:

- **Static and build:** lint, typecheck and build pass.
- **Program:** the build hash is unchanged; the IDL and client show no drift.
- **Migrations:** 8 applied, then 0.
- **OpenAPI:** unchanged; check passed (60 paths).
- **Dependencies:** `npm audit` reports 0 vulnerabilities.
- **Secrets:** the scan is clean.
- **Demonstrations:** compromised signer 11/11, combined 16/16, agentic threat 8/8, hackathon A–G
  all passed.
- **Live AI, Firecrawl and devnet:** unverified (no credentials or network). Hosted CI was not executed.

Part 5 findings: SR-01 – SR-05 (docs/SECURITY_REVIEW.md); none critical or high.
