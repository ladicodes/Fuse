# Fuse — Implementation Status

> Read this first when resuming work (new session or after context compaction), together with
> `MASTER_SPECIFICATION.md`, `DECISIONS.md` and `TEST_RESULTS.md`.
> **Never assume a stage is approved unless its approval is recorded below.**

| Field | Value |
|---|---|
| Current stage | Part 1 — Architecture and Backend Foundation |
| Current stage state | Implementation finished; awaiting independent review |
| Completed stages | Part 1 (implementation complete, not yet approved) |
| Approved stages | **None** |
| Pending stages | Part 2, Part 3, Part 4, Part 5 |
| Next authorized action | **None.** Wait for explicit approval ("Part 1 approved. Proceed to Part 2.") or corrections to Part 1 |
| Git | Local repo initialized during Part 1. Branch `feat/part-1-foundation`; Part 1 implementation commit `0c7a525`. No remote; nothing pushed; `main` has no commits |

## Approval log

| Date | Stage | Decision | Recorded by |
|---|---|---|---|
| — | — | No approvals yet | — |

## Implemented functionality (Part 1)

- Fastify 5 API with env validation, typed config, pino logging with layered secret redaction,
  request ids, centralized error envelope + stable codes, Zod validation and allow-list response
  serialization, CORS allow-list, helmet, body limit, JSON-only, rate limiting (global + auth),
  `/health`, `/ready` (DB + migration status), OpenAPI 3.1 (`/docs/json`, UI `/docs`), graceful shutdown.
- PostgreSQL schema (9 tables, 2 migrations), constraints, triggers (updated_at, append-only audit),
  migration tooling, readiness migration check, dev seed via real flows, per-file test isolation.
- Wallet authentication: SIWS-style challenges bound to domain, URI, chain, action, nonce, principal
  and expiry; atomic single-use consumption; Ed25519 verification; opaque sessions (digest-stored),
  logout, profile, wallet linking.
- Organizations, memberships (add by verified wallet, role change, removal), owner/operator RBAC,
  last-owner protection under concurrency, 404 tenant isolation, audit log API.
- Agent registry (create, list with pagination/filter, get, update, disable/enable), signer-key
  association with proof of possession, human-wallet/agent-key disjointness.
- Agent API keys: creation (secret once), listing, rotation (immediate or grace ≤ 24 h, one successor),
  idempotent revocation, expiry, active-key cap, agent-scoped authentication, activity tracking.
- `@fuse/shared`: u64 base-unit amount codec and checked arithmetic, error code registry, envelopes.

## Test results (summary)

161 automated tests: 80 unit/HTTP (no DB) + 81 real PostgreSQL — 161 passed, 0 failed, 0 skipped.
Lint, typecheck, build pass. Live-server demo passes. Details: `TEST_RESULTS.md`.

## Architectural decisions

See `DECISIONS.md` (D-001…D-018). Key ones: native SIWS auth + opaque sessions (D-004), HMAC-digest
credentials (D-005), strict principal separation (D-006), PoP for agent keys (D-008), wallet/agent
key disjointness (D-009), receipt-PDA replay protection proposed for Part 2 (D-014).

## Known limitations

- No Solana program, vaults, policies or payments yet (Part 2+). `onChainAuthority` is always
  `not_delegated`.
- Rate limiting is per process (in-memory store); requires `TRUST_PROXY=true` behind a proxy.
- Expired challenges/sessions are not purged (planned with the Part 3 worker).
- No pepper rotation/versioning; changing a pepper invalidates all sessions or keys.
- Organization invitations for users who never signed in, wallet unlinking and session listing are
  deferred.
- Docker support not provided (Docker not installed; would be unverifiable).
- CI workflow authored but never executed (no push authorized).
- No external security audit.

## Outstanding issues

None known for Part 1 scope.

## Required credentials

| Stage | Credential | Status |
|---|---|---|
| Part 1 | None external. Local `.env` with generated peppers (gitignored) | Satisfied |
| Part 2 | Local validator: none. Devnet: funded devnet keypair (only with authorization) | Not needed yet |
| Part 4 | AI provider API key; Firecrawl API key | Not provided — live verification will be reported as unverified if absent |
| Part 5 | Devnet deployment authorization + funded deployer | Not provided |

## Environment notes for Part 2

Anchor CLI 1.2.0, solana-cli 3.1.10 (Agave), cargo-build-sbf platform-tools v1.52 (rustc 1.89.0),
host rustc 1.98.1 — compatibility to be verified with a minimal build at the start of Part 2.
`~/.config/solana/id.json` exists (not read or used). Solana CLI points at devnet by default;
Part 2 local tests must target a local validator/LiteSVM explicitly.
