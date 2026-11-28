# Fuse — Test Strategy

## 1. Principles

- Tests assert security properties, not line counts. Each control in THREAT_MODEL.md maps to a
  test that would fail if the control were removed (verified by mutation checks, §5).
- Every test result is reported in one of these classes, never conflated:

| Class | Meaning | Part 1 |
|---|---|---|
| Unit | Pure logic, no I/O | ✓ |
| HTTP (no database) | In-process Fastify via `inject`; where a dependency is involved the outage is **real** (unroutable DB URL), never a mock | ✓ |
| Real database integration | Real PostgreSQL 16; per-file isolated databases | ✓ |
| Live server demonstration | Real HTTP server + real PostgreSQL, scripted (`demo:part1`) | ✓ |
| Actual Solana execution | Program executed by a real SVM: LiteSVM (`program`), solana-test-validator over RPC (`chain`, `e2e`) | ✓ (Parts 2–3) |
| End-to-end | Real HTTP API + real PostgreSQL + real validator + SDK (`e2e`) | ✓ (Part 3) |
| Simulated RPC faults | Transport faults injected by `tests/e2e/rpc-proxy.ts` in front of the REAL validator; labelled in test names | ✓ (Part 3) |
| Live external integration | Real third-party services (AI provider, Firecrawl, devnet) | `npm run verify:live`, only with credentials — **unverified in this environment** |
| Mocked | Explicitly labelled; never used to claim integration | Part 4: AI provider (`ScriptedAiProvider`, `live: false`), Firecrawl HTTP transport (unit), DNS resolver (unit) |
| Controlled fixture | Labelled demonstration content (`fixture://`, provenance `fixture`) | Part 4 research / attack harness |

- No mocked database behaviour is ever presented as PostgreSQL verification; no mocked
  blockchain execution is ever presented as Solana integration.
- Cryptography is real: test wallets are WebCrypto Ed25519 keypairs; signatures are genuine.
- Time is controlled through an injected `ManualClock`, never by sleeping.
- Skipped tests are reported, never hidden. Database tests fail loudly (not skip) if PostgreSQL is
  unavailable.

## 2. Infrastructure

- `vitest.config.ts` defines the projects `unit`, `db`, `program` (LiteSVM), `chain` and `e2e`
  (solana-test-validator).
- `db` global setup creates a migrated **template** database once per run; each test file clones
  it with `CREATE DATABASE … TEMPLATE` (with retry, since PostgreSQL forbids concurrent clones of
  one template) and drops it afterwards (`WITH (FORCE)`). Files run in parallel and are isolated.
- `TEST_DATABASE_ADMIN_URL` (default `postgres://localhost:5432/postgres`) selects the server.
- `tests/helpers/harness.ts` builds the real app with an injected database, clock and log capture
  stream, plus flow helpers (sign in, create org/agent/key, add member, seed two tenants).

## 3. Part 1 coverage map (spec §1.8)

| Requirement | Tests |
|---|---|
| Environment validation | `unit/config.test.ts` (defaults, missing vars, 12 invalid values, independent peppers, no secret echo, 5 production hardening rules) |
| Health and readiness | `unit/http-foundation` (503 with real DB outage), `integration/migrations` (pending → ready) |
| Request validation / error handling | `unit/http-foundation` (field paths, malformed JSON, 415, 413, 404 envelope, internal error hiding), error mapping |
| Wallet signature verification | `unit/wallet-signature` (genuine, wrong message, wrong key, tampered, truncated, malformed, PDA) |
| Expired / replayed challenges, invalid signatures | `integration/auth` (expiry, exact expiry instant, replay, 8-way concurrent replay, foreign key, modified message, nonce swap, burn on failure, domain binding, action binding) |
| Authentication | `integration/auth` (sessions, expiry, logout, forged tokens, stale token regression), principal-type separation |
| Organization isolation / cross-org access | `integration/organizations`, `integration/agents`, `integration/api-keys` (404 on every cross-tenant route) |
| Role authorization | `unit/permissions` (exhaustive matrix), integration operator/owner cases, self-promotion, demoted owner re-authorization |
| Agent registration / ownership | `integration/agents` (create, validation, uniqueness, pagination, disable/enable, signer-key PoP, disjointness) |
| API key creation / validation / rotation / revocation / expiry | `integration/api-keys` (one-time secret, digest-only storage, uniform failures, expiry, grace rotation, concurrent rotation, cap under concurrency, disabled agent, cross-agent key ids) |
| Database constraints | `integration/constraints` (raw SQL against every CHECK/UNIQUE/FK, append-only audit, triggers), `integration/migrations` (timestamptz everywhere, no float columns) |
| Secret redaction | `unit/redact`, `integration/secret-redaction` (captured logs + DB dump scanned after real flows, incl. secrets in query strings) |
| Financial serialization foundation | `packages/shared/src/amounts.test.ts` (u64 range, canonical strings, precision beyond 2^53, checked arithmetic) |

## 4. Commands

```bash
npm run lint          # ESLint (strict type-checked)
npm run typecheck     # tsc --noEmit over src + tests + shared
npm run build         # tsc -b (shared, api)
npm run test:unit     # unit + HTTP (no database)
npm run test:db       # real PostgreSQL integration
npm test              # unit + db
npm run test:all      # rust, unit, db, program (LiteSVM), chain (validator), e2e
npm run db:migrate    # apply migrations to DATABASE_URL
npm run demo:part1 -w @fuse/api   # against a running server (FUSE_API_URL)
```

## 5. Mutation checks

Security-critical lines were deliberately broken and the relevant suite re-run to prove the tests
detect the regression (results in TEST_RESULTS.md): challenge single-use, challenge expiry, API key
digest comparison, role permission check.

## 6. Part 4 coverage map (spec §4.9)

| Requirement | Tests |
|---|---|
| Deterministic security rules, risk signals | `unit/security-engine` (behavioral thresholds, scanner families, recipient checks); e2e policy-block + incidents |
| AI output schema validation | `unit/security-engine` (valid shape + 14 rejection cases, invalid JSON, oversized) |
| AI provider timeouts / outages / malformed | `unit/security-engine` (MOCKED: hang → deadline, outage, rate limit, configuration, refusal, schema violation); e2e required mode |
| Required vs advisory failure behaviour | `e2e/security` (required: hang, prose, out-of-range, BLOCK → blocked; advisory: outage recorded, BLOCK flagged not blocked; deterministic_only: no call) |
| Prompt-injection detection | `unit/security-engine` (patterns, zero-width/NFKC obfuscation); e2e poisoned fixture |
| Security-analysis prompt injection | `unit/security-engine` (delimiter fencing, agent-declared vs facts); e2e "AI fooled" → still blocked |
| Mode cannot be downgraded by agents | `integration/security` (operator 403, agent 403 WRONG_PRINCIPAL_TYPE); e2e strict body 400 ×3 |
| AI cannot override on-chain policy | e2e (`EXCEEDS_PER_PAYMENT_LIMIT` with AI ALLOW, AI skipped) |
| Incident creation, authorization, filtering | `integration/security` (dedup/flood, filters, pagination, tenant 404, agent 403, triage transitions, DB triggers/constraints, summary); e2e incident types/origins |
| Dashboard aggregation and isolation | e2e (overview/spending/security/agents/vaults values vs live chain; outsider 404 ×6; agent 403; activity order + cursor) |
| Emergency controls | e2e (backend effective now; on-chain prepared not effective; direct still works until owner signs; then AgentRevoked); demo step 8 (pause) |
| SSRF protection | `unit/research` (16 URL rejections, private/mapped IP classification, DNS-resolved private addresses) |
| Transaction orchestration ↔ security analysis | e2e (blocked requests never signed, balances unchanged, security summary on payments); full prior e2e suite unchanged |
| External transaction visibility | e2e indexer (direct success/failure recorded, origin attribution, idempotent re-ticks) |
| Operational | `integration/security` (session/challenge purge, pepper rotation, research rate limit); `unit/http-foundation` (CORS PUT) |

Mutation checks (Part 4): owner-only mode, SSRF DNS check, schema strictness, required-mode fail
closed, AI-cannot-suppress-heuristics — each broken deliberately and detected (TEST_RESULTS.md).

## 7. Later stages

Part 2 adds Rust/Anchor tests with actual SVM execution for every adversarial case, asserting
token balances and counters unchanged on rejection. Part 3 adds fault-injection at the RPC
boundary (outage, timeout after submit, expired blockhash) against a real local validator, worker
restart tests, and SDK integration tests. Part 4 mocks AI providers deterministically (labelled
mocked) and separately verifies live providers when credentials exist. Every stage re-runs the
cumulative regression suite.
