# Fuse — Implementation Plan

Source of truth: `docs/MASTER_SPECIFICATION.md` (verbatim copy of `prompt.md`). Each stage ends at
a mandatory approval gate; no stage starts without explicit written approval recorded in
`IMPLEMENTATION_STATUS.md`.

## Stage overview

| Stage | Name | Status |
|---|---|---|
| 1 | Architecture and Backend Foundation | **Approved** |
| 2 | Solana Vault and Financial Policy Engine | **Approved** |
| 3 | Transaction Infrastructure and Developer SDK | **Approved** |
| 4 | AI Security Engine, Incidents and Dashboard APIs | **Implemented — internal gate passed** (PART_4_REPORT.md) |
| 5 | Integration, Security Audit and Final Verification | **Implemented — awaiting final independent review** (PART_5_REPORT.md) |

## Part 1 — delivered scope

- Workspace: npm workspaces (`@fuse/shared`, `@fuse/api`), strict TypeScript 6.0 (ESM, NodeNext),
  ESLint 10 + typescript-eslint strict-type-checked, Vitest 5 (unit and db projects).
- Fastify 5 app: env validation, config, pino logging with redaction, request ids, error envelope,
  Zod validation + allow-list serialization, CORS, helmet, body limit, rate limiting, health,
  readiness (DB + migration status), OpenAPI 3.1, graceful shutdown.
- PostgreSQL schema (9 tables) via 2 forward-only migrations; triggers; dev seed through real flows.
- Wallet authentication (SIWS-style, single-use, expiring, domain/action/nonce bound), sessions,
  profiles, wallet linking.
- Organizations, memberships, owner/operator roles, tenancy isolation, last-owner protection.
- Agent registry; signer-key association with proof of possession; human/agent key disjointness.
- Agent API keys: create, list, rotate (immediate / grace), revoke, expiry, cap, agent-scoped auth.
- Append-only audit log with tenant-scoped paginated read API.
- Docs: architecture, threat model, API contract, test strategy, decisions, status, results.
- Demonstration script `npm run demo:part1 -w @fuse/api`; CI workflow (authored, not executed).

## Part 2 — plan (pending approval)

1. Verify Anchor 1.2 / Agave 3.1 / platform-tools (rustc 1.89) compatibility with a minimal
   program build before writing protocol code; record versions.
2. `programs/fuse`: state (`Vault`, `AgentPolicy`, `PaymentReceipt`), errors, events, constants,
   instructions per ARCHITECTURE §7. Bounded sizes, account versioning, checked arithmetic.
3. Tests with actual execution (LiteSVM or `solana-test-validator` + Anchor tests): every positive
   and adversarial case in spec §2.7, asserting balances and counters unchanged on rejection.
4. Backend blockchain foundation (`apps/api/src/blockchain`): typed client on `@solana/kit`
   (Codama-generated from the IDL, if compatible — D-015), PDA derivation, account decoding,
   instruction builders, program-error mapping, amount serialization.
5. Migrations: `vaults`, `policy_snapshots` (cache only).
6. Re-run Part 1 regression.

## Part 3 — plan

Vault/policy prepare APIs (owner-signed), admin transaction tracking, payment request model and
state machine, intent binding and message validation, simulation, submission, confirmation,
reconciliation worker (`FOR UPDATE SKIP LOCKED`, restart-safe, idempotent), idempotency, TypeScript
SDK with external signer, examples (app, agent, unauthorized attempt), end-to-end against the
real program and PostgreSQL. Expired-challenge/session purge job lands with the worker.

## Part 4 — plan

Deterministic security engine (reason codes; guaranteed vs heuristic), provider-independent LLM
analysis with strict schema validation and modes (deterministic-only / advisory / required),
Firecrawl demo with SSRF-safe fetching and deterministic attack harness, incidents, owner
emergency controls (and guardian only if securely testable), dashboard APIs from real data,
activity feed (polling/SSE), webhooks if time permits.

## Part 5 — plan

Delivered: integration audit, demonstration scenarios A–G (`npm run demo:hackathon`), internal
adversarial review (`SECURITY_REVIEW.md`), full regression, devnet readiness (`DEPLOYMENT.md`,
read-only preflight; no deployment), `FRONTEND_INTEGRATION.md`, README and quickstart,
`HACKATHON_DEMO.md`, CI jobs, dependency advisory fix.

## Explicitly deferred (unless authorized)

Token-2022 and multiple mints per vault; rolling spending windows; general smart-wallet features;
arbitrary CPI; x402; org invitations for never-signed-in users; wallet unlinking; session
management UI/API; distributed rate-limit store; pepper/key-version rotation; Docker images
(Docker not installed locally — would be unverified); frontend implementation.
