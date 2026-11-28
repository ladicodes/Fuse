# Fuse — Devnet Readiness and Deployment Runbook

**Status: devnet-READY, not devnet-DEPLOYED.** Nothing has been deployed to any public cluster.
Deployment requires your explicit authorization. **Mainnet is out of scope**: configuration
validation refuses `SOLANA_CLUSTER=mainnet`, and the preflight refuses mainnet RPC URLs.

The read-only preflight was run on 2026-11-28; output is in `docs/evidence/devnet-preflight.txt`:

- **Local checks passed:** toolchain, binary, program id, keypair presence and funding estimate.
- **Devnet RPC was unreachable from the build environment** ("fetch failed"). Devnet connectivity is
  therefore **unverified**; rerun the preflight from your machine.

## 1. What gets deployed

| Item | Value |
|---|---|
| Program | `programs/fuse`, Anchor 1.2.0 |
| Build | `npm run program:build` (`anchor build --arch v0`) |
| Binary | `target/deploy/fuse.so`, 309,848 bytes, SHA-256 `1fb6d89a325f6f39d8096812f6edbb6c5842db33d370f7e7211425d26dc267e1` |
| Program id | `2D9rrDUKRz2wUQ6dCmQbvW4hVQ2Ye9c2XvU8QCJSg1n9`; its keypair is `target/deploy/fuse-keypair.json`, which is gitignored and was never read by tooling |
| Toolchain | Agave 3.1.10; anchor-cli 1.2.0; Rust 1.89.0 from `rust-toolchain.toml` |

### Why SBPF v0 (D-019)

Anchor 1.2 builds SBPF v3 by default. The test runtimes in this repository reject v3:

- LiteSVM 1.6.2 does not accept it;
- the `solana-test-validator` 3.1.10 feature set does not accept it either.

Every verified result therefore comes from a v0 build, and v0 binaries are accepted by devnet. Keep
`--arch v0` until the program has been re-verified end to end on a v3-capable runtime. Do not deploy
a binary you have not tested.

## 2. Funding requirements (computed; confirm with `solana rent`)

These figures come from the preflight, using rent-exempt = (bytes + 128) × 6960 lamports:

| Account | SOL | Notes |
|---|---|---|
| Program-data account (45 + 309,848 bytes) | ≈ 2.158 | Locked for as long as the program exists |
| Deploy buffer | ≈ 2.158 | Temporary; refunded when the deploy completes |
| Program account | ≈ 0.0011 | |
| About 310 write transactions | ≈ 0.002 | |

- **Total:** hold at least about 4.9 SOL on the deployer key. Deploying with `--max-len` set to twice
  the size (headroom for upgrades) needs about 2.16 SOL more.
- **Devnet faucet:** limits change, so you may need several airdrops (`solana airdrop 2`) or the web
  faucet.
- **Per-payment costs:** the agent signer pays the fee, about 0.000005 SOL, plus receipt rent of
  0.00202184 SOL, which is permanent (PROTOCOL §5). Each owner, agent and demo wallet needs devnet SOL.

## 3. Exact steps (run them yourself; Fuse tooling never signs a deployment)

```bash
# 0. Use a DEDICATED deployer key. Do not use or overwrite ~/.config/solana/id.json.
solana-keygen new --outfile ~/fuse-devnet-deployer.json      # store the seed phrase offline
solana config set --url https://api.devnet.solana.com --keypair ~/fuse-devnet-deployer.json
solana airdrop 2   # repeat as the faucet allows, until the balance is at least 5 SOL

# 1. Build and verify the binary hash matches the tested build.
npm run program:build
shasum -a 256 target/deploy/fuse.so      # expect 1fb6d89a…c267e1 (or re-run the full test suite first)
DEPLOYER_PUBKEY=$(solana-keygen pubkey ~/fuse-devnet-deployer.json) npm run devnet:preflight

# 2. Deploy to the program id defined by target/deploy/fuse-keypair.json.
solana program deploy target/deploy/fuse.so \
  --program-id target/deploy/fuse-keypair.json \
  --upgrade-authority ~/fuse-devnet-deployer.json \
  --url https://api.devnet.solana.com
solana program show 2D9rrDUKRz2wUQ6dCmQbvW4hVQ2Ye9c2XvU8QCJSg1n9 --url https://api.devnet.solana.com
```

If `target/deploy/fuse-keypair.json` is lost, the address cannot be reused. To move to a new
program id:

1. generate a new program keypair;
2. update `declare_id!` in `programs/fuse/src/lib.rs` and `Anchor.toml`;
3. rebuild;
4. regenerate the client (`npm run program:client`);
5. rerun every test suite;
6. set `FUSE_PROGRAM_ID`.

## 4. Backend configuration for devnet

Set these in the deployment environment or secret store, never in git:

```bash
NODE_ENV=production            # enables production hardening checks
SOLANA_CLUSTER=devnet
SOLANA_RPC_URL=https://<dedicated devnet RPC>   # the public endpoint is rate-limited
FUSE_PROGRAM_ID=2D9rrDUKRz2wUQ6dCmQbvW4hVQ2Ye9c2XvU8QCJSg1n9
SOLANA_COMMITMENT=confirmed    # or finalized for stricter "effective" semantics
DATABASE_URL=postgres://…      # then: npm run db:migrate
AUTH_DOMAIN=<frontend host> AUTH_URI=https://<frontend origin>
CORS_ALLOWED_ORIGINS=https://<frontend origin>
SESSION_TOKEN_PEPPER=<32+ random chars>  API_KEY_PEPPER=<32+ random chars, different>
TRUST_PROXY=true               # if behind a reverse proxy
# Optional (Part 4):
AI_PROVIDER=anthropic ANTHROPIC_API_KEY=<secret>   SECURITY_DEFAULT_MODE=advisory
FIRECRAWL_API_KEY=<secret>     RESEARCH_FIXTURES_ENABLED=false
```

Generate peppers with
`node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`.

Then:

1. Run `npm run build && npm start` as one instance; the rate limiter is in-memory per process
   (§6).
2. Run `npm run verify:live` if you configured the AI or Firecrawl keys.
3. Create a devnet token. Fuse supports any **classic SPL Token** mint:
   `spl-token create-token --decimals 6`. Token-2022 is not supported (D-016). Do not label a test
   mint as USDC.

### Devnet-deployed evidence (after an authorized deployment)

Rerun the demonstrations against devnet, adapting the scripts to a provided RPC URL and funded
wallets. Record explorer links (`https://explorer.solana.com/tx/<sig>?cluster=devnet`) only for
signatures that actually exist on devnet. Local-validator signatures in `docs/evidence/` are **not**
devnet evidence.

## 5. Upgrade-authority governance (no changes made)

- The upgrade authority can replace the program and is the root of trust (PROTOCOL §9).
- For the hackathon devnet deployment, the dedicated deployer key above holds it.
- Before any real-value use:
  1. transfer it to a multisig such as Squads, with a timelock
     (`solana program set-upgrade-authority … --new-upgrade-authority <multisig>`);
  2. or make the program immutable after an external audit (`--final`).
- **Neither has been done.** Both are irreversible or ownership-changing and need your explicit
  authorization.

## 6. Operations

| Topic | State |
|---|---|
| **Rate limiting** | In-memory and per process (D-012). Run a single API instance, or put a shared limiter in front (proxy or WAF) before scaling out. Cost-bearing endpoints (`/security/analyze`, `/transactions/validate`, `/agent/research`) have a stricter per-route limit. |
| **Reconciliation worker** | Runs in-process (`RECONCILIATION_WORKER_ENABLED`). Several instances are safe (SKIP LOCKED). |
| **Pepper rotation** | Set `*_PEPPER_PREVIOUS` to the old value and `*_PEPPER` to a new one. Old sessions and keys keep verifying until they expire or are rotated. Remove the previous value afterwards. |
| **Housekeeping** | The worker purges sessions and challenges that expired or were revoked more than 7 days ago, in batches of 1,000, every 5 minutes. It keeps challenges that prove a linked wallet. |
| **Transaction-monitoring coverage** | Fuse-prepared transactions are fully reconciled. Direct transactions are visible only if they landed (bounded indexer, SECURITY_ENGINE §9). Preflight-rejected attempts are not observable by anyone. |
| **Receipt rent** | 0.00202184 SOL per payment, permanently locked. There is no close instruction, because closing would weaken replay protection (D-014). |
| **Agent fees** | The agent signer pays fees and receipt rent (D-023). Monitor agent SOL balances; there is no relayer. |
| **Backups** | PostgreSQL is an index and cache. Balances and permissions are always re-read from the chain, but incidents, audit and idempotency records live only in the database: back them up. |
