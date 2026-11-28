# Fuse — Devnet Deployment Record

Deployed 2026-11-29 (UTC). **Devnet only**; mainnet is out of scope. The upgrade authority was set
at deploy time and has not been changed since.

| Item | Value |
|---|---|
| Program ID | `2D9rrDUKRz2wUQ6dCmQbvW4hVQ2Ye9c2XvU8QCJSg1n9` ([explorer](https://explorer.solana.com/address/2D9rrDUKRz2wUQ6dCmQbvW4hVQ2Ye9c2XvU8QCJSg1n9?cluster=devnet)) |
| Deploy transaction | [`5JgXfkMC…kwNGTUQ`](https://explorer.solana.com/tx/5JgXfkMCmVVp4djrLeMRDQhiWeQG8ZYEhCeHqBvtH661xogstsY7VRKxxGdqovHxS3ma5YtYbHZCR9RWHkwNGTUQ?cluster=devnet) (finalized, slot 527395064) |
| ProgramData | `HZxtGhbPxWEihsYPZbw2UcDGZ77GCVTH5x7cT12XNvSj`, 309,848 bytes, 1.57490668 SOL rent |
| Upgrade authority | `9LLYtcMguea26mYiwNiLFS2MdNFmDTQA48qChiyuCpgr` (dedicated devnet deployer) |
| Binary verification | `solana program dump` SHA-256 = `1fb6d89a325f6f39d8096812f6edbb6c5842db33d370f7e7211425d26dc267e1`, identical to the tested build |
| RPC | `https://api.devnet.solana.com` |
| Development mint (FUSE-DEV, classic SPL Token, 6 decimals; **not USDC**) | `FETvfKq2MpjdEu2BMQQ6HNdUh5wYSVaE64WxuWfb6YuJ` ([explorer](https://explorer.solana.com/address/FETvfKq2MpjdEu2BMQQ6HNdUh5wYSVaE64WxuWfb6YuJ?cluster=devnet)); mint authority = the deployer |

## Devnet transaction verification (`npm run devnet:verify`)

All 9 checks passed: `docs/evidence/devnet-verification.{txt,json}`. Each signature was re-read
from devnet, and the key ones were confirmed independently with `solana confirm -v`.

| Check | Devnet transaction |
|---|---|
| Owner-signed `create_vault` | [343Fkqps…VrY991W](https://explorer.solana.com/tx/343FkqpstkBtjXUzyZZQjBW2APtH2BMYWvrbpUeht1vBe1rDjzwKvPawd14dvKjXnNr7AXqhT5q9czCrDVrY991W?cluster=devnet) |
| Deposit of 100 FUSE-DEV | [4HKhiWfd…pnLt](https://explorer.solana.com/tx/4HKhiWfdUS2fLWxF2EEGJYJHKG5HxZLVsdGj8Hi8dby2mFYt69avZYnfgBxixg8PW3qhhWD8MG61Lr6TyjsnpaLt?cluster=devnet) |
| Delegation: 10 per payment, 25 daily, 100 lifetime, allowlist | [imH2rvLg…eieP1](https://explorer.solana.com/tx/imH2rvLg7gZmcimqX2H2bgbebXcAZ6hczjLLrwWfDHAqbj8CHFtVCjYh51x11i6Dmh6eNgZF14EzyGUZ48eieP1?cluster=devnet) |
| Agent payment of 5 through API and SDK (live Claude: 12, ALLOW): **Ok** | [2zHptRp5…UghEaNpp](https://explorer.solana.com/tx/2zHptRp58cMtyCjkCeZNitiJeXVFeAyCTdeirGFkkmBSqF8iMAWYPwagd5nnyD8r9d2i664fsZtqu2QgUghEaNpp?cluster=devnet) |
| 11 > 10 per-payment limit | refused by the API before signing (no transaction) |
| Stolen key, direct redirect: **6013 RecipientNotAllowed** | [35MDT6yB…ozwSb](https://explorer.solana.com/tx/35MDT6yBbvYPh5dx2PDLDkWPRT2yMtPM1eoTAhjvnQYkfuDMQMVERrtFG6MHwA5mE5Vqc1yMXNmMDmBESL2ozwSb?cluster=devnet) |
| Stolen key, direct 11 > 10: **6010 ExceedsPerPaymentLimit** | [5iRNwbS6…kScxe4](https://explorer.solana.com/tx/5iRNwbS6P8vdFydRLUST5FLnwk7BP2nNz3E65Cj9yVA6odY2DbeP6cXc4BEFvX1mzH8W5Txyf8tgSBCdGfkScxe4?cluster=devnet) |
| Emergency stop: owner-signed on-chain pause | [4RvSMgGt…y3NKw](https://explorer.solana.com/tx/4RvSMgGtiDDnS5FW2sx4fHAbEjCZCB2Kc4s5Qv2uputLwEid73ZTAQX99xHnw5CWWXbxVS11CFN6qTKEaKRy3NKw?cluster=devnet) |
| Direct payment after pause: **6004 AgentPaused** | [2Q3pis5u…FLfev](https://explorer.solana.com/tx/2Q3pis5ubbTQFTNn5xivVMR6MgEWnaVUYvL5sU9tn1tp5GZ3AFVrpDgYmtfQjufC7WQNp4voES4u67FCHreLWfev?cluster=devnet) |
| Final balances | vault [EouxnntW…](https://explorer.solana.com/address/EouxnntW4fad7ntpQM4uxT6LG4wDE8EJAYDCgJTknEaB?cluster=devnet) 95, merchant 5, attacker 0 |

## Database (Supabase)

- **Migrations:** 8 applied, then 0 on the rerun; 21 tables and 18 Fuse triggers.
- **Lockdown:** row-level security is enabled on all 21 `public` tables, and every grant to the
  `anon` and `authenticated` roles is revoked, so the Supabase REST API cannot reach Fuse data.
  The API connects as the table owner and is unaffected.
- **Production build:** `/health` 200 and `/ready` 200 (database ok, migrations ok).
