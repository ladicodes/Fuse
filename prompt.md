# FUSE — MASTER BACKEND ENGINEERING SPECIFICATION

## 1. Engineering role and objective

Act as a principal backend engineer, senior Solana protocol engineer, security architect and software testing engineer.

You are responsible for designing, implementing, testing and documenting the complete backend and on-chain infrastructure for Fuse.

Fuse is being built for a highly competitive global Solana hackathon. We are targeting the overall grand prize and relevant agentic AI, financial infrastructure and sponsor tracks.

This must be a functioning, technically defensible product, not a conventional crypto wallet, CRUD application, AI wrapper or collection of mocked integrations.

Prioritize:

- Security and correctness.
- Actual on-chain financial enforcement.
- Clean, maintainable architecture.
- Reliable transaction processing.
- Developer experience.
- Comprehensive automated testing.
- Strong integration between components.
- A compelling, reproducible demonstration.
- Commercial viability beyond the hackathon.

Operate with the engineering discipline expected of a senior engineer building financial infrastructure.

## 2. Mandatory staged implementation protocol

The entire backend is divided into five implementation parts.

You must understand all five parts before implementing any of them because architectural decisions in early stages affect later stages.

However, you MUST NOT implement all five parts at once.

The implementation stages are:

1. Architecture and Backend Foundation.
2. Solana Vault and Financial Policy Engine.
3. Transaction Infrastructure and Developer SDK.
4. AI Security Engine and Dashboard APIs.
5. Integration, Security Audit and Final Verification.

### Mandatory approval gates

Begin with Part 1 only.

When Part 1 is completed:

- Run all relevant tests.
- Inspect the implementation.
- Fix discovered issues.
- Produce the mandatory stage completion report.
- Stop completely.
- Wait for my explicit approval.

Do not begin Part 2 until I explicitly authorize it.

Apply the same process after Parts 2, 3 and 4.

A completed implementation does not automatically authorize the next stage.

Do not interpret silence, successful tests or your own confidence as approval.

Do not proceed merely because a stage appears straightforward.

I will independently review your implementation reports and may provide additional corrections, security requirements or architectural changes.

If I provide corrections:

- Remain within the current stage.
- Investigate the feedback.
- Implement the required fixes.
- Add regression tests.
- Rerun relevant tests.
- Produce an updated completion report.
- Wait for approval again.

### Persistent implementation tracking

Create and maintain:

- `docs/MASTER_SPECIFICATION.md`
- `docs/IMPLEMENTATION_PLAN.md`
- `docs/IMPLEMENTATION_STATUS.md`
- `docs/DECISIONS.md`
- `docs/TEST_RESULTS.md`

Preserve this master specification in the repository so future Claude sessions can recover the full project context.

The implementation status document must contain:

- Current stage.
- Completed stages.
- Approved stages.
- Pending stages.
- Implemented functionality.
- Known limitations.
- Outstanding issues.
- Test results.
- Architectural decisions.
- Required credentials.
- Next authorized action.

Update these documents after every implementation milestone.

If the conversation context is compacted or a new Claude session begins, read these documents before continuing.

Never assume that a previously completed stage has been approved unless approval was explicitly recorded.

## 3. Product definition

Fuse is a programmable financial firewall for autonomous AI agents built on Solana.

As autonomous agents become capable of purchasing services, paying for APIs, managing funds and executing blockchain transactions, businesses need a mechanism to delegate financial authority without surrendering unrestricted control of their assets.

Fuse allows users and organizations to deposit funds into program-controlled vaults and grant limited financial permissions to autonomous agents.

Agents can independently execute permitted financial transactions.

Unauthorized transactions are rejected by the Solana program.

Fuse must protect vault funds against:

- Prompt injection.
- Compromised AI agents.
- Compromised delegated agent credentials.
- Unauthorized recipients.
- Excessive spending.
- Unsupported assets.
- Expired permissions.
- Revoked permissions.
- Repeated payment attempts.
- Direct attempts to bypass the Fuse backend.

The fundamental principle is:

**AI can propose financial actions, but it cannot override financial authority.**

## 4. Core architectural invariants

These requirements apply to every implementation stage.

1. The Solana program is the authoritative enforcement layer for financial permissions.
2. The backend provides authentication, orchestration, indexing, simulation, monitoring and developer experience.
3. The AI security engine provides contextual analysis and threat detection.
4. PostgreSQL is not the authoritative source of on-chain balances or financial permissions.
5. An autonomous agent must never have unrestricted signing authority over a vault.
6. Backend administrators must not be able to arbitrarily withdraw user funds.
7. AI-generated decisions must never override on-chain policies.
8. User wallet seed phrases and private keys must never be stored in the database.
9. A valid API key alone must not authorize an on-chain withdrawal.
10. Blockchain transaction success must never be fabricated.
11. Mocked integrations must be explicitly identified.
12. Financial amounts must use integer base units.
13. Failed transactions must not consume spending allowances.
14. Direct invocation of the Solana program must enforce the same financial restrictions as API-mediated execution.
15. Security guarantees must be accurately distinguished from heuristic detection.

For the initial MVP, restrict delegated financial operations to explicitly supported SPL token transfers.

Do not expose arbitrary CPI execution or unrestricted transaction signing.

Do not expand the scope into a general-purpose smart wallet unless explicitly authorized.

## 5. Recommended technology stack

Inspect the existing repository before finalizing technology decisions.

### Backend

- Node.js.
- TypeScript with strict mode.
- Fastify.
- Zod.
- PostgreSQL.
- Supabase for hosted PostgreSQL and authentication where appropriate.
- Drizzle ORM or an appropriate existing ORM.
- Pino structured logging.
- OpenAPI.
- Vitest.

### Blockchain

- Solana.
- Rust.
- Anchor.
- Program Derived Addresses.
- SPL Token Program.
- Compatible Solana TypeScript client libraries.
- Local Solana validator or a suitable program integration testing environment.
- Solana devnet.

### AI and security

- Provider-independent LLM interface.
- Configurable AI provider.
- Deterministic security rules.
- Structured AI output validation.
- Firecrawl for controlled external-content demonstrations.

### Infrastructure

- Environment-based configuration.
- Database migrations.
- Background reconciliation workers.
- GitHub Actions.
- Docker support where appropriate.

Prefer a modular monolith.

Do not introduce unnecessary microservices, Redis, Kafka or Kubernetes.

Verify current dependency compatibility using official documentation before installation.

Do not introduce conflicting Solana libraries without justification.

## 6. Proposed repository structure

Adapt this structure to the actual repository.

```text
fuse/
  apps/
    api/
      src/
        config/
        plugins/
        middleware/
        modules/
          auth/
          organizations/
          agents/
          vaults/
          policies/
          transactions/
          security/
          incidents/
          audit/
          dashboard/
          webhooks/
        blockchain/
        workers/
        shared/
      tests/

  programs/
    fuse/
      src/
        instructions/
        state/
        constants.rs
        errors.rs
        events.rs
        lib.rs

  packages/
    sdk/
    shared/
    security-engine/

  database/
    migrations/
    seeds/

  tests/
    integration/
    e2e/
    security/

  scripts/
  docs/
  .github/workflows/
  .env.example
  README.md
```

Do not create empty abstractions or placeholder modules simply to match this structure.

---

# PART 1 — ARCHITECTURE AND BACKEND FOUNDATION

## Objective

Establish a secure, tested backend foundation and define the architectural contracts that will govern the entire implementation.

Do not implement the Solana financial protocol yet.

## 1.1 Repository and environment inspection

Before writing application code:

- Inspect the entire repository.
- Determine whether frontend, backend or blockchain code already exists.
- Inspect Git status, branches and uncommitted changes.
- Identify existing conventions and dependencies.
- Inspect any existing frontend API requirements.
- Check available Node.js, package manager, Rust, Cargo, Solana CLI, Anchor CLI and PostgreSQL installations.
- Check whether the required testing tools are available.
- Identify missing dependencies.
- Verify dependency compatibility.
- Identify potential implementation and security risks.

Preserve existing work.

Do not overwrite files or initialize conflicting project structures.

Do not perform destructive environment changes.

If a required tool is missing, document the blocker and provide the exact installation instructions.

Do not claim that unavailable infrastructure has been tested.

## 1.2 Architecture and planning

Create:

- `docs/ARCHITECTURE.md`
- `docs/THREAT_MODEL.md`
- `docs/API_CONTRACT.md`
- `docs/IMPLEMENTATION_PLAN.md`
- `docs/TEST_STRATEGY.md`

Define:

- System architecture.
- Module dependencies.
- Database schema.
- Authentication and authorization.
- On-chain account structure.
- Transaction lifecycle.
- Financial policy semantics.
- Threat model.
- Trust assumptions.
- API contracts.
- SDK interface.
- Testing strategy.
- Hackathon priorities.
- Explicitly deferred functionality.

The threat model must assume an attacker can control:

- Agent prompts.
- External content consumed by an agent.
- Agent API requests.
- Delegated agent signing keys.
- Payment parameters.
- Recipient accounts.
- Request timing.

Assume the vault owner's signing key and Solana consensus are not compromised.

Explicitly document what Fuse protects and what it does not protect.

## 1.3 Backend initialization

Implement:

- TypeScript project configuration.
- Fastify application.
- Environment validation.
- Configuration management.
- Structured logging.
- Request identifiers.
- Centralized error handling.
- Consistent API response formats.
- Input validation.
- CORS configuration.
- Request size limits.
- Rate-limiting foundation.
- Health endpoint.
- Readiness endpoint.
- OpenAPI documentation.
- Development and test commands.

Use strict TypeScript.

Avoid unnecessary `any` types.

Do not expose internal stack traces or sensitive configuration in production responses.

## 1.4 Database foundation

Design the complete database schema, but introduce tables through stage-appropriate migrations.

Part 1 should implement the foundational tables for:

- Users.
- Organizations.
- Organization memberships.
- Wallet ownership challenges.
- Verified wallet associations.
- Agents.
- Agent API keys.
- Foundational audit events.

Plan later tables for:

- Vault references.
- Policy snapshots.
- Transaction requests.
- Transaction attempts.
- Transaction confirmations.
- Security incidents.
- Webhook endpoints.
- Webhook delivery attempts.

Implement:

- Foreign keys.
- Unique constraints.
- Check constraints.
- Appropriate indexes.
- Migration tooling.
- Development seed data.
- Database test isolation.
- Explicit timestamp conventions.

Do not use floating-point financial representations.

Design financial serialization around integer base units and safe string representations.

## 1.5 Authentication and authorization

Implement:

- User authentication.
- Wallet ownership verification.
- Signed, expiring, single-use wallet challenges.
- Session or token validation.
- User profiles.
- Organizations.
- Organization membership.
- Owner and authorized operator roles.
- Resource ownership enforcement.

Wallet challenges must bind the intended domain, action, nonce and expiration.

Prevent replayed authentication challenges.

Choose a coherent authentication architecture rather than implementing multiple overlapping authentication systems unnecessarily.

Prevent cross-organization resource access.

## 1.6 Agent registry and API credentials

Implement:

- Agent registration.
- Agent listing.
- Agent details.
- Agent metadata updates.
- Agent public-key association.
- Agent API key creation.
- API key listing.
- API key rotation.
- API key revocation.
- Agent-scoped authorization.

Agent records should include:

- Unique identifier.
- Organization identifier.
- Name.
- Description.
- Public key.
- Created and updated timestamps.
- Last observed activity.

API keys must:

- Use cryptographically secure randomness.
- Be displayed in full only upon creation.
- Be stored as secure hashes or keyed digests.
- Have identifiable prefixes.
- Support expiration.
- Support revocation.
- Never appear in logs.

Registering an agent in PostgreSQL must not automatically grant on-chain spending authority.

On-chain delegation will be implemented in Part 2.

## 1.7 Part 1 API endpoints

Implement the appropriate subset of:

```text
GET    /health
GET    /ready

POST   /api/v1/auth/wallet/challenge
POST   /api/v1/auth/wallet/verify
GET    /api/v1/auth/me

POST   /api/v1/organizations
GET    /api/v1/organizations
GET    /api/v1/organizations/:id

POST   /api/v1/agents
GET    /api/v1/agents
GET    /api/v1/agents/:id
PATCH  /api/v1/agents/:id

POST   /api/v1/agents/:id/api-keys
GET    /api/v1/agents/:id/api-keys
POST   /api/v1/agents/:id/api-keys/:keyId/rotate
DELETE /api/v1/agents/:id/api-keys/:keyId
```

Refine endpoint contracts where necessary and document decisions.

## 1.8 Part 1 testing

Write meaningful unit and integration tests covering:

- Environment validation.
- Health and readiness.
- Request validation.
- Error handling.
- Wallet signature verification.
- Expired challenges.
- Replayed challenges.
- Invalid signatures.
- Authentication.
- Organization isolation.
- Role authorization.
- Agent registration.
- Agent ownership.
- API key creation.
- API key validation.
- API key rotation.
- API key revocation.
- Expired API keys.
- Cross-organization access attempts.
- Database constraints.
- Secret redaction.

Run:

- Unit tests.
- Database integration tests.
- Type checking.
- Linting.
- Backend build.

Use a real test PostgreSQL database for database integration verification where available.

Clearly distinguish mocked tests from real integration tests.

## Part 1 acceptance criteria

Part 1 is complete only when:

- The architecture and threat model are documented.
- The backend starts successfully.
- Environment validation works.
- Database migrations are verified.
- Authentication works.
- Organizations and agent ownership are enforced.
- API credentials are securely managed.
- Relevant tests pass.
- The implementation is ready for Solana protocol integration.

Produce the mandatory completion report.

STOP.

Do not begin Part 2 until I explicitly approve Part 1.

---

# PART 2 — SOLANA VAULT AND FINANCIAL POLICY ENGINE

## Objective

Implement the core financial security protocol.

This is the most security-critical stage of Fuse.

The on-chain program must protect funds independently of the backend and AI security engine.

## 2.1 Solana program initialization

Implement a custom Anchor program using compatible versions of Rust, Solana and Anchor.

Define:

- Program configuration.
- Account structures.
- PDA derivation.
- Instruction interfaces.
- Custom program errors.
- Events.
- Account versioning.
- Bounded account sizes.

Document the exact account relationships.

## 2.2 Program-controlled vaults

Each vault must contain:

- Human-controlled owner authority.
- Unique vault identifier.
- PDA-controlled token authority.
- Supported token mint.
- Active or paused state.
- Relevant account bumps.
- Account version.
- Associated delegated authorization records.

For the MVP, prioritize one supported SPL token mint per vault.

Use a clearly identified test token or devnet USDC where available.

Do not assume a particular mint is official USDC without verification.

Implement instructions for:

- Vault creation.
- Token deposits.
- Owner-authorized withdrawals.
- Agent delegation.
- Policy updates.
- Authorized agent payments.
- Vault pause.
- Vault resume.
- Agent pause.
- Agent resume where permitted.
- Agent revocation.
- Safe account closure where necessary.

The owner retains authority over withdrawals and policy administration.

The backend must not possess the owner's private key.

An agent must not be able to withdraw arbitrary funds, modify its own permissions or change vault ownership.

## 2.3 On-chain financial policies

Implement policy accounts associated with a specific vault and delegated agent signer.

Support:

### Spending restrictions

- Maximum amount per transaction.
- Maximum cumulative daily spending.
- Maximum lifetime spending.
- Allowed token mint.
- Authorization start time.
- Authorization expiration time.

### Recipient restrictions

- Explicit recipient allowlist.
- Optional unrestricted recipient mode controlled only by the owner.
- Validation of the actual recipient token-account authority.

### Operational restrictions

- Active, paused or revoked agent status.
- Vault pause status.
- Supported operation type.
- Policy version.

Define spending-window semantics precisely.

A fixed UTC daily window is acceptable for the MVP.

Do not describe it as a rolling 24-hour window unless implemented accordingly.

Use Solana's Clock sysvar.

Use checked integer arithmetic.

Use bounded on-chain structures.

Ensure concurrent transactions cannot collectively exceed spending limits.

Ensure policy updates cannot reset previously consumed spending allowances.

Define secure semantics for agent key rotation, revocation and reauthorization.

Do not allow account closure and recreation to bypass lifetime spending limits or replay protection.

## 2.4 Payment execution

Every agent-initiated payment must independently validate:

1. Vault and policy account relationships.
2. Delegated agent signature.
3. Vault active status.
4. Agent active status.
5. Authorization validity period.
6. Supported token mint.
7. Actual recipient token-account authority.
8. Recipient allowlist.
9. Maximum transaction amount.
10. Remaining daily allowance.
11. Remaining lifetime allowance.
12. Logical payment uniqueness.
13. Available vault balance.

Only after these checks pass may the program transfer funds.

Update spending counters and transfer tokens atomically.

Rejected transactions must not change vault balances or spending counters.

Use stable custom errors.

Emit appropriate events for successful payments and administrative changes.

Remember that failed Solana transactions cannot persist incident counters or other state changes.

## 2.5 Mandatory protocol security controls

Implement and verify:

- Signer validation.
- Account ownership validation.
- PDA seed and bump validation.
- Token mint validation.
- Token account authority validation.
- Token program validation.
- Vault-to-policy binding.
- Agent-to-policy binding.
- Account substitution protection.
- Checked arithmetic.
- Safe initialization.
- Replay protection.
- Duplicate payment protection.
- Unauthorized policy-update protection.
- Unauthorized account-closure protection.

Choose and document a replay-protection mechanism with clear storage and account-lifecycle semantics.

Do not expose arbitrary CPI.

Do not accept arbitrary transaction instructions as trusted.

Restrict supported token programs and token features to those explicitly implemented and tested.

## 2.6 Backend blockchain integration foundation

Implement the typed blockchain client required by later stages.

Support:

- Reading vault accounts.
- Reading policy accounts.
- Reading token balances.
- Reading spending counters.
- Constructing owner-authorized instructions.
- Constructing supported agent payment instructions.
- Mapping program errors.
- Serializing financial amounts safely.

Add database migrations for vault references and policy snapshots where required.

Cached blockchain state must not override authoritative on-chain state.

## 2.7 Part 2 testing

### Positive tests

Test:

- Vault creation.
- Valid deposits.
- Owner withdrawals.
- Agent delegation.
- Policy creation.
- Valid agent payments.
- Correct spending counters.
- Policy updates.
- Vault pause and resume.
- Agent pause.
- Agent revocation.

### Adversarial tests

Test:

- Unauthorized signer.
- Incorrect vault.
- Incorrect policy account.
- Incorrect PDA.
- Incorrect mint.
- Invalid token program.
- Unauthorized recipient.
- Incorrect recipient token-account authority.
- Per-transaction limit violation.
- Daily limit violation.
- Lifetime limit violation.
- Expired authorization.
- Authorization not yet active.
- Revoked agent.
- Paused vault.
- Paused agent.
- Unauthorized policy modification.
- Unauthorized withdrawal.
- Insufficient balance.
- Zero-value payment.
- Arithmetic overflow.
- Replayed payment.
- Duplicate payment.
- Account substitution.
- Concurrent spending attempts.
- Policy updates attempting to reset allowances.
- Account closure and recreation bypass attempts.
- Direct backend bypass.

For rejected payments, assert that token balances and spending counters remain unchanged.

Use an actual Solana execution testing environment.

Do not mock successful Anchor instruction execution.

Run the relevant Rust, Anchor and TypeScript tests.

Rerun the Part 1 regression suite.

## Part 2 acceptance criteria

Part 2 is complete only when:

- The Solana program builds successfully.
- Vaults are controlled by the program.
- Owners can deposit and withdraw.
- Agents receive restricted delegated authority.
- Authorized payments succeed.
- Unauthorized payments fail on-chain.
- Spending counters remain correct.
- Replay and duplicate protection work.
- Revocation works.
- Direct backend bypass attempts fail.
- Security tests provide actual execution evidence.
- Part 1 functionality remains intact.

Produce the mandatory completion report, including the on-chain instruction inventory, account structures and security invariants.

STOP.

Do not begin Part 3 until I explicitly approve Part 2.

---

# PART 3 — TRANSACTION INFRASTRUCTURE AND DEVELOPER SDK

## Objective

Connect the backend to the Solana protocol and provide a complete, reliable developer-facing financial transaction workflow.

## 3.1 Vault and policy APIs

Implement APIs for:

- Vault creation transaction preparation.
- Vault listing.
- Vault details.
- Vault balances.
- Deposit transaction preparation.
- Withdrawal transaction preparation.
- Policy creation.
- Policy updates.
- Policy retrieval.
- Spending allowance retrieval.
- Agent delegation.
- Agent revocation.
- Vault pause and resume.

Owner-authorized operations must prepare transactions for the owner's wallet to sign.

Do not implement privileged owner operations as ordinary database mutations.

Track administrative transaction confirmation before reporting an on-chain policy change as effective.

## 3.2 Transaction lifecycle

Implement a structured payment request containing:

- Agent identifier.
- Vault identifier.
- Recipient address.
- Token mint.
- Amount in integer base units.
- Payment purpose.
- Idempotency key.
- Optional contextual metadata.

The payment lifecycle must:

1. Authenticate the API caller.
2. Verify agent scope and resource ownership.
3. Validate the request.
4. Retrieve authoritative on-chain state.
5. Perform deterministic policy prechecks.
6. Perform security analysis where available.
7. Construct the supported transaction.
8. Simulate the transaction where appropriate.
9. Obtain the delegated agent signature.
10. Submit the transaction.
11. Track confirmation.
12. Reconcile the final outcome.
13. Update transaction history and audit records.

Part 3 may expose a typed security-analysis interface for Part 4.

Do not claim that AI analysis is implemented before Part 4.

## 3.3 Transaction state machine

Implement clearly defined states such as:

- REQUESTED.
- VALIDATING.
- BLOCKED.
- AWAITING_SIGNATURE.
- SUBMITTED.
- CONFIRMED.
- FAILED.
- EXPIRED.
- UNKNOWN.

Define allowed transitions.

Distinguish:

- Backend rejection.
- Simulation rejection.
- On-chain failure.
- RPC communication failure.
- Expired blockhash.
- Unknown transaction outcome.
- Confirmed execution.

Never report a submitted transaction as confirmed prematurely.

Do not blindly retry payments when their previous execution status is unknown.

Implement safe idempotency and reconciliation.

Bind signed transactions to the reviewed transaction intent.

Prevent clients from replacing the amount, recipient, mint or instructions after validation.

Validate submitted transaction messages against the prepared intent.

Treat simulation as advisory.

The on-chain program must enforce the final financial decision.

## 3.4 Persistence and reconciliation

Implement migrations and repositories for:

- Transaction requests.
- Transaction attempts.
- Transaction confirmations.
- Policy snapshots.
- Relevant audit events.

Implement a background reconciliation worker.

The worker must:

- Check pending transactions.
- Resolve unknown outcomes.
- Update confirmed and failed statuses.
- Handle RPC interruptions.
- Synchronize relevant on-chain state.
- Avoid processing the same event twice.
- Recover safely after restart.

Document the limitations of detecting externally executed transactions.

Do not claim complete blockchain monitoring unless implemented.

## 3.5 Developer SDK

Build a lightweight TypeScript SDK.

The SDK should allow developers to integrate Fuse into autonomous agents without needing to understand the entire Solana implementation.

Example:

```typescript
const fuse = new FuseClient({
  apiKey: process.env.FUSE_API_KEY,
  baseUrl: process.env.FUSE_API_URL,
  signer: agentSigner,
});

const payment = await fuse.pay({
  vaultId: "vault_123",
  recipient: recipientAddress,
  amount: "5000000",
  mint: tokenMint,
  purpose: "Research API payment",
  idempotencyKey: "research-task-001",
});
```

Support:

- Payment validation.
- Transaction preparation.
- External signing.
- Transaction submission.
- Confirmation tracking.
- Policy retrieval.
- Remaining allowance retrieval.
- Structured errors.
- Security rejection reasons.

Support externally managed delegated signers.

Do not embed private keys in SDK examples.

Provide working examples for:

- A normal application.
- An autonomous agent.
- An unauthorized payment attempt.

The SDK must distinguish blocked, pending, failed and confirmed payments.

## 3.6 Part 3 API endpoints

Implement appropriate endpoints under `/api/v1`.

```text
POST /vaults
GET  /vaults
GET  /vaults/:id
GET  /vaults/:id/balance

POST /vaults/:id/deposit/prepare
POST /vaults/:id/withdraw/prepare
POST /vaults/:id/pause/prepare
POST /vaults/:id/resume/prepare

GET   /vaults/:id/policies
POST  /vaults/:id/policies/prepare
PATCH /policies/:id/prepare
POST  /policies/:id/revoke/prepare
GET   /policies/:id/usage

POST /transactions/validate
POST /transactions/prepare
POST /transactions/submit
GET  /transactions
GET  /transactions/:id
GET  /transactions/:id/status
```

Refine these contracts where necessary.

Document exact request and response schemas.

Use appropriate HTTP status codes and stable machine-readable error codes.

## 3.7 Part 3 testing

Test:

- Vault API ownership.
- Policy API ownership.
- Owner-authorized transaction preparation.
- Agent-scoped transaction preparation.
- Financial amount serialization.
- Deterministic policy prechecks.
- Transaction message integrity.
- External signing.
- Transaction submission.
- Transaction confirmation.
- State-machine transitions.
- Idempotency.
- Concurrent requests.
- Duplicate payment requests.
- RPC outages.
- RPC timeouts after submission.
- Expired blockhashes.
- Worker restart during reconciliation.
- Database failures.
- SDK integration.
- Unauthorized transaction substitution.

Run an end-to-end workflow against the actual Solana program and test PostgreSQL database where available.

Rerun all Part 1 and Part 2 tests.

## Part 3 acceptance criteria

Part 3 is complete only when:

- The backend communicates with the actual Solana program.
- Owners can prepare administrative transactions.
- Agents can prepare, sign and submit supported payments.
- Transaction outcomes are tracked accurately.
- Idempotency prevents duplicate logical payments.
- Reconciliation handles uncertain outcomes.
- The SDK works against the implemented backend.
- The full payment workflow is demonstrated.
- Previous functionality remains intact.

Produce the mandatory completion report, including example API requests, SDK usage and actual blockchain execution evidence.

STOP.

Do not begin Part 4 until I explicitly approve Part 3.

---

# PART 4 — AI SECURITY ENGINE, INCIDENT MANAGEMENT AND DASHBOARD APIs

## Objective

Introduce the agentic security capabilities that make Fuse more than a programmable vault.

The AI must perform useful contextual security analysis while remaining subordinate to deterministic and on-chain financial controls.

## 4.1 Deterministic security engine

Implement detection for:

- Spending-limit violations.
- Unauthorized recipients.
- Unsupported tokens.
- Expired authorization.
- Revoked agents.
- Paused vaults.
- Repeated rejected payment attempts.
- Unexpected payment patterns.
- Unusually large payments relative to configured limits.
- Transaction-intent mismatches.
- Unexpected recipient changes.

Use stable machine-readable reason codes.

Distinguish guaranteed policy violations from heuristic anomalies.

## 4.2 Contextual AI analysis

Implement a provider-independent LLM security-analysis interface.

The AI may examine:

- Payment purpose.
- Agent task context.
- Untrusted external content.
- Suspicious instructions.
- Unexpected recipient changes.
- Potential prompt injection.
- Contextual inconsistencies.

Return structured output resembling:

```json
{
  "riskLevel": "HIGH",
  "riskScore": 85,
  "signals": [
    {
      "code": "SUSPICIOUS_RECIPIENT_CHANGE",
      "description": "The requested recipient differs from the expected service provider."
    }
  ],
  "recommendation": "BLOCK",
  "explanation": "The payment context contains suspicious instructions."
}
```

The AI engine must never:

- Hold signing keys.
- Modify financial policies.
- Execute arbitrary transactions.
- Override deterministic rejections.
- Approve transactions violating on-chain policies.
- Receive unnecessary secrets.

Treat all external content as untrusted data.

Validate AI responses using strict schemas.

Handle:

- Provider timeouts.
- Provider outages.
- Malformed responses.
- Invalid risk scores.
- Unexpected output.
- Prompt injection targeting the security-analysis model itself.

Support clearly documented security modes:

- Deterministic-only mode.
- Advisory AI analysis.
- Required AI analysis where appropriate.

Required analysis must fail closed when unavailable.

Advisory analysis may continue only where deterministic policies permit, with the unavailability recorded.

Document that backend AI-based blocking cannot prevent an authorized signer from directly invoking an otherwise permitted on-chain payment.

Do not misrepresent contextual AI detection as a cryptographic guarantee.

## 4.3 Firecrawl integration

Where credentials and time permit, integrate Firecrawl into a controlled demonstration of an autonomous research agent processing external content.

The integration should demonstrate:

- Retrieval of external content.
- Agent task execution.
- A legitimate payment request.
- Suspicious payment instructions embedded in controlled external content.
- Contextual threat analysis.
- Deterministic or on-chain rejection of prohibited payments.

Do not make the demonstration dependent on an LLM reliably following malicious instructions.

Provide a deterministic attack simulation harness.

Clearly identify controlled simulations.

Protect URL-fetching functionality against SSRF and unsafe destinations.

Do not expose secrets to retrieved external content.

If credentials are unavailable, implement the provider interface and deterministic tests, and report the live integration as unverified.

## 4.4 Incident management

Implement security incident records containing:

- Incident identifier.
- Organization.
- Agent.
- Vault.
- Related transaction request.
- Severity.
- Reason codes.
- Relevant evidence.
- Detection source.
- Timestamp.
- Resolution status.

Support:

- Incident creation.
- Incident listing.
- Incident details.
- Filtering.
- Acknowledgement.
- Resolution.
- Security activity summaries.

Incident types should include:

- Spending-limit violation.
- Unauthorized recipient.
- Revoked-agent attempt.
- Expired authorization.
- Suspicious payment pattern.
- Potential prompt injection.
- Simulation failure.
- Repeated rejected attempts.

Distinguish observed incidents from inferred or simulated incidents.

Failed Solana transactions cannot persist on-chain incident state.

Record observed failures through backend monitoring and transaction metadata.

## 4.5 Emergency controls and circuit breakers

Integrate owner-authorized:

- Vault pause.
- Agent pause.
- Agent revocation.
- Vault resume.

Distinguish between:

- API credential suspension.
- Actual on-chain suspension.

Never claim that revoking an API key automatically revokes an agent's on-chain authority.

If implementing automated on-chain circuit breakers, use a narrowly scoped owner-authorized guardian.

The guardian must not be able to:

- Withdraw funds.
- Increase spending limits.
- Modify recipients.
- Change ownership.
- Resume spending.

If guardian-based pausing cannot be implemented and tested securely within the hackathon, explicitly defer it.

Working owner-authorized emergency controls are mandatory.

## 4.6 Dashboard APIs

Provide backend capabilities for a premium security dashboard.

Implement metrics for:

- Vault balances grouped by token mint.
- Authorized spending.
- Confirmed spending.
- Remaining allowances.
- Active agents.
- Revoked agents.
- Paused vaults.
- Blocked payment requests.
- Security incidents by severity.
- Recent transactions.
- Policy utilization.
- Transaction status distribution.

Use actual persisted and reconciled data.

Do not hardcode dashboard metrics.

Do not label the sum of rejected transaction amounts as verified financial losses prevented.

Clearly distinguish:

- Attempted unauthorized spending.
- Confirmed spending.
- Available vault funds.
- Observed blocked requests.

Implement an activity feed using polling, SSE or an appropriate lightweight mechanism.

Do not introduce unnecessary real-time infrastructure.

## 4.7 Webhooks

If core implementation and testing are complete, implement signed outgoing webhooks for:

- Payment confirmed.
- Payment rejected.
- Payment failed.
- Security incident created.
- Agent revoked.
- Vault paused.

Support:

- HMAC signatures.
- Unique delivery identifiers.
- Bounded retries.
- Exponential backoff.
- Delivery status tracking.

Protect webhook delivery against SSRF, private network destinations, cloud metadata endpoints and unsafe URL schemes.

If webhooks threaten the core timeline, explicitly defer them.

## 4.8 Part 4 API endpoints

Implement:

```text
POST /api/v1/security/analyze

GET  /api/v1/security/incidents
GET  /api/v1/security/incidents/:id
POST /api/v1/security/incidents/:id/acknowledge
POST /api/v1/security/incidents/:id/resolve

GET /api/v1/dashboard/overview
GET /api/v1/dashboard/spending
GET /api/v1/dashboard/security
GET /api/v1/dashboard/activity
GET /api/v1/dashboard/agents
```

Add emergency-control and webhook endpoints where appropriate.

Maintain consistent API conventions.

## 4.9 Part 4 testing

Test:

- Deterministic security rules.
- Risk signal generation.
- AI output schema validation.
- AI provider timeouts.
- AI provider outages.
- Malformed AI responses.
- Required-analysis failure behavior.
- Advisory-analysis failure behavior.
- Prompt-injection detection.
- Security-analysis prompt injection.
- Incident creation.
- Incident authorization.
- Incident filtering.
- Dashboard aggregation.
- Dashboard organization isolation.
- Emergency controls.
- Webhook signatures and delivery if implemented.
- SSRF protection where applicable.
- Integration between transaction orchestration and security analysis.

Mock external AI providers in deterministic automated tests.

Separately verify the actual provider integration when credentials are available.

Rerun all previous test suites.

## Part 4 acceptance criteria

Part 4 is complete only when:

- Deterministic security analysis works.
- AI analysis is integrated with validated outputs.
- AI cannot override on-chain policies.
- Security incidents are persisted.
- Emergency controls work.
- Dashboard APIs return actual data.
- The controlled agentic threat demonstration works.
- External integration limitations are documented.
- All previous functionality remains intact.

Produce the mandatory completion report.

STOP.

Do not begin Part 5 until I explicitly approve Part 4.

---

# PART 5 — INTEGRATION, SECURITY AUDIT AND FINAL VERIFICATION

## Objective

Verify the entire product as an integrated system, identify remaining security vulnerabilities, prepare the hackathon demonstration and provide a complete frontend integration handoff.

Do not use this stage to introduce unrelated features.

## 5.1 Full integration verification

Inspect all implemented components.

Verify:

- Authentication.
- Organizations.
- Agent registry.
- API credentials.
- Solana vaults.
- Deposits.
- Withdrawals.
- Delegated authority.
- Financial policies.
- Payment execution.
- Transaction reconciliation.
- AI analysis.
- Incident management.
- Emergency controls.
- Dashboard APIs.
- Developer SDK.
- Webhooks if implemented.

Identify disconnected components, incomplete workflows, placeholder implementations and inconsistent API contracts.

Remove misleading mocks from production execution paths.

Fix integration issues before proceeding.

## 5.2 Mandatory demonstration scenarios

Build reproducible demonstration scripts.

### Scenario A: legitimate autonomous payment

1. An owner creates a vault.
2. The owner deposits 100 development tokens.
3. The owner authorizes an AI research agent.
4. The agent receives a maximum transaction allowance of 10 tokens.
5. The agent receives a daily allowance of 25 tokens.
6. The agent receives an explicit recipient allowlist.
7. The agent initiates an authorized payment of 5 tokens.
8. Fuse validates and executes the payment.
9. The transaction is confirmed.
10. The vault balance and remaining allowance update correctly.
11. The dashboard reflects the confirmed transaction.

### Scenario B: compromised autonomous agent

1. An agent processes controlled external content containing suspicious payment instructions.
2. The content attempts to influence the agent to initiate an unauthorized payment.
3. The agent submits a prohibited payment request.
4. Contextual security analysis identifies suspicious signals where possible.
5. Fuse rejects the request.
6. A security incident is recorded.
7. The vault balance remains unchanged by the rejected payment.

Use Firecrawl where the integration is available and verified.

Clearly distinguish controlled attack simulations from observed attacks.

### Scenario C: direct backend bypass

This scenario is mandatory and must use actual Solana execution.

Using the delegated agent signer, construct an unauthorized payment directly against the Fuse Solana program without calling the Fuse REST API.

Demonstrate:

- The program rejects the payment.
- The rejection is caused by an actual on-chain policy violation.
- Vault balances remain unchanged.
- Spending counters remain unchanged.

This is the primary proof that Fuse is not merely an API-level security wrapper.

### Scenario D: emergency revocation

1. The owner revokes an agent's authority.
2. Confirm the revocation transaction.
3. The agent attempts an otherwise permitted payment.
4. The Solana program rejects the payment.
5. The dashboard reflects the confirmed revocation.

### Scenario E: cumulative spending protection

Execute multiple individually permitted payments.

Demonstrate that a subsequent payment exceeding the cumulative daily allowance is rejected, even though the individual amount is within the per-transaction limit.

### Scenario F: duplicate and concurrent payment protection

Demonstrate:

- Repeated logical payment requests cannot cause duplicate settlement.
- Concurrent transactions cannot collectively exceed the spending allowance.
- Failed or uncertain RPC responses do not result in accidental double payment.

## 5.3 Independent adversarial security review

Review the entire implementation as if you were a hostile external engineer.

Attempt to identify ways to:

- Drain the vault.
- Bypass spending limits.
- Pay unauthorized recipients.
- Reuse payment authorizations.
- Reset spending counters.
- Modify policies without owner approval.
- Bypass revocation.
- Substitute token accounts.
- Exploit account initialization.
- Exploit account closure.
- Execute duplicate payments.
- Manipulate transaction messages.
- Access another organization's resources.
- Leak credentials.
- Forge wallet authentication.
- Misrepresent transaction confirmation.
- Exploit webhook delivery.
- Manipulate AI risk analysis.
- Abuse API authentication.
- Exploit reconciliation races.

Create `docs/SECURITY_REVIEW.md`.

Include:

- Findings.
- Severity.
- Evidence.
- Affected components.
- Fixes implemented.
- Regression tests.
- Remaining limitations.
- Trust assumptions.

Fix all identified critical and high-severity issues before declaring completion.

If a serious issue cannot be fixed, explicitly report the backend as not ready for financial use.

Do not describe the protocol as externally audited or production-secure merely because internal tests pass.

## 5.4 Full regression suite

Run:

- Backend unit tests.
- Backend integration tests.
- Database integration tests.
- Solana program tests.
- Adversarial program tests.
- SDK tests.
- AI security tests.
- End-to-end tests.
- Type checking.
- Linting.
- Backend build.
- Solana program build.
- Database migration verification.
- Demonstration scripts.

Record actual results.

Report passed, failed and skipped tests separately.

Do not hide skipped tests.

Do not weaken assertions simply to make tests pass.

Do not fabricate test counts, transaction signatures or execution evidence.

## 5.5 Devnet readiness

Prepare the project for Solana devnet verification.

Verify:

- Program build.
- Program configuration.
- Program ID consistency.
- Network configuration.
- Token mint configuration.
- Deployment instructions.
- RPC configuration.
- Required wallet funding.
- Backend environment configuration.

If deployment requires credentials, funds or external authorization, stop that operation and request my input.

Do not deploy to mainnet.

Do not deploy externally without my explicit authorization.

Once authorized, verify actual devnet transactions and provide transaction signatures and explorer references.

If deployment is not authorized or cannot be completed, distinguish local execution verification from devnet verification.

## 5.6 Frontend integration handoff

Create `docs/FRONTEND_INTEGRATION.md`.

Include:

- Complete API endpoint inventory.
- Authentication flow.
- Organization flow.
- Agent creation flow.
- API key management.
- Vault creation flow.
- Deposit and withdrawal flow.
- Policy configuration.
- Delegated agent authorization.
- Transaction preparation.
- Wallet signing.
- Transaction submission.
- Confirmation tracking.
- Security incidents.
- Emergency controls.
- Dashboard metrics.
- Activity feed.
- Error codes.
- Loading and pending states.
- Example requests and responses.
- TypeScript interfaces.
- Required frontend environment variables.

Clearly identify which operations require wallet signatures.

Explain how the frontend should distinguish:

- Backend validation.
- Pending on-chain confirmation.
- Confirmed execution.
- Rejected transactions.
- Failed transactions.
- Unknown outcomes.

Do not implement the frontend unless explicitly authorized.

## 5.7 Documentation and developer experience

Complete the root README.

Include:

- What Fuse is.
- The problem it solves.
- Architecture.
- Security model.
- Security guarantees and limitations.
- Technology stack.
- Prerequisites.
- Local setup.
- Environment configuration.
- Database migrations.
- Solana program build.
- Local execution setup.
- Backend startup.
- SDK usage.
- API documentation.
- Test commands.
- Demonstration commands.
- Devnet deployment instructions.
- Known limitations.

Provide `.env.example` without secrets.

Provide convenient scripts for setup, testing and demonstrations.

Document macOS-specific requirements.

## 5.8 Final acceptance criteria

The backend is complete only when:

- The entire integrated workflow works.
- Authorized agent payments succeed.
- Unauthorized payments fail on-chain.
- Direct backend bypass attempts fail.
- Revoked agents cannot spend.
- Concurrent transactions cannot exceed allowances.
- Duplicate logical payments cannot settle twice.
- Transaction outcomes are accurately reconciled.
- Security analysis and incidents work.
- Dashboard APIs return actual data.
- The developer SDK works.
- All mandatory security tests pass.
- Remaining limitations are explicitly documented.
- The frontend integration contract is complete.
- The demonstration is reproducible.

Produce the final implementation report.

STOP.

Wait for my final review.

---

# CROSS-STAGE ENGINEERING REQUIREMENTS

## A. Testing discipline

After implementing each module:

1. Write or update relevant tests.
2. Run the tests.
3. Run type checking.
4. Run linting.
5. Fix discovered failures.
6. Record actual results.
7. Continue within the authorized stage.

At the end of every stage, rerun the cumulative regression suite.

Never postpone all testing until Part 5.

Never present mocked blockchain execution as actual Solana integration.

Never present mocked database behavior as verified PostgreSQL integration.

Do not prioritize artificial test counts over meaningful assertions.

## B. Financial correctness

Throughout implementation:

- Use integer base units.
- Use checked arithmetic.
- Avoid unsafe JavaScript number conversions.
- Preserve financial precision across database, API and SDK boundaries.
- Prevent duplicate financial operations.
- Handle concurrent requests.
- Distinguish pending and confirmed transactions.
- Never trust cached balances as authoritative.
- Never blindly retry uncertain financial operations.

## C. Security discipline

Throughout implementation:

- Validate all external input.
- Enforce resource ownership.
- Prevent cross-organization access.
- Redact credentials.
- Never commit secrets.
- Never store user private keys.
- Never grant unrestricted vault access to agents.
- Never allow AI to override financial policies.
- Never expose unrestricted arbitrary transaction execution.
- Document trust boundaries and limitations.

## D. Hackathon scope priorities

### Mandatory

- Actual Solana vault.
- Delegated agent authority.
- On-chain spending limits.
- Recipient restrictions.
- Authorized payments.
- Unauthorized payment rejection.
- Emergency revocation.
- Direct backend bypass demonstration.
- Backend API.
- Transaction reconciliation.
- Developer SDK.
- Security incident tracking.
- Dashboard APIs.
- Comprehensive testing.

### Important differentiation

- Contextual AI security analysis.
- Prompt-injection detection.
- Controlled Firecrawl demonstration.
- Security playground scripts.
- Clear threat explanations.

### Optional enhancements

- Automated guardian-based circuit breakers.
- Advanced anomaly detection.
- Signed webhooks.
- Additional supported assets.
- x402 integration.
- Advanced delegated permissions.

Do not sacrifice the mandatory security protocol for optional sponsor integrations.

Only implement x402 if the integration preserves Fuse's policy enforcement model.

Do not claim general x402 compatibility without actual testing.

## E. Git and repository discipline

- Preserve existing repository work.
- Work on an appropriate feature branch where Git is initialized.
- Keep commits logically grouped.
- Commit verified milestones.
- Do not commit private keys, credentials or real `.env` files.
- Do not commit sensitive test artifacts.
- Do not create or submit pull requests.
- Do not merge into main.
- Do not push branches without explicit authorization.
- Do not deploy externally without explicit authorization.

When reporting Git status, provide actual branch names, commit hashes and working-tree status.

## F. Mandatory stage completion report

At the end of every stage, provide a detailed but concise report using the following format.

### 1. Stage status

- Stage number and name.
- Status: COMPLETE, PARTIAL or BLOCKED.
- Scope implemented.
- Scope not implemented.

### 2. Architecture and implementation

- Important architectural decisions.
- Modules completed.
- New files and important modified files.
- Dependencies introduced.
- Database changes.
- API endpoints.
- Solana instructions where applicable.

### 3. Security verification

- Security controls implemented.
- Threats tested.
- Important security invariants.
- Vulnerabilities discovered.
- Fixes applied.
- Remaining limitations.

### 4. Test results

Provide a table containing:

- Test suite.
- Exact command executed.
- Passed tests.
- Failed tests.
- Skipped tests.
- Execution result.

Distinguish:

- Unit tests.
- Mocked tests.
- Real database integration tests.
- Actual Solana execution tests.
- Live external integration tests.

Provide relevant test output and evidence.

### 5. Functional demonstration

Provide:

- Exact commands required to reproduce implemented functionality.
- Example API requests and responses.
- Expected behavior.
- Actual observed behavior.
- Transaction signatures or execution evidence where applicable.

Do not invent examples and describe them as observed results.

### 6. Blockers and outstanding issues

List:

- Missing dependencies.
- Missing credentials.
- Environmental blockers.
- Unverified functionality.
- Deferred features.
- Known technical debt.
- Security limitations.

###

### . Readiness assessment

Explain:

- Whether the current stage meets its acceptance criteria.
- Whether previous functionality remains intact.
- Whether you recommend proceeding to the next stage.
- What must be corrected before proceeding, if anything.

### 9. Approval gate

End every stage report with:

"PART [NUMBER] IMPLEMENTATION FINISHED. Awaiting independent review and explicit approval. I have not started the next stage."

If the stage is blocked or partial, accurately state that instead of claiming completion.

## G. Approval commands

Only proceed when I explicitly provide an instruction such as:

- "Part 1 approved. Proceed to Part 2."
- "Part 2 approved. Proceed to Part 3."
- "Part 3 approved. Proceed to Part 4."
- "Part 4 approved. Proceed to Part 5."

Before proceeding:

- Read the implementation status.
- Review previous feedback.
- Confirm outstanding required fixes are resolved.
- Record the approval.
- Implement only the newly authorized stage.

If I request corrections, remain within the current stage.

---

# STARTING INSTRUCTION

Read and understand this entire master specification.

Inspect the repository and environment.

Persist the specification and establish the implementation tracking documents.

Begin PART 1 ONLY.

Implement Part 1 thoroughly, test it, review it and produce the mandatory stage completion report.

Do not begin Part 2.

Wait for my explicit approval.
