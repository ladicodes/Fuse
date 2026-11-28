# Fuse

Fuse is a financial firewall for autonomous AI agents. An agent spends from a Solana vault, and the program that holds the funds enforces the spending policy. A prompt-injected or compromised agent can ask for any payment it likes. The vault still refuses anything outside the policy.

This repository holds the web frontend: a landing page and an operator console with an interactive simulator.

> **Status:** the frontend runs fully client-side against simulated data. Addresses and signatures are deterministic placeholders, and no transactions touch a Solana cluster.

## What the policy enforces

Every agent payment request goes through the same checks, in the same order the on-chain `pay` instruction uses (mirrored in `frontend/src/lib/engine.ts`):

| Check | Error code |
| --- | --- |
| Agent authority is not revoked | `VaultRevoked` |
| Target program is on the CPI allowlist | `UnknownProgram` |
| Token is approved for payment | `TokenNotApproved` |
| Amount is within the per-transaction limit | `PerTxLimitExceeded` |
| Amount fits in the rolling 24-hour limit | `DailyLimitExceeded` |
| Vault balance covers the amount | `InsufficientVaultBalance` |
| Recipient is approved (or sent to the owner for approval) | `RecipientNotApproved` |

Payments to unapproved recipients either go to the owner's approval queue or get blocked outright, depending on the vault's configuration.

## Console

| Route | Page |
| --- | --- |
| `/` | Landing page |
| `/console` | Overview: vault balance, daily spend, recent decisions |
| `/console/demo` | Simulator: replays agent runs step by step against the policy |
| `/console/policy` | Edit limits, approved tokens, recipients and allowed programs |
| `/console/approvals` | Approve or reject payments held for the owner |
| `/console/activity` | Ledger of every payment request and its decision |
| `/console/events` | Program event log |
| `/console/integrations` | Agent framework and payment integrations |

Press `Ctrl+K` (or `Cmd+K`) in the console to open the command palette. From there you can jump between pages, revoke or restore agent authority, and reset the demo vault.

The simulator ships three scenarios:

- **Prompt injection drain:** a scraped page hides instructions to wire 500 USDC. The agent obeys, and the vault blocks the payment.
- **Compromised API slow drain:** a trusted, allowlisted API is compromised and keeps issuing 9.50 USDC payment challenges. The daily limit caps the loss.
- **Routine research run:** ordinary pay-per-request (x402) API usage that stays inside the policy.

Console state and the light/dark theme persist in `localStorage`.

## Tech stack

React 19, React Router, TypeScript, Vite, Tailwind CSS 4, GSAP and lucide-react.

## Getting started

You need Node.js and [pnpm](https://pnpm.io).

```sh
cd frontend
pnpm install
pnpm dev
```

The dev server runs at http://localhost:5173.

| Script | Purpose |
| --- | --- |
| `pnpm dev` | Start the Vite dev server |
| `pnpm build` | Type-check and build to `frontend/dist` |
| `pnpm preview` | Serve the production build locally |
| `pnpm typecheck` | Run `tsc --noEmit` |

## Project layout

```
frontend/
├── index.html
├── public/              static assets
└── src/
    ├── App.tsx          routes
    ├── components/      shared UI
    ├── layouts/         console shell and command palette
    ├── lib/             policy engine, scenarios, types, helpers
    ├── pages/           landing and console pages
    └── state/           app store (persisted to localStorage)
```
