# Fuse — API Contract

> Part 1 endpoints are **implemented**. The machine-readable contract generated from the same Zod
> schemas that validate requests and serialize responses is `docs/openapi.json`
> (`npm run openapi:export -w @fuse/api`), also served at `GET /docs/json` when docs are enabled.
> Planned endpoints (§6) are the agreed shape for later stages and do not exist yet.

## 1. Conventions

- Base path `/api/v1`; JSON only (`Content-Type: application/json`, otherwise `415`).
- Authentication: `Authorization: Bearer <token>` only. Credentials in query strings are ignored.
  - User session: `fuse_sess_…` (from wallet sign-in). Agent key: `fuse_ak_<prefix>_<secret>`.
- Every response carries `x-request-id` (an inbound well-formed `x-request-id` is honoured).
- Timestamps: ISO-8601 UTC strings (`2026-11-27T12:49:54.681Z`).
- Identifiers: UUID strings. Solana addresses: base58 strings.
- **Financial amounts** (from Part 2): canonical decimal strings of integer base units
  (`"5000000"`), `0 ≤ x ≤ 18446744073709551615`; never JSON numbers, never decimals.
- Collections: keyset pagination `?limit=1..100&cursor=<opaque>` → `meta.nextCursor` (null at end).
- `Cache-Control: no-store` on all responses.
- Rate limits: global per IP (`RATE_LIMIT_MAX` / window) and a stricter per-IP limit on wallet
  challenge/verify and signer-key routes (`AUTH_RATE_LIMIT_MAX`). `/health`, `/ready` exempt.
- Request body limit: `BODY_LIMIT_BYTES` (default 64 KiB) → `413`.

## 2. Envelopes

```json
{ "data": { } }
{ "data": [ ], "meta": { "nextCursor": "eyJ0Ijoi…", "limit": 25 } }
{ "error": { "code": "VALIDATION_ERROR", "message": "Request validation failed", "requestId": "…",
             "details": [ { "path": "body.address", "message": "must be a valid base58-encoded Solana address" } ] } }
```

Clients branch on `error.code`, never on `message`. Internal errors always return
`{ "code": "INTERNAL_ERROR", "message": "An unexpected error occurred" }` — no stack traces or
internal messages in any environment. Exception: `/ready` returns its readiness body for both 200
and 503 so probes and humans can see which check failed.

## 3. Error codes (stable)

| Code | HTTP | When |
|---|---|---|
| VALIDATION_ERROR | 400 | Schema validation failed (`details[]` lists paths) |
| INVALID_REQUEST_BODY | 400 | Body is not parseable JSON |
| UNSUPPORTED_MEDIA_TYPE | 415 | Non-JSON content type |
| PAYLOAD_TOO_LARGE | 413 | Body exceeds limit |
| UNAUTHENTICATED | 401 | No credentials |
| INVALID_CREDENTIALS | 401 | Malformed/unknown token or key (uniform; no detail) |
| SESSION_EXPIRED | 401 | Session expired or revoked (logout) |
| API_KEY_EXPIRED / API_KEY_REVOKED | 401 | Disclosed only after the key's secret has been proven |
| CHALLENGE_NOT_FOUND | 401 | Unknown challenge, wrong action/agent, or foreign domain/cluster |
| CHALLENGE_EXPIRED | 401 | Past `expiresAt` (challenge is still consumed) |
| CHALLENGE_ALREADY_USED | 401 | Replay — challenges are single-use, even after a failed attempt |
| INVALID_SIGNATURE | 401 | Signature does not verify for the stored message and address |
| WRONG_PRINCIPAL_TYPE | 403 | Agent key on a user endpoint, or session on an agent endpoint |
| FORBIDDEN | 403 | Member whose role lacks the permission |
| CHALLENGE_PRINCIPAL_MISMATCH | 403 | Challenge belongs to another user |
| AGENT_DISABLED | 403 | Valid key, but the agent's off-chain status is `disabled` |
| NOT_FOUND | 404 | Missing **or not accessible** (cross-tenant access is indistinguishable) |
| ROUTE_NOT_FOUND | 404 | No such route |
| CONFLICT | 409 | Generic state conflict (e.g. already rotated, agent disabled) |
| WALLET_ALREADY_LINKED | 409 | Wallet belongs to a user already |
| PUBLIC_KEY_IN_USE | 409 | Key bound to another agent, a human wallet used as agent key, or vice versa |
| AGENT_NAME_TAKEN | 409 | Case-insensitive duplicate in the organization |
| MEMBER_ALREADY_EXISTS | 409 | Duplicate membership |
| LAST_OWNER | 409 | Would leave the organization without an owner |
| API_KEY_LIMIT_REACHED | 409 | Active-key cap per agent (`API_KEY_MAX_ACTIVE_PER_AGENT`) |
| API_KEY_NOT_ACTIVE | 409 | Rotating a revoked/expired key |
| RATE_LIMITED | 429 | With `retry-after` |
| SERVICE_UNAVAILABLE | 503 | Reserved for dependency failures surfaced to clients |
| INTERNAL_ERROR | 500 | Anything unexpected |

## 4. Part 1 endpoints

Legend — Auth: `none`, `user` (session), `agent` (API key). Role: minimum org role.

| Method & path | Auth | Role | Success |
|---|---|---|---|
| GET `/health` | none | — | 200 liveness |
| GET `/ready` | none | — | 200 ready / 503 not_ready |
| POST `/api/v1/auth/wallet/challenge` | none (`sign_in`) / user (`link_wallet`) | — | 201 challenge |
| POST `/api/v1/auth/wallet/verify` | none (`sign_in`) / user (`link_wallet`) | — | 200 session or wallet |
| GET `/api/v1/auth/me` | user | — | 200 user, wallets, memberships, session |
| PATCH `/api/v1/auth/me` | user | — | 200 user |
| POST `/api/v1/auth/logout` | user | — | 200 `{revoked:true}` |
| POST `/api/v1/organizations` | user | — (creator becomes owner) | 201 organization |
| GET `/api/v1/organizations` | user | — | 200 caller's organizations |
| GET `/api/v1/organizations/:id` | user | operator | 200 organization (+ caller role) |
| PATCH `/api/v1/organizations/:id` | user | owner | 200 organization |
| GET `/api/v1/organizations/:id/members` | user | operator | 200 members |
| POST `/api/v1/organizations/:id/members` | user | owner | 201 member |
| PATCH `/api/v1/organizations/:id/members/:userId` | user | owner | 200 member |
| DELETE `/api/v1/organizations/:id/members/:userId` | user | owner | 200 `{removed:true}` |
| GET `/api/v1/organizations/:id/audit-events` | user | operator | 200 page of audit events |
| POST `/api/v1/agents` | user | operator | 201 agent |
| GET `/api/v1/agents?organizationId=&status=&limit=&cursor=` | user | operator | 200 page of agents |
| GET `/api/v1/agents/:id` | user | operator | 200 agent |
| PATCH `/api/v1/agents/:id` | user | operator (re-enable: owner) | 200 agent |
| POST `/api/v1/agents/:id/signer-key/challenge` | user | owner | 201 challenge |
| POST `/api/v1/agents/:id/signer-key/verify` | user | owner | 200 agent |
| POST `/api/v1/agents/:id/api-keys` | user | owner | 201 `{apiKey, secret}` |
| GET `/api/v1/agents/:id/api-keys` | user | operator | 200 page of keys (no secrets) |
| POST `/api/v1/agents/:id/api-keys/:keyId/rotate` | user | owner | 201 `{apiKey, secret, previous}` |
| DELETE `/api/v1/agents/:id/api-keys/:keyId` | user | operator | 200 key (idempotent) |
| GET `/api/v1/agent/me` | agent | — | 200 `{agent, apiKeyId}` |

Refinements versus the specification's endpoint list (all recorded in DECISIONS.md):
membership, logout, profile, audit and `agent/me` endpoints were added; signer-key association is
a challenge/verify pair (proof of possession, D-008); `DELETE …/api-keys/:keyId` revokes (it does
not delete the record) and returns the revoked key.

### 4.1 Wallet sign-in

`POST /api/v1/auth/wallet/challenge`

```json
{ "action": "sign_in", "address": "HeB41cPQhqkqi1eAWPc8Jqr52BUWQMBRNvhE8gNZCk5v" }
```
`action` ∈ `sign_in` (default) | `link_wallet`. `address` must be an on-curve Ed25519 key.

Observed response (201, `docs/evidence/part1-demo-output.txt` step 03):
```json
{ "data": {
  "challengeId": "99138f8d-cfc4-4f57-ae28-664758fac562",
  "action": "sign_in",
  "address": "HeB41cPQhqkqi1eAWPc8Jqr52BUWQMBRNvhE8gNZCk5v",
  "message": "localhost:5173 wants you to sign in with your Solana account:\nHeB41cPQhqkqi1eAWPc8Jqr52BUWQMBRNvhE8gNZCk5v\n\nSign in to Fuse. This signature does not authorize any blockchain transaction and does not grant spending authority.\n\nURI: http://localhost:5173\nVersion: 1\nChain ID: devnet\nNonce: C4WgKaSV1fXGt3yB4966jN1ngig641MaA\nIssued At: 2026-11-27T12:49:54.681Z\nExpiration Time: 2026-11-27T12:54:54.681Z\nRequest ID: 99138f8d-cfc4-4f57-ae28-664758fac562\nResources:\n- urn:fuse:action:sign_in",
  "nonce": "C4WgKaSV1fXGt3yB4966jN1ngig641MaA",
  "issuedAt": "2026-11-27T12:49:54.681Z",
  "expiresAt": "2026-11-27T12:54:54.681Z" } }
```

The client passes `message` **unchanged** to the wallet's `signMessage` (UTF-8 bytes) and sends the
base58 signature:

`POST /api/v1/auth/wallet/verify` `{ "challengeId": "…", "signature": "<base58 64-byte sig>" }`
(`"action": "link_wallet"` plus a session for linking). Observed (200, step 04, token redacted):
```json
{ "data": { "action": "sign_in",
  "session": { "token": "fuse_sess_[REDACTED]", "tokenType": "Bearer", "expiresAt": "2026-11-28T00:49:54.753Z" },
  "user": { "id": "46cf4e24-4726-435a-b230-20348639aa09", "displayName": null,
            "createdAt": "2026-11-27T12:49:54.727Z", "updatedAt": "2026-11-27T12:49:54.727Z" },
  "isNewUser": true } }
```
Link response: `{ "data": { "action": "link_wallet", "wallet": { "id", "address", "isPrimary": false, "verifiedAt" } } }`.

### 4.2 Agents

Create body: `{ organizationId, name (1–100), description? (≤1000, nullable), metadata? }` where
metadata is a flat object of ≤ 32 keys (`[A-Za-z0-9_.-]{1,64}`) with string (≤ 256) / number /
boolean / null values. PATCH accepts any non-empty subset of `name, description, metadata, status`.

Agent representation (observed, step 15):
```json
{ "id": "1063604a-eb45-4979-b575-a34aabf489cd", "organizationId": "c1aac96f-1efc-4d92-ae00-02bf108a86b6",
  "name": "research-agent", "description": "Pays for research APIs",
  "publicKey": "HtvYaA8hGc3RtZRQhn8sZmZHQiw9W4c7RM27b7tvmG8M", "publicKeyVerifiedAt": "2026-11-27T12:49:54.984Z",
  "status": "active", "metadata": { "team": "research" }, "onChainAuthority": "not_delegated",
  "createdAt": "2026-11-27T12:49:54.907Z", "updatedAt": "2026-11-27T12:49:54.965Z",
  "lastObservedAt": "2026-11-27T12:49:55.145Z" }
```
`status` is off-chain API access only. `onChainAuthority` is always `"not_delegated"` in Part 1;
from Part 2 delegation state is read from Solana.

Signer key: `POST …/signer-key/challenge { publicKey }` → challenge whose message the **agent key**
signs; `POST …/signer-key/verify { challengeId, signature }` → agent with `publicKey` set.

### 4.3 API keys

Create: `{ name (1–100), expiresAt? (ISO, ≥ 1 min in future) }` → 201 (observed, step 14):
```json
{ "data": { "apiKey": { "id": "4202d60c-efaf-449a-b33f-97e65b480409", "agentId": "1063604a-…",
  "name": "primary", "keyPrefix": "oc6t7kxjdikp", "hint": "fuse_ak_oc6t7kxjdikp_…", "status": "active",
  "createdAt": "2026-11-27T12:49:55.097Z", "expiresAt": null, "revokedAt": null, "revocationReason": null,
  "lastUsedAt": null, "rotatedFromKeyId": null },
  "secret": "fuse_ak_oc6t7kxjdikp_<redacted>" } }
```
`secret` appears only here and in rotate responses. Rotate body: `{ gracePeriodSeconds? 0..86400
(default 0 = revoke now), expiresAt?, name? }`. `status` ∈ `active | expired | revoked`.

## 5. Agent-facing errors (observed)

```json
{ "error": { "code": "WRONG_PRINCIPAL_TYPE", "message": "This endpoint requires a user session, not an agent API key", "requestId": "57a0b2c9-d2f5-4603-8878-a15fafd74702" } }
{ "error": { "code": "API_KEY_REVOKED", "message": "API key has been revoked", "requestId": "9eb4422e-6f29-490a-9cf1-11f122845e2e" } }
```

## 6. Planned endpoints (not implemented)

Part 3 (`/api/v1`): `POST /vaults` (prepare create), `GET /vaults`, `GET /vaults/:id`,
`GET /vaults/:id/balance`, `POST /vaults/:id/{deposit,withdraw,pause,resume}/prepare`,
`GET /vaults/:id/policies`, `POST /vaults/:id/policies/prepare`, `PATCH /policies/:id/prepare`,
`POST /policies/:id/revoke/prepare`, `GET /policies/:id/usage`, `POST /transactions/{validate,prepare,submit}`,
`GET /transactions`, `GET /transactions/:id`, `GET /transactions/:id/status`.
Owner operations return an unsigned transaction for the owner's wallet plus an
`adminTransactionId`; effects are reported only after confirmation.

Part 4: `POST /security/analyze`, `GET /security/incidents[/:id]`,
`POST /security/incidents/:id/{acknowledge,resolve}`, `GET /dashboard/{overview,spending,security,activity,agents}`,
emergency-control and (optional) webhook endpoints.
