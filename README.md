# Fuse

**A programmable financial firewall for autonomous AI agents on Solana.**

Organizations deposit funds into program-controlled vaults and delegate narrowly bounded spending
authority to AI agents. Every payment an agent asks for passes a security engine (policy, behaviour,
the content the agent read, and optionally an AI model), and the Solana program, not the backend and
not the AI, decides whether money can move.

> **AI can propose financial actions, but it cannot override financial authority.**

## Repository structure

```
Fuse/
├── backend/              Solana program, API, SDK, database, tests and docs  → backend/README.md
│   ├── programs/fuse/    Anchor 1.2 program: vaults, delegated policies, replay-proof payments
│   ├── apps/api/         Fastify API: auth, tenancy, transactions, security engine, dashboards
│   ├── packages/         shared vocabularies, generated program client, @fuse/sdk
│   ├── database/         PostgreSQL migrations
│   ├── scripts/          demonstrations, live-integration check, devnet preflight
│   ├── tests/            LiteSVM, validator RPC and end-to-end tests
│   └── docs/             architecture, protocol, security review, deployment, API contract
├── frontend/             React 19 + Vite web app: landing page and operator console → frontend/README.md
├── .github/workflows/    CI for the backend
└── prompt.md             master specification
```

## Quickstart

**Backend** (Node ≥ 24, PostgreSQL 16; Rust, Agave 3.1.10 and anchor-cli 1.2.0 for program work):

```bash
cd backend
npm ci
cp .env.example .env          # set both *_PEPPER values; optional AI/Firecrawl keys
npm run demo:hackathon        # Scenarios A–G on a throwaway local validator and database
npm run dev                   # API on http://127.0.0.1:3000, Swagger UI at /docs
```

**Frontend** (Node, pnpm):

```bash
cd frontend
pnpm install
pnpm dev                      # http://localhost:5173
```

**Live console** (`/console/live`): a real wallet (Phantom, Solflare or Backpack) signs in, creates
vaults, deposits, delegates agents and runs emergency stops through the Fuse API. Vite proxies
`/api` to `http://127.0.0.1:3000`.

- **Devnet:** in `backend/.env` set `SOLANA_CLUSTER=devnet` and
  `SOLANA_RPC_URL=https://api.devnet.solana.com`, run `npm run dev`, then `pnpm dev` in `frontend/`.
  Your wallet needs devnet SOL and a balance of the vault's mint to deposit.
- **Localnet:** run `solana-test-validator --reset --bpf-program 2D9rrDUKRz2wUQ6dCmQbvW4hVQ2Ye9c2XvU8QCJSg1n9 backend/target/deploy/fuse.so`,
  keep the backend defaults, and start the frontend with `VITE_FUSE_CLUSTER=localnet pnpm dev`.
- "Add a demo agent" generates the agent key and API key **in the browser tab** (memory only) so
  the agent side can be shown live. In production both stay with the agent.

Tests for the wiring: `npm run test:frontend-client` in `backend/` runs the dashboard's API client
against a throwaway validator and database; `node frontend/scripts/live-e2e.mjs <dir>` drives the
live console in headless Chromium against a running localnet stack.

## Status

| Part | State |
|---|---|
| Backend | All five stages implemented and verified on a local Solana validator. Program deployed to **devnet** (`backend/docs/evidence/DEVNET_DEPLOYMENT.md`). **Not externally audited.** |
| Frontend | Simulator and demo pages run client-side on simulated data. The live console (`/console/live`) is wired to the API: wallet sign-in, vaults, delegation, agent payments, incidents, activity and emergency stop. |

## Security model in brief

The on-chain policy (per-payment, daily and lifetime limits, recipient allowlist, validity window,
pause, revoke, replay protection) binds every submitter, including someone holding a stolen agent
key. The backend security engine adds refusals for suspicious context, but a key holder can bypass
it while staying within the policy. Details: `backend/docs/SECURITY_REVIEW.md` and
`backend/docs/THREAT_MODEL.md`.
