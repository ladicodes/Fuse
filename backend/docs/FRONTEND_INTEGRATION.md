# Fuse — Frontend Integration Handoff

**Audience:** the engineers building the Fuse dashboard.

**Source of truth:**

- `docs/openapi.json` (OpenAPI 3.1, 60 paths, served at `/docs/json`; Swagger UI at `/docs` outside
  production);
- normative behaviour in `API_CONTRACT.md`, `TRANSACTIONS.md` and `SECURITY_ENGINE.md`.

Every endpoint named here exists; `npm run openapi:check` verifies that. The frontend has **not**
been built.

## 1. Golden rules

1. **The chain decides.**
   - Show an owner change (vault created, deposit, delegation, policy change, pause, revoke) as in
     force **only** when its admin transaction reports `effective: true`. A `prepared` or
     `submitted` transaction is not in force.
   - A payment is paid **only** when `status === "confirmed"`. `SUBMITTED` is pending, never done.
   - `unknown` means "outcome not yet observed": keep polling and never offer "pay again".
2. **Backend versus on-chain controls.**
   - Disabling an agent, revoking an API key or the security mode affect **Fuse API access only**.
   - Pausing or revoking an agent's *policy*, or pausing a vault, are **on-chain** controls, and only
     after confirmation.
   - Label them differently, e.g. "API access suspended" versus "On-chain authority revoked
     (confirmed)".
3. **Guaranteed versus heuristic.**
   - `reason.guaranteed === true` means the Solana program rejects it for everyone.
   - `false` is a Fuse backend decision (heuristic or AI). It cannot stop a holder of the agent's
     signer key from submitting directly within the policy.
   - Never present AI blocking as cryptographic.
4. **Money.**
   - Amounts are **integer base-unit strings**. Use `BigInt`, never `Number`.
   - Format with the mint's decimals.
   - **Never add amounts of different mints. There are no USD values.**
   - Call blocked totals "blocked requested payment volume", never "losses prevented" or "money
     saved".
5. **Never ask for a private key or seed phrase.** Wallets sign messages; Fuse returns the exact bytes
   to sign.
6. **Untrusted text.** Incident evidence, AI explanations, payment purposes, research content, agent
   names and descriptions all contain attacker-controllable text. **Render it as text, never as
   HTML or Markdown-to-HTML** (XSS).

## 2. Authentication and session handling

| Item | Value |
|---|---|
| Owner and operator (browser) | Wallet sign-in. Session token `fuse_sess_…`, sent as `Authorization: Bearer`. Keep it in memory or `sessionStorage`; there are no cookies and therefore no CSRF |
| Agents | API key `fuse_ak_…` (server or agent side only, **never in the browser**) |
| Sign-in | `POST /api/v1/auth/wallet/challenge {address, action:"sign_in"}` → `{challengeId, message, expiresAt}` → wallet `signMessage(utf8(message))` **unchanged** → `POST /api/v1/auth/wallet/verify {challengeId, signature: base58}` → `{session:{token, expiresAt}, user, isNewUser}` |
| Link another wallet | the same flow with `action:"link_wallet"` and an existing session |
| Current user | `GET /api/v1/auth/me`; update the display name with `PATCH /api/v1/auth/me` |
| Logout | `POST /api/v1/auth/logout` |
| Expiry | 401 `SESSION_EXPIRED` → re-run sign-in. Challenges expire after 5 minutes and are single-use |

`AUTH_DOMAIN` must equal the frontend host:port, and `CORS_ALLOWED_ORIGINS` must contain the
frontend origin. Allowed methods are GET, POST, PUT, PATCH and DELETE.

## 3. Conventions

- **Envelope:** `{ "data": … }`; pages are `{ "data": [...], "meta": { "nextCursor": string|null, "limit": n } }`.
- **Errors:** `{ "error": { "code", "message", "requestId", "details?": [{path, message}] } }`. Branch on
  `code`, never on `message`. Show `requestId` for support.
- **Pagination:** opaque keyset cursors (`limit` ≤ 100, `cursor`).
- **Timestamps:** ISO-8601 UTC. Unix seconds are strings (`validFrom`, `dailyWindowResetsAt`).
- **Latency:** with live Claude configured (`advisory` or `required` mode), each analysed payment
  waits for the model. Observed live latency on 2026-11-28 was 4–8 s, bounded by `AI_TIMEOUT_MS`
  (default 10 s). Payments, incidents and feed items therefore appear several seconds after an
  agent's request; keep polling rather than treating the gap as an error.
- **Roles:** `owner` can do everything; `operator` can read and contain (disable agent, revoke key,
  prepare pause or revoke, triage incidents) but cannot grant or restore (enable agent, issue key,
  resume, change the security mode, manage members). Hide or disable owner-only actions for
  operators; the API returns 403 regardless.
- **Isolation:** another tenant's resources return **404** (not 403). Treat 404 as "doesn't exist for you".
- **Rate limits:** 429 `RATE_LIMITED` with `retry-after`. Authentication endpoints and cost-bearing
  endpoints have stricter limits.

Error codes worth handling explicitly:

| Code | Status | UX |
|---|---|---|
| `UNAUTHENTICATED`, `INVALID_CREDENTIALS`, `SESSION_EXPIRED` | 401 | Re-authenticate |
| `FORBIDDEN` | 403 | "Your role can't do this" |
| `WRONG_PRINCIPAL_TYPE` | 403 | A programming error (agent key on a user route) |
| `AGENT_DISABLED` | 403 | Agent API access is suspended |
| `NOT_FOUND` | 404 | |
| `VALIDATION_ERROR` | 400 | Map `details[].path` to form fields |
| `IDEMPOTENCY_CONFLICT`, `INVALID_STATE`, `PREPARED_TRANSACTION_EXPIRED` | 409 | For an expired preparation, prepare again |
| `LAST_OWNER`, `MEMBER_ALREADY_EXISTS`, `AGENT_NAME_TAKEN`, `PUBLIC_KEY_IN_USE`, `WALLET_ALREADY_LINKED`, `API_KEY_LIMIT_REACHED`, `VAULT_NOT_ACTIVE`, `AGENT_SIGNER_NOT_BOUND` | 409 | |
| `TRANSACTION_SIGNATURE_INVALID`, `TRANSACTION_MESSAGE_MISMATCH` | 400 | The wallet signed different bytes: restart the flow |
| `CHAIN_ACCOUNT_INVALID`, `RESEARCH_URL_REJECTED` | 422 | |
| `CHAIN_UNAVAILABLE`, `RESEARCH_NOT_CONFIGURED`, `RESEARCH_UNAVAILABLE` | 503 | Retry later; nothing was sent |

## 4. Owner-signed transactions (admin transactions)

Every vault and policy change is **prepared** by Fuse and **signed by the vault owner's wallet**.

1. Call a `…/prepare` endpoint (or `POST /api/v1/vaults`, `POST /api/v1/agents/:id/emergency-stop`).
   It returns an `AdminTransaction`:
   `{id, kind, state:"prepared", effective:false, signer, messageBase64, transactionBase64, lastValidBlockHeight, …}`.
2. Make sure the connected wallet is `signer` (the vault owner wallet).
3. Sign with either option:
   - **(a)** `signMessage(base64decode(messageBase64))` and submit `{signature: base58}`;
   - **(b)** wallet `signTransaction(transactionBase64)` and submit `{signedTransaction: base64}`.
     It must be **byte-identical**; wallets that modify transactions are rejected with
     `TRANSACTION_MESSAGE_MISMATCH`.
4. `POST /api/v1/admin-transactions/:id/submit`.
5. Poll `GET /api/v1/admin-transactions/:id` (it checks the chain while pending) until `state` is
   `confirmed`, `failed` or `expired`.
6. Show **in force** only when `effective === true`.
7. On `expired`, prepare again. On `failed`, show `error.program.name`.

| `kind` | Endpoint |
|---|---|
| create_vault | `POST /api/v1/vaults {organizationId, label, mint, ownerWallet}` → `{vault, adminTransaction}` |
| deposit | `POST /api/v1/vaults/:id/deposit/prepare {amount, sourceTokenAccount?}` |
| withdraw | `POST /api/v1/vaults/:id/withdraw/prepare {amount, destination?, destinationTokenAccount?}` |
| pause_vault / resume_vault | `POST /api/v1/vaults/:id/pause/prepare` / `POST /api/v1/vaults/:id/resume/prepare` |
| delegate_agent | `POST /api/v1/vaults/:id/policies/prepare {agentId, maxPerPayment, dailyLimit, lifetimeLimit, validFrom?, validUntil?, recipientMode, allowlist}` → `{policy, adminTransaction}` |
| update_policy | `PATCH /api/v1/policies/:id/prepare {…same fields except agentId}` |
| pause_agent / resume_agent / revoke_agent | `POST /api/v1/policies/:id/pause/prepare`, `POST /api/v1/policies/:id/resume/prepare`, `POST /api/v1/policies/:id/revoke/prepare` (revocation is **terminal**) |

**Policy form rules:**

- the allowlist holds up to 10 recipient **wallets**, not token accounts;
- `validUntil` is exclusive, and `null` means no expiry;
- limits are positive base-unit strings;
- the daily window is the **fixed UTC day** (resets at 00:00 UTC), not rolling.

## 5. Payment and request states

| `state` | `status` | Meaning | UI |
|---|---|---|---|
| REQUESTED, VALIDATING | pending | Internal, transient | Spinner |
| BLOCKED | blocked | Refused before signing; `reason` set | Red. Show `reason.code` and message, `guaranteed` badge, `security.signals` |
| AWAITING_SIGNATURE | pending | Prepared; the agent must sign | "Awaiting agent signature" |
| SUBMITTED | pending | Broadcast, **not** confirmed | "Submitted, awaiting confirmation" |
| CONFIRMED | confirmed | Observed on-chain at the configured commitment, with a matching receipt | Green. Show `confirmedSignature` and slot |
| FAILED | failed | Landed and failed on-chain (e.g. `EXCEEDS_DAILY_LIMIT` lost a race) | Show the reason |
| EXPIRED | expired | Proven never to land (finalized height passed) | "Expired. Retry with the same key" |
| UNKNOWN | unknown | Outcome not yet observed (e.g. the RPC timed out after sending) | Amber. "Checking the chain…". Keep polling `GET /api/v1/transactions/:id/status`. **Never re-pay** |

**Admin-transaction states:**

- `prepared` and `submitted` are not effective;
- `confirmed` means `effective: true`;
- `failed` and `expired` are not applied;
- `unknown` keeps polling.

**Incident states:** `open` → `acknowledged` → `resolved`.

## 6. TypeScript interfaces (mirroring the OpenAPI schemas)

```ts
type BaseUnits = string;          // integer base units, decimal string
type Iso = string;

interface ApiError { error: { code: string; message: string; requestId: string; details?: { path: string; message: string }[] } }
interface Page<T> { data: T[]; meta: { nextCursor: string | null; limit: number } }

interface Reason { code: string; message: string; guaranteed: boolean }

interface SecuritySummary {
  mode: "deterministic_only" | "advisory" | "required";
  decision: "allow" | "block";
  blockedBy: "policy" | "heuristic" | "ai" | "ai_unavailable" | null;
  riskLevel: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  signals: { code: string; severity: "info" | "low" | "medium" | "high" | "critical"; kind: "guaranteed" | "heuristic"; source: string; explanation: string }[];
  ai: { availability: "available" | "unavailable" | "invalid" | "not_configured" | "skipped"; provider: string | null; live: boolean; riskScore: number | null; recommendation: "ALLOW" | "REVIEW" | "BLOCK" | null };
  simulatedInputs: boolean;       // true → analysed content was a controlled demo fixture
}

interface Payment {
  id: string; state: "REQUESTED" | "VALIDATING" | "BLOCKED" | "AWAITING_SIGNATURE" | "SUBMITTED" | "CONFIRMED" | "FAILED" | "EXPIRED" | "UNKNOWN";
  status: "blocked" | "pending" | "confirmed" | "failed" | "expired" | "unknown";
  agentId: string; vaultId: string; policyId: string | null;
  recipient: string; recipientTokenAccount: string; mint: string; amount: BaseUnits; purpose: string;
  idempotencyKey: string; paymentId: string; reason: Reason | null; failureClass: string | null;
  signature: string | null; confirmedSignature: string | null; confirmedSlot: string | null; attempt: number | null;
  signing: { signer: string; messageBase64: string; lastValidBlockHeight: string } | null;
  security: SecuritySummary | null; createdAt: Iso; updatedAt: Iso; resolvedAt: Iso | null;
}

interface AdminTransaction {
  id: string; kind: "create_vault" | "deposit" | "withdraw" | "pause_vault" | "resume_vault" | "delegate_agent" | "update_policy" | "pause_agent" | "resume_agent" | "revoke_agent";
  state: "prepared" | "submitted" | "confirmed" | "failed" | "expired" | "unknown";
  effective: boolean; vaultId: string; policyId: string | null; signer: string;
  messageBase64: string; transactionBase64: string | null; lastValidBlockHeight: string;
  signature: string | null; confirmedSlot: string | null; error: Record<string, unknown> | null;
  parameters: Record<string, unknown>; createdAt: Iso; submittedAt: Iso | null; resolvedAt: Iso | null;
}

interface Vault {
  id: string; organizationId: string; label: string; cluster: string; programId: string; address: string;
  ownerWallet: string; vaultIndex: string; mint: string; tokenAccount: string;
  onchainState: "pending" | "active" | "failed"; statusCache: "active" | "paused" | null; createdAt: Iso;
}
interface VaultLive { vault: Vault; chainAvailable: boolean; onChain: { status: "active" | "paused"; owner: string; mint: string; tokenAccount: string; delegationCount: number } | null; balance: BaseUnits | null }

interface Allowance { asOfUnixTimestamp: string; dayIndex: string; spentToday: BaseUnits; remainingDaily: BaseUnits; remainingLifetime: BaseUnits; maxPayableNow: BaseUnits; dailyWindowResetsAt: string; blockedReason: string | null }
interface Policy {
  id: string; vaultId: string; agentId: string; address: string; agentSigner: string;
  onchainState: "pending" | "active" | "failed"; chainAvailable: boolean;
  onChain: { status: "active" | "paused" | "revoked"; policyVersion: number; maxPerPayment: BaseUnits; dailyLimit: BaseUnits; lifetimeLimit: BaseUnits; validFrom: string; validUntil: string; recipientMode: "allowlist" | "unrestricted"; allowlist: string[]; spentInDay: BaseUnits; lifetimeSpent: BaseUnits; paymentCount: string } | null;
  allowance: Allowance | null; createdAt: Iso;
}

interface Incident {
  id: string; organizationId: string; agentId: string | null; vaultId: string | null; transactionRequestId: string | null;
  type: "spending_limit_violation" | "unauthorized_recipient" | "revoked_agent_attempt" | "paused_authority_attempt" | "expired_authorization" | "invalid_mint" | "duplicate_payment_attempt" | "suspicious_payment_pattern" | "potential_prompt_injection" | "ai_flagged_payment" | "security_analysis_unavailable" | "repeated_rejected_attempts" | "simulation_failure" | "onchain_payment_failure";
  severity: "info" | "low" | "medium" | "high" | "critical"; status: "open" | "acknowledged" | "resolved";
  origin: "deterministic_violation" | "backend_blocked" | "ai_flagged" | "onchain_failure" | "simulated_demonstration";
  detectionSource: string; reasonCodes: string[]; title: string; evidence: Record<string, unknown>; // UNTRUSTED text inside
  occurrenceCount: number; observedSignature: string | null;
  paymentOutcome: "blocked" | "confirmed" | "pending" | "failed" | "expired" | "unknown" | null;
  firstSeenAt: Iso; lastSeenAt: Iso; acknowledgedAt: Iso | null; acknowledgedByUserId: string | null;
  resolvedAt: Iso | null; resolvedByUserId: string | null; resolutionNote: string | null; createdAt: Iso;
}

interface ActivityItem {
  id: string; occurredAt: Iso; type: string;
  category: "agent" | "credential" | "vault" | "policy" | "payment" | "security" | "emergency";
  action: string; outcome: "success" | "failure";
  effective: boolean | null;     // true only for OBSERVED on-chain outcomes; prepared owner actions are false
  actor: { type: string; id: string | null }; resource: { type: string | null; id: string | null }; details: Record<string, unknown>;
}

interface SecuritySettings {
  organizationId: string; mode: "deterministic_only" | "advisory" | "required";
  heuristicBlockSeverity: "medium" | "high" | "critical" | "off"; aiBlockScore: number;
  thresholds: { rapidWindowSeconds: number; rapidMaxRequests: number; repeatedBlockWindowSeconds: number; repeatedBlockCount: number; largePaymentBps: number; deviationMultiplier: number; deviationMinHistory: number; duplicateWindowSeconds: number; historyWindowDays: number };
  isDefault: boolean; updatedAt: Iso | null; modes: Record<string, string>;
}

interface EmergencyStopResult {
  agentId: string;
  backend: { agentStatus: string; apiKeysRevoked: number; effective: true; scope: string; note: string };
  onchain: { policyId: string; vaultId: string; vaultLabel: string; action: "pause" | "revoke"; liveStatus: string | null; skipped: string | null; adminTransaction: AdminTransaction | null; effective: false; note: string | null }[];
  warnings: string[];
}
```

The dashboard payloads are typed loosely (`record`) in OpenAPI. Their fields are listed in §7.

## 7. Screens → endpoints

### Sign-in and onboarding

- Wallet sign-in (§2).
- Create an organization: `POST /api/v1/organizations {name}`.
- List, read and rename: `GET /api/v1/organizations`, `GET /api/v1/organizations/:id`,
  `PATCH /api/v1/organizations/:id`.
- Members: `GET /api/v1/organizations/:id/members`,
  `POST /api/v1/organizations/:id/members {walletAddress, role}` (the user must have signed in
  once), `PATCH /api/v1/organizations/:id/members/:userId {role}`,
  `DELETE /api/v1/organizations/:id/members/:userId`.

### Overview

`GET /api/v1/dashboard/overview?organizationId&from&to` returns:

| Field | Contents |
|---|---|
| `chain` | `{available, slot}`. If `available` is false, live fields are `null`: show "chain unavailable", not zeros |
| `truncated` | true when more than 500 vaults or 2,000 delegations exist: paginate the vault and agent screens |
| `securityMode` | The organization's current mode |
| `agents` | `{total, apiEnabled, apiDisabled, onchain:{activePolicies, pausedPolicies, revokedPolicies}}` |
| `vaults` | `{total, paused}` |
| `balancesByMint` | `[{mint, vaults, availableBaseUnits}]` |
| `authorizationByMint` | `[{mint, activePolicies, dailyLimitBaseUnits, spentTodayBaseUnits, remainingTodayBaseUnits, dailyUtilizationBps, lifetimeSpentOnChainBaseUnits}]` |
| `paymentsByMint` | `[{mint, confirmedCount, confirmedVolumeBaseUnits, blockedCount, blockedRequestedVolumeBaseUnits, pendingVolumeBaseUnits, failedOrExpiredCount}]` |
| `transactionStatusDistribution` | Counts per state |
| `incidents` | `{total, unresolvedBySeverity, bySeverity}` |
| `recentTransactions` | The latest 10 |
| `definitions` | Wording for tooltips |

### Financial activity

- `GET /api/v1/dashboard/spending?organizationId&vaultId?&agentId?&from?&to?` returns
  `byMint[]` and a `daily[]` series. Each `byMint` entry has:
  - `confirmedViaFuseCount`, `confirmedViaFuseBaseUnits`;
  - `blockedRequestCount`, `blockedRequestedVolumeBaseUnits`;
  - `blockedDistinctRequestCount`, `blockedDistinctRequestedVolumeBaseUnits` (counts a repeated
    request once);
  - `pendingBaseUnits`;
  - `directObservedCount`, `directObservedBaseUnits` (payments executed on-chain outside Fuse).

  Each `daily` entry is `{day, mint, kind: "confirmed" | "blocked_requested", count, volumeBaseUnits}`.
- Transactions: `GET /api/v1/transactions?organizationId&vaultId?&state?&limit&cursor` (list),
  `GET /api/v1/transactions/:id` (detail), `GET /api/v1/transactions/:id/status` (detail, checking the
  chain first).

### Security activity

- `GET /api/v1/dashboard/security?organizationId&from&to` returns:
  - `securityMode`;
  - `ai.availability` counts (shows whether AI ran; `not_configured` is common);
  - `incidents` summary;
  - `blockedRequests[]` `{reasonCode, guaranteed, mint, count, blockedRequestedVolumeBaseUnits}`;
  - `directOnchainRejectionsObserved`;
  - `recentIncidents`;
  - `indexerCoverage` — show its `note`.
- Incidents:
  - list: `GET /api/v1/security/incidents?organizationId&severity&status&type&agentId&vaultId&from&to&limit&cursor`;
  - detail: `GET /api/v1/security/incidents/:id`;
  - acknowledge: `POST /api/v1/security/incidents/:id/acknowledge`;
  - resolve: `POST /api/v1/security/incidents/:id/resolve {note?}`;
  - summary: `GET /api/v1/security/summary?organizationId`.
- Show `origin` as a badge:
  - `simulated_demonstration` → "Demo content";
  - `onchain_failure` → "Observed on-chain";
  - `backend_blocked` → "Blocked by Fuse (backend)";
  - `deterministic_violation` → "Policy violation (on-chain rule)";
  - `ai_flagged` → "Flagged, not blocked".
- Show `occurrenceCount` and `paymentOutcome`.
- Settings:
  - read: `GET /api/v1/organizations/:id/security-settings`;
  - update (owner only): `PUT /api/v1/organizations/:id/security-settings {mode?, heuristicBlockSeverity?, aiBlockScore?, thresholds?}`.
  - Warn before choosing `required` when `GET /api/v1/security/status` reports `ai.configured: false`:
    every payment would be blocked (fail closed).
- Integrations: `GET /api/v1/security/status` → `{ai:{configured, provider, model, live}, research:{firecrawl, fixtures, maxContentChars}, heuristics[]}`.

### Agent management

- `GET /api/v1/dashboard/agents?organizationId&limit&cursor` (meta includes `chain`). Each item has:
  - `apiStatus`, `signerKey`, `lastPaymentRequestAt`;
  - `requests` per state;
  - `confirmedByMint`, `blockedRequestedByMint`;
  - `openIncidents` by severity;
  - `delegations[]`: `policyId`, `vaultId`, `vaultLabel`, `registration`, `onchainStatus`, `mint`,
    the limits, `spentTodayBaseUnits`, `remainingTodayBaseUnits`, `maxPayableNowBaseUnits`,
    `lifetimeSpentBaseUnits`, `dailyUtilizationBps`, `blockedReason`, `allowlist`.
- Registry:
  - create: `POST /api/v1/agents {organizationId, name, description?, metadata?}`;
  - list: `GET /api/v1/agents?organizationId&status&limit&cursor`;
  - detail and update: `GET /api/v1/agents/:id`, `PATCH /api/v1/agents/:id {name?, description?, metadata?, status?}`.
    `status: "disabled"` is "suspend API access" (backend only); `"active"` is owner only.
- Signer key (proof of possession):
  1. `POST /api/v1/agents/:id/signer-key/challenge {publicKey}`;
  2. the agent key signs the returned message;
  3. `POST /api/v1/agents/:id/signer-key/verify {challengeId, signature}`.
  The agent's private key never touches the dashboard: the signature is produced wherever the agent
  key lives.
- API keys:
  - list: `GET /api/v1/agents/:id/api-keys`;
  - issue (owner only): `POST /api/v1/agents/:id/api-keys {name, expiresAt?}`. The `secret` is shown
    **once**: copy it, never store it;
  - rotate: `POST /api/v1/agents/:id/api-keys/:keyId/rotate {gracePeriodSeconds?}`;
  - revoke: `DELETE /api/v1/agents/:id/api-keys/:keyId`.
- **Emergency stop:** `POST /api/v1/agents/:id/emergency-stop {onchainAction: "pause"|"revoke"|"none", revokeApiKeys}`.
  Show two clearly separate results:
  - "API access suspended ✔ (now)";
  - one row per delegation, "On-chain pause/revoke: **awaiting owner signature**". Run the §4 signing
    flow for each `adminTransaction`, and show "in force" only when it is `effective`.
  - Show `warnings`. For example, if the RPC was down, backend suspension still happened.

### Vault management

- `GET /api/v1/dashboard/vaults?organizationId&limit&cursor` returns per vault:
  - `balanceBaseUnits`, `onchainStatus`, `registration`;
  - `delegations` `{total, active, paused, revoked}`;
  - `confirmedViaFuse`, `blockedRequested`;
  - `directObserved` `{confirmedCount, confirmedVolumeBaseUnits, rejectedCount}`.
- Detail: `GET /api/v1/vaults/:id` returns `VaultLive`; `GET /api/v1/vaults/:id/balance`.
- Vault list (cached references): `GET /api/v1/vaults?organizationId`.
- Policies:
  - `GET /api/v1/vaults/:id/policies` and `GET /api/v1/policies/:id` (live);
  - `GET /api/v1/policies/:id/usage` → `{counters, allowance}`.
- Changes go through §4: create, deposit, withdraw, pause or resume, delegate, update, pause, resume
  or revoke the agent policy.

### Activity feed (polling)

1. Initial load: `GET /api/v1/dashboard/activity?organizationId&limit=50` returns the latest events,
   oldest first, plus `meta.nextCursor`.
2. Every 3–5 s: `GET /api/v1/dashboard/activity?organizationId&after=<nextCursor>`. Append the items,
   then replace the cursor with the new `meta.nextCursor`. If `meta.hasMore` is set, fetch again at
   once.
3. Ids are stable: dedupe by `id`.

Events appear about 2 s after they happen (settle window). There is no SSE or WebSocket.

Event types:

| Group | Types |
|---|---|
| Agents and credentials | `agent_created`, `agent_signer_key_bound`, `agent_api_access_suspended`, `agent_enabled`, `api_key_created`, `api_key_rotated`, `api_key_revoked` |
| Vaults and policies | `vault_creation_prepared`, `owner_transaction_prepared`, `vault_created`, `deposit`, `withdrawal`, `vault_paused`, `vault_resumed`, `delegation_granted`, `policy_updated` |
| On-chain agent status | `agent_paused_onchain`, `agent_resumed_onchain`, `agent_revoked_onchain` |
| Emergency | `emergency_action_prepared` (`effective: false`), `emergency_stop`, `owner_transaction_not_applied` |
| Payments | `payment_prepared`, `payment_submitted`, `payment_confirmed`, `payment_blocked`, `payment_failed`, `payment_expired` |
| Direct on-chain activity | `direct_payment_observed`, `direct_payment_rejected` |
| Security | `security_incident_opened`, `security_incident_acknowledged`, `security_incident_resolved`, `security_settings_updated` |

Older audit history: `GET /api/v1/organizations/:id/audit-events`.

## 8. Formatting reference

- **Token amount:** `formatUnits(BigInt(baseUnits), decimals)`. Read decimals from the mint (the
  demo mint FUSE-DEV has 6). Show the mint address or a known symbol; **never assume USDC**.
- **Utilization:** `dailyUtilizationBps / 100` gives a percentage. `null` means the limit is 0 or the
  value is unavailable.
- **Signatures:**
  - devnet: `https://explorer.solana.com/tx/<sig>?cluster=devnet`;
  - localnet signatures have no public explorer (use `?cluster=custom` with a local RPC).
- **Risk score:** an ordinal 0–100 estimate, **not a probability**. Show the level band (LOW 0–29,
  MEDIUM 30–59, HIGH 60–89, CRITICAL 90–100) and label AI output "AI assessment (heuristic)". When
  `ai.live === false`, label it **"Mocked AI (test/demo)"**.

## 9. Security requirements for the frontend

- Render every user- or agent-supplied string as text: incident `evidence`, `title`, `purpose`, AI
  explanations, agent names, research content.
- Never put session tokens in URLs or `localStorage`. Clear them on logout.
- Never request, store or transmit private keys or seed phrases. Use wallet adapters only.
- Before signing, show what is being signed: kind, vault, amount, recipient, from the
  `AdminTransaction` / `parameters`. Wallets also display the transaction.
- Treat 404 as "not found" without leaking whether the resource exists elsewhere.
- Treat API keys as secrets. The dashboard may display the one-time secret, but never logs or stores it.
