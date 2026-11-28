# Fuse — Backend

**A programmable financial firewall for autonomous AI agents on Solana.** This folder holds the
Solana program, API, SDK, database, tests and docs; the web app is in [`../frontend/`](../frontend/README.md).
Run every command below from `backend/`.

Organizations deposit funds into program-controlled vaults and delegate narrowly bounded spending
authority to AI agents. Before any transaction is signed, a security engine inspects every payment
an agent asks for: policy, behaviour, the content the agent read, and optionally an AI model. The
Solana program, not the backend and not the AI, decides whether money can move.

> **AI can propose financial actions, but it cannot override financial authority.**

> **Status.** All five backend stages are implemented:
> - Parts 1–3: approved.
> - Parts 4–5: complete and awaiting final independent review.
>
> Verification:
> - verified on a **local** Solana validator;
> - devnet-ready, but **not deployed**;
> - **not externally audited**;
> - live AI (Claude) and Firecrawl were **verified live** on 2026-11-28
>   (`docs/evidence/LIVE_VERIFICATION_REPORT.md`). Automated tests still use a labelled mocked AI and
>   controlled fixture content.
>
> The web frontend lives in [`../frontend/`](../frontend/README.md). It currently runs client-side
> against simulated data and is not yet wired to this API; the integration contract is
> `docs/FRONTEND_INTEGRATION.md`.

## Why

An agent with a hot wallet can be talked into anything: a poisoned web page, a fake invoice, a
"new payment address". Fuse constrains what a compromised agent can do, in three layers:

| Layer | What it stops | Bypassable by a stolen agent key? |
|---|---|---|
| **On-chain policy** (Anchor program) | Per-payment, daily and lifetime limits; recipient allowlist; validity window; pause and revoke; replay | **No.** Enforced for every submitter |
| **Fuse security engine** (backend) | Prompt-injection patterns, redirected or inflated payments, task/recipient mismatch, abnormal behaviour, AI-flagged context | Yes, by submitting directly (still bounded by layer 1) |
| **Owner controls** | Emergency stop: API suspension takes effect now; on-chain pause or revoke takes effect once the owner signs | — |

The demo contrasts two agents. The unrestricted hot-wallet agent loses all 100 tokens to the
attacker. The Fuse-governed agent loses nothing: attacks are refused on-chain or by the backend, and
the only way around the backend stays within the owner's limits (`docs/HACKATHON_DEMO.md`).

## Repository

| Path | Contents |
|---|---|
| `programs/fuse` | Anchor 1.2 program: vaults, delegated policies, payments with replay-proof receipts |
| `packages/program-client` | Codama-generated `@solana/kit` client, plus PDA and error helpers |
| `packages/sdk` | `@fuse/sdk`: `FuseClient` with an external signer and pre-sign intent verification |
| `packages/shared` | Amount codec, error codes, policy and security vocabularies |
| `apps/api` | Fastify API: auth, tenancy, transactions, reconciliation, security engine, incidents, dashboards |
| `database/migrations` | PostgreSQL migrations 0000–0007 |
| `scripts/` | Demonstrations, live-integration check, OpenAPI check, devnet preflight |
| `tests/` | LiteSVM program tests, validator RPC tests, end-to-end tests |

## Prerequisites (macOS)

- Node.js ≥ 24 and npm ≥ 11;
- PostgreSQL 16 (`brew install postgresql@16 && brew services start postgresql@16`);
- for program and chain work: Rust (via `rust-toolchain.toml`), Agave/Solana CLI **3.1.10**, and
  anchor-cli **1.2.0**.

## Quickstart (local)

```bash
cd backend
npm ci
cp .env.example .env                 # replace both *_PEPPER values:
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
createdb fuse_dev && npm run db:migrate
npm run program:build                # anchor build --arch v0 → target/deploy/fuse.so
solana-test-validator --reset --bpf-program 2D9rrDUKRz2wUQ6dCmQbvW4hVQ2Ye9c2XvU8QCJSg1n9 target/deploy/fuse.so &
npm run dev                          # API on http://127.0.0.1:3000, Swagger UI at /docs
```

To see everything working end to end with no manual setup:

```bash
npm run demo:hackathon      # Scenarios A–G on a throwaway validator and database → docs/evidence/hackathon-demo.txt
```

Optional AI and research configuration lives in `.env` only. Never commit it, and never paste keys
into chats or tickets.

```bash
AI_PROVIDER=anthropic
ANTHROPIC_API_KEY=…          # Claude (default model claude-opus-5-5)
FIRECRAWL_API_KEY=…          # live research
npm run verify:live          # checks both, without printing the keys
```

## Developer quickstart (agent side)

Executable example: `packages/sdk/examples/quickstart.ts`. It is exercised against the real stack in
`tests/e2e/examples.e2e.test.ts`.

```ts
import { FuseApiError, FuseClient, signerFromCryptoKeyPair } from "@fuse/sdk";

const fuse = new FuseClient({
  apiKey: process.env.FUSE_API_KEY!,             // agent API key: identifies the agent, grants NO on-chain authority
  baseUrl: process.env.FUSE_API_URL!,
  signer: await signerFromCryptoKeyPair(agentKeyPair), // or any { publicKey, signMessage } (wallet/KMS/HSM)
});

try {
  const payment = await fuse.pay({
    vaultId,                                     // the vault the agent is delegated on
    recipient: merchantWallet,                   // a recipient WALLET (its token account is derived)
    mint,
    amount: "5000000",                           // integer base units as a string (5 tokens, 6 decimals)
    purpose: "Acme dataset pull (order 1001)",
    idempotencyKey: `task-${taskId}`,            // re-using it never pays twice
    context: { task: "Buy one Acme dataset", expectedRecipient: merchantWallet, researchIds: [doc.id] }, // optional
  });
  switch (payment.status) {
    case "confirmed": /* paid: payment.confirmedSignature */ break;
    case "blocked":   /* payment.reason.guaranteed ? on-chain rule : Fuse security engine (payment.security) */ break;
    case "failed": case "expired": /* not settled: retry with the SAME idempotency key */ break;
    default:          /* pending | unknown: not final — poll fuse.waitForConfirmation(payment.id), never re-pay */
  }
} catch (error) {
  if (error instanceof FuseApiError) console.error(error.status, error.code); // e.g. 403 AGENT_DISABLED, 503 CHAIN_UNAVAILABLE
  else throw error; // FuseIntentMismatchError: the backend offered a different transaction; nothing was signed
}
```

Fuse never holds the agent's private key. The SDK checks the prepared message (program, accounts,
amount, recipient, payment id) **before** asking the signer.

## Commands

| Command | Purpose |
|---|---|
| `npm run lint` · `npm run typecheck` · `npm run build` | Static checks and build |
| `npm run program:build` · `npm run program:client` | Build the program (SBPF v0) and regenerate the client |
| `npm run test:all` | Rust, unit, PostgreSQL, LiteSVM, validator RPC and end-to-end tests |
| `npm run test:unit` · `test:db` · `test:program` · `test:chain` · `test:e2e` | Individual layers |
| `npm run demo:hackathon` | Scenarios A–G plus the unrestricted-agent contrast |
| `npm run demo:agentic-threat` | Part 4 controlled prompt-injection demonstration |
| `npm run demo:compromised-signer` · `npm run demo:e2e` | Part 2 and Part 3 demonstrations |
| `npm run verify:live` | Live Claude and Firecrawl check (needs credentials) |
| `npm run openapi:export -w @fuse/api` · `npm run openapi:check` | Regenerate and validate `docs/openapi.json` |
| `npm run db:migrate` · `npm run db:generate` | Migrations |
| `npm run devnet:preflight` | Read-only devnet readiness checks (never deploys) |

## Documentation

| Document | Contents |
|---|---|
| [HACKATHON_DEMO.md](docs/HACKATHON_DEMO.md) | Product, problem, architecture, 2-minute and technical demos, evidence |
| [ARCHITECTURE.md](docs/ARCHITECTURE.md) · [PROTOCOL.md](docs/PROTOCOL.md) · [TRANSACTIONS.md](docs/TRANSACTIONS.md) | System, on-chain protocol, payment lifecycle |
| [SECURITY_ENGINE.md](docs/SECURITY_ENGINE.md) | Security engine, AI, modes, incidents, dashboards, indexer |
| [THREAT_MODEL.md](docs/THREAT_MODEL.md) · [SECURITY_REVIEW.md](docs/SECURITY_REVIEW.md) | Threat model; internal adversarial review (**not an external audit**) |
| [API_CONTRACT.md](docs/API_CONTRACT.md) · [openapi.json](docs/openapi.json) · [FRONTEND_INTEGRATION.md](docs/FRONTEND_INTEGRATION.md) | API reference and frontend handoff |
| [DEPLOYMENT.md](docs/DEPLOYMENT.md) | Devnet runbook, funding, upgrade-authority governance, operations |
| [TEST_STRATEGY.md](docs/TEST_STRATEGY.md) · [TEST_RESULTS.md](docs/TEST_RESULTS.md) · [evidence/](docs/evidence/) | Testing approach, results and stage reports |
| [DECISIONS.md](docs/DECISIONS.md) · [IMPLEMENTATION_STATUS.md](docs/IMPLEMENTATION_STATUS.md) · [MASTER_SPECIFICATION.md](docs/MASTER_SPECIFICATION.md) | Decisions, status and specification |

## Security model in one paragraph

**Attacker.** Fuse assumes the attacker may control the agent's prompts, everything the agent reads,
its API key and even its delegated signing key.

**Trusted.** The vault owner's wallet, Solana consensus and the program upgrade authority are trusted.

**Guarantees.** The program enforces the owner's policy on every payment, including payments that
bypass the Fuse API. The backend security engine adds refusals for suspicious context, but a holder of
the signer key can bypass it while staying within the policy. Fuse bounds what a compromised agent can
spend; it cannot prevent spending the owner's policy allows.

**Review status.** An internal adversarial review exists (`docs/SECURITY_REVIEW.md`). Fuse has **not**
been externally audited and is not intended for mainnet or real funds in its current state.
