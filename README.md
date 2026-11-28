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

## Status

| Part | State |
|---|---|
| Backend | All five stages implemented and verified on a **local** Solana validator. Live Claude and Firecrawl verified. Devnet-ready, **not deployed**. **Not externally audited.** |
| Frontend | Runs client-side against simulated data; not yet wired to the API. Integration contract: `backend/docs/FRONTEND_INTEGRATION.md`. |

## Security model in brief

The on-chain policy (per-payment, daily and lifetime limits, recipient allowlist, validity window,
pause, revoke, replay protection) binds every submitter, including someone holding a stolen agent
key. The backend security engine adds refusals for suspicious context, but a key holder can bypass
it while staying within the policy. Details: `backend/docs/SECURITY_REVIEW.md` and
`backend/docs/THREAT_MODEL.md`.
