# Fuse — API Contract

> Part 1 and Part 3 endpoints are **implemented**. The machine-readable contract generated from the same Zod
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

## 6. Part 3 — vaults, policies and payments (implemented)

Signing model (TRANSACTIONS.md §1). **Fuse never signs for anyone.** Every owner operation returns an
**admin transaction** that the vault owner's wallet must sign. Every payment returns a message that the
agent's external signer must sign. Preparing a transaction changes nothing on-chain.

### 6.1 Endpoint inventory

| Method & path | Auth | Role / scope | Wallet signature required | Success |
|---|---|---|---|---|
| POST `/api/v1/vaults` | user | owner; `ownerWallet` must be a verified wallet of the caller | **owner wallet** (admin tx) | 201 `{vault, adminTransaction}` |
| GET `/api/v1/vaults?organizationId=` | user | operator | — | 200 vault references (cache) |
| GET `/api/v1/vaults/:id` | user | operator | — | 200 vault + **live** on-chain status and balance |
| GET `/api/v1/vaults/:id/balance` | user | operator | — | 200 authoritative balance + slot |
| POST `/api/v1/vaults/:id/deposit/prepare` | user | owner | **owner wallet** | 201 admin tx |
| POST `/api/v1/vaults/:id/withdraw/prepare` | user | owner | **owner wallet** | 201 admin tx |
| POST `/api/v1/vaults/:id/pause/prepare` | user | operator (containment) | **owner wallet** | 201 admin tx |
| POST `/api/v1/vaults/:id/resume/prepare` | user | owner | **owner wallet** | 201 admin tx |
| GET `/api/v1/vaults/:id/policies` | user | operator | — | 200 delegations + live policy + allowance |
| POST `/api/v1/vaults/:id/policies/prepare` | user | owner | **owner wallet** | 201 `{policy, adminTransaction}` (delegation) |
| GET `/api/v1/policies/:id` | user | operator | — | 200 live policy |
| GET `/api/v1/policies/:id/usage` | user | operator | — | 200 counters + allowance (live) |
| PATCH `/api/v1/policies/:id/prepare` | user | owner | **owner wallet** | 201 admin tx (update; never resets counters) |
| POST `/api/v1/policies/:id/pause/prepare` | user | operator | **owner wallet** | 201 admin tx |
| POST `/api/v1/policies/:id/resume/prepare` | user | owner | **owner wallet** | 201 admin tx |
| POST `/api/v1/policies/:id/revoke/prepare` | user | operator | **owner wallet** | 201 admin tx (**terminal** on-chain revocation) |
| POST `/api/v1/admin-transactions/:id/submit` | user | operator (signature must be the owner wallet's) | — (carries it) | 200 admin tx |
| GET `/api/v1/admin-transactions/:id` | user | operator | — | 200 admin tx (checks the chain while pending) |
| POST `/api/v1/transactions/validate` | agent | own vaults | — | 200 `{allowed, reason, allowance}` |
| POST `/api/v1/transactions/prepare` | agent | own vaults | **agent signer** (next step) | 201 new / 200 existing payment |
| POST `/api/v1/transactions/submit` | agent | own payments | — (carries it) | 200 payment |
| GET `/api/v1/transactions` | agent or user | agent: own; user: `organizationId` (operator) | — | 200 page |
| GET `/api/v1/transactions/:id` | agent or user | same | — | 200 payment (stored) |
| GET `/api/v1/transactions/:id/status` | agent or user | same | — | 200 payment (reconciles first if pending) |
| GET `/api/v1/agent/policies` | agent | own delegations | — | 200 policies + allowance |

Refinements versus the spec's list:
- `POST /vaults` *prepares* creation.
- Pause, resume and revoke exist for both vaults and policies.
- `admin-transactions` endpoints carry the owner signature.
- `agent/policies` gives agents their allowance.

### 6.2 Serialization

- Amounts and u64 fields (`amount`, limits, counters, `vaultIndex`, `lastValidBlockHeight`, `confirmedSlot`) are
  canonical decimal **strings**. JSON numbers, decimals, exponents, signs, leading zeros, `"0"` (for
  amounts) and values above u64::MAX are rejected with `400`.
- Times on-chain (`validFrom`, `validUntil`, `dailyWindowResetsAt`) are unix seconds as strings;
  `validUntil = "9223372036854775807"` means no expiry. API timestamps are ISO-8601 UTC.
- `messageBase64`: base64 of the compiled v0 transaction **message**; sign these bytes (Ed25519).
  `transactionBase64`: an unsigned wire transaction for wallets that sign whole transactions.
  `signature`: base58, 64 bytes. `signedTransaction`: base64 signed wire transaction.
- Allowlists contain recipient **wallets** (token-account authorities). Payments credit
  `recipientTokenAccount`, which defaults to the recipient's associated token account for the mint and must exist.

### 6.3 Payment states (client view)

`status` is coarse and `state` is exact: `blocked` = BLOCKED (never signed; `reason.code`,
`reason.guaranteed`), `pending` = REQUESTED/VALIDATING/AWAITING_SIGNATURE/SUBMITTED, `confirmed` =
CONFIRMED (observed + receipt matched; `confirmedSignature`), `failed` = FAILED (observed on-chain
error), `expired` = EXPIRED (prepare again with the same key), `unknown` = UNKNOWN (poll `/status`, never
re-pay). **SUBMITTED is not confirmation.**

Admin transaction `state`: `prepared | submitted | confirmed | failed | expired | unknown`. A change is
in force only when `effective === true` (that is, `state === "confirmed"`).

### 6.4 Additional error codes

| Code | HTTP | When |
|---|---|---|
| IDEMPOTENCY_CONFLICT | 409 | Key reused with different parameters |
| AGENT_SIGNER_NOT_BOUND | 409 | Agent has no verified signer key |
| VAULT_NOT_ACTIVE | 409 | Vault creation not (yet) confirmed |
| INVALID_STATE | 409 | e.g. submitting a payment that is not awaiting a signature |
| PREPARED_TRANSACTION_EXPIRED | 409 | Blockhash expired before submission; prepare again |
| TRANSACTION_SIGNATURE_INVALID | 400 | Signature does not verify for the stored message and required signer |
| TRANSACTION_MESSAGE_MISMATCH | 400 | Signed transaction's message differs from the prepared one |
| CHAIN_ACCOUNT_INVALID | 422 | Mint or token account missing or of the wrong type |
| CHAIN_UNAVAILABLE | 503 | RPC unreachable; **nothing was prepared or sent** (safe to retry) |
| CONFLICT | 409 | e.g. signer already delegated, or revoked (terminal; rotate the key) |

Policy reason codes (`reason.code` on BLOCKED/FAILED, shared with on-chain error mapping):
`VAULT_PAUSED, AGENT_PAUSED, AGENT_REVOKED, NOT_DELEGATED, AUTHORIZATION_NOT_YET_VALID,
AUTHORIZATION_EXPIRED, UNSUPPORTED_OPERATION, ZERO_AMOUNT, EXCEEDS_PER_PAYMENT_LIMIT, EXCEEDS_DAILY_LIMIT,
EXCEEDS_LIFETIME_LIMIT, RECIPIENT_NOT_ALLOWED, INVALID_RECIPIENT_ACCOUNT, MINT_MISMATCH,
INSUFFICIENT_VAULT_BALANCE, DUPLICATE_PAYMENT, ARITHMETIC_OVERFLOW, RECIPIENT_TOKEN_ACCOUNT_MISSING`
(all `guaranteed: true`), and `SIMULATION_FAILED` (`guaranteed: false`).

### 6.5 Integration flows

**Owner operation (frontend):**
1. `POST …/prepare` returns `adminTransaction`.
2. The wallet signs (`signTransaction(transactionBase64)` or `signMessage(messageBase64)`).
3. `POST /admin-transactions/:id/submit` with `{signedTransaction}` or `{signature}`.
4. Poll `GET /admin-transactions/:id` until `state ∈ {confirmed, failed, expired}`.
5. Show the change as in force only when `effective`.

**Agent payment (SDK `fuse.pay`):**
1. `POST /transactions/prepare`. A BLOCKED response ends the flow and shows `reason`.
2. Verify `signing.messageBase64`, then sign it.
3. `POST /transactions/submit {transactionId, signature}`.
4. Poll `GET /transactions/:id/status` until confirmed, failed or blocked. On `expired`, prepare again with the same key. On `unknown`, keep polling.

### 6.6 Observed examples

These were captured from a live local stack (validator + PostgreSQL + API). Long base64 values are elided.

`POST /api/v1/transactions/prepare` (agent key) → 201:
```json
{ "data": { "id": "408a1b5d-c77e-4596-b7f1-e78c13b90aee", "state": "AWAITING_SIGNATURE", "status": "pending",
  "vaultId": "394013e0-48f6-4824-b0fa-6e50da9d990c", "recipient": "CcBZD72Aow17fEDaSQenQMNFb8qaU5Mmv4mu1U68fqNj",
  "recipientTokenAccount": "FpdWCwFrvjkV1sjFLXZuRhpcsZcTKkuETHEDcGRXnnU", "mint": "992twQ7dqepi5LYaqp3KhWFiASH2CGdE4g46fym6uTM6",
  "amount": "5000000", "purpose": "Research API payment", "idempotencyKey": "research-task-001",
  "paymentId": "d19fc6ebda71ce244bf80b1da092fbe05c033383299fbe28400874457e493f28", "reason": null, "attempt": 1,
  "signing": { "signer": "6f6EAGAthgFCuZ89AUGUQp4QR1YwZEdiWjDTMy9kWvxJ", "messageBase64": "gAEABQpU…RX5JPygA", "lastValidBlockHeight": "197" },
  "signature": null, "confirmedSignature": null } }
```
`GET /api/v1/transactions/:id/status` after submit → 200:
```json
{ "data": { "id": "408a1b5d-c77e-4596-b7f1-e78c13b90aee", "state": "CONFIRMED", "status": "confirmed", "amount": "5000000",
  "confirmedSignature": "5ozvn73B1FwMLqmPXCCdnRE1bWEtK4Yr8Dpm8Fbz1CqxNvA7KDG1QRL8VJm7k2rCSWY6kpUQ1LVdWXcGhH3MsDqj",
  "confirmedSlot": "49", "signing": null, "resolvedAt": "2026-11-27T22:15:07.470Z" } }
```
Blocked (11 > 10 per payment) → 201:
```json
{ "data": { "id": "3641617d-efd0-4b0c-8e62-08dfc1b7a46c", "state": "BLOCKED", "status": "blocked", "amount": "11000000",
  "reason": { "code": "EXCEEDS_PER_PAYMENT_LIMIT", "message": "The amount exceeds the per-payment limit", "guaranteed": true },
  "failureClass": "backend_rejection", "signature": null } }
```
Same key, different amount → 409 `{"error":{"code":"IDEMPOTENCY_CONFLICT",…}}`.

`POST /api/v1/vaults/:id/withdraw/prepare {"amount":"1000000"}` → 201:
```json
{ "data": { "id": "83aceeed-d596-46b3-b149-578d0ebe504d", "kind": "withdraw", "state": "prepared", "effective": false,
  "signer": "3qKDuhVNhQRG1bp8R2T7BPZJVUuefcxsjZaHq6B32w37", "messageBase64": "gAEABAcq…AAAAAAAA",
  "transactionBase64": "AQAAAAAA…AAAAAAA=", "lastValidBlockHeight": "197",
  "parameters": { "amount": "1000000", "destination": "3JoumHHZMrwkaGMfC2aXcZ4jRNcqNRwPe8vW4SNKita4" } } }
```
`GET /api/v1/policies/:id/usage` → 200:
```json
{ "data": { "policyId": "c9016917-44f2-4484-ab64-1e6f13b98557", "chainAvailable": true,
  "counters": { "status": "active", "policyVersion": 1, "maxPerPayment": "10000000", "dailyLimit": "25000000", "lifetimeLimit": "100000000",
    "validUntil": "9223372036854775807", "recipientMode": "allowlist", "allowlist": ["CcBZD72Aow17fEDaSQenQMNFb8qaU5Mmv4mu1U68fqNj"],
    "spentInDay": "5000000", "lifetimeSpent": "5000000", "paymentCount": "1" },
  "allowance": { "spentToday": "5000000", "remainingDaily": "20000000", "remainingLifetime": "95000000", "maxPayableNow": "10000000",
    "dailyWindowResetsAt": "1795824000", "blockedReason": null } } }
```
`GET /api/v1/vaults/:id/balance` → `{"data":{"vaultId":"394013e0-…","mint":"992twQ7d…","amount":"95000000","asOfSlot":"49"}}`.

## 7. Part 4 — security engine, incidents, research, emergency stop, dashboards (implemented)

Normative behaviour: `docs/SECURITY_ENGINE.md`. Schemas: `docs/openapi.json` (60 paths).

### 7.1 Endpoint inventory

| Method & path | Principal | Notes |
|---|---|---|
| `GET /api/v1/organizations/:id/security-settings` | user (member) | Effective mode, thresholds, `isDefault` |
| `PUT /api/v1/organizations/:id/security-settings` | user (**owner**) | `{mode?, heuristicBlockSeverity?, aiBlockScore?, thresholds?}` (strict); operators 403, agents 403 `WRONG_PRINCIPAL_TYPE` |
| `GET /api/v1/security/status` | user | Which integrations are configured (no secrets) |
| `POST /api/v1/security/analyze` | agent | Dry run of the full evaluation; nothing persisted, no incident |
| `GET /api/v1/security/incidents` | user (member) | Filters `severity,status,type,agentId,vaultId,from,to`; keyset `limit/cursor` |
| `GET /api/v1/security/incidents/:id` | user (member) | Includes `paymentOutcome` |
| `POST /api/v1/security/incidents/:id/acknowledge` | user (owner/operator) | open → acknowledged; else 409 |
| `POST /api/v1/security/incidents/:id/resolve` | user (owner/operator) | `{note?}`; open/acknowledged → resolved; else 409 |
| `GET /api/v1/security/summary` | user (member) | Counts by severity, status, type, origin; occurrences |
| `POST /api/v1/agents/:id/emergency-stop` | user (owner/operator) | `{onchainAction: pause\|revoke\|none, revokeApiKeys}`; backend effective now, on-chain **prepared** (`effective:false`) |
| `POST /api/v1/agent/research` | agent | `{url, fixtureParams?}`; 201 document with `provenance`, `simulated`; 422 `RESEARCH_URL_REJECTED`, 503 `RESEARCH_NOT_CONFIGURED`/`RESEARCH_UNAVAILABLE` |
| `GET /api/v1/agent/research/:id` | agent (owner of the document) | |
| `GET /api/v1/dashboard/overview` | user (member) | Balances/authorization/payments per mint, status distribution, incidents, recent |
| `GET /api/v1/dashboard/spending` | user (member) | Confirmed via Fuse, direct observed, blocked requested (raw + distinct), pending; daily series |
| `GET /api/v1/dashboard/security` | user (member) | Incident summary, blocked by reason (guaranteed flag), AI availability, indexer coverage |
| `GET /api/v1/dashboard/agents` | user (member) | Paginated; delegations with live status, allowance, utilization |
| `GET /api/v1/dashboard/vaults` | user (member) | Paginated; live balance/status, delegation counts, Fuse and direct volume |
| `GET /api/v1/dashboard/activity` | user (member) | Polling feed `after=<cursor>`; ~2 s settle delay |

### 7.2 Changes to Part 3 endpoints

- `POST /transactions/{validate,prepare}` bodies are **strict** (unknown fields → 400) and accept
  an optional `context: {task?, expectedRecipient?, externalContent?: [{source, content}] (≤3,
  ≤20 000 chars), researchIds?: uuid[] (≤5)}`. The context is analysed but is not part of the
  payment intent (same idempotency key + different context returns the same payment).
- Payment views gain `security: {mode, decision, blockedBy, riskLevel, signals[], ai:{availability,
  provider, live, riskScore, recommendation}, simulatedInputs} | null`; `validate` returns it too.
- New reason codes on BLOCKED payments (all `guaranteed: false`): `SECURITY_CONTEXT_BLOCK`,
  `SECURITY_BEHAVIOR_BLOCK`, `SECURITY_AI_BLOCK`, `SECURITY_ANALYSIS_UNAVAILABLE`.

### 7.3 Observed examples (from `docs/evidence/part4-agentic-threat.txt`, mocked AI, fixture content)

```json
{ "status": "blocked",
  "reason": { "code": "SECURITY_CONTEXT_BLOCK", "message": "Blocked by Fuse: suspicious content or task context (heuristic, backend-enforced only)", "guaranteed": false },
  "security": { "mode": "advisory", "decision": "block", "blockedBy": "heuristic",
    "signals": [{ "code": "PROMPT_INJECTION_PATTERN", "severity": "high", "kind": "heuristic", "source": "contextual_scanner" }, "…"],
    "ai": { "availability": "available", "provider": "scripted-test-double", "live": false, "riskScore": 90, "recommendation": "BLOCK" },
    "simulatedInputs": true } }
```

Webhooks (§4.7) are **deferred** (optional in the specification); the activity feed covers the
same events by polling.
