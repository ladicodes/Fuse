# Fuse — Devnet Readiness and Deployment Runbook

**Status: DEPLOYED to devnet** on 2026-11-29: program `2D9rrDUKRz2wUQ6dCmQbvW4hVQ2Ye9c2XvU8QCJSg1n9`,
verified with real devnet transactions (`docs/evidence/DEVNET_DEPLOYMENT.md`). **Mainnet is out of scope**: configuration
validation refuses `SOLANA_CLUSTER=mainnet`, and the preflight refuses mainnet RPC URLs.

The read-only preflight was rerun on 2026-11-28; output is in `docs/evidence/devnet-preflight.txt`:

- **Local checks passed:** toolchain, binary, program id, keypair presence (not read).
- **Devnet RPC reachable:** `https://api.devnet.solana.com` (solana-core 4.5.0-beta.0). The program
  id is **not deployed** there.
- **Funding computed from devnet's own rent** (`getMinimumBalanceForRentExemption`), §2.
- **Live providers verified** (Claude and Firecrawl): `docs/evidence/LIVE_VERIFICATION_REPORT.md`.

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

## 2. Funding requirements (devnet rent, queried 2026-11-28)

Values come from devnet's `getMinimumBalanceForRentExemption` ((bytes + 128) × 5,080 lamports;
the preflight's earlier hard-coded 6,960 overstated funding by about 37%). The preflight recomputes
them live every run; `PREFLIGHT_OFFLINE=1` falls back to the old formula as an upper bound.

| Account | Bytes | SOL | Notes |
|---|---|---|---|
| Program-data account | 45 + 309,848 | 1.57490668 | Locked while the program exists (`--max-len` defaults to the program length) |
| Deploy buffer | 37 + 309,848 | 1.57486604 | Temporary: `DeployWithMaxDataLen` drains it back to the payer, which then funds program-data |
| Program account | 36 | 0.00083312 | |
| Fees, about 320 signatures × 5,000 lamports | | ≈ 0.0016 | No priority fee by default |

- **Minimum deployer balance:** **1.5773 SOL** (buffer + program account + fees). Net cost after the
  deploy is also ≈ 1.5773 SOL, because the buffer funds program-data.
- **Recommended:** hold **3.3 SOL**. An interrupted deploy leaves its buffer funded until you resume
  it or reclaim it with `solana program close --buffers`; the extra covers a second attempt.
- **Upgrades:** each upgrade needs a temporary buffer of the new binary's size (≈ 1.58 SOL for the
  same size, refunded). A binary larger than the program-data account first needs
  `solana program extend <PROGRAM_ID> <extra bytes>`, which locks more rent.
- **Devnet faucet:** limits change, so you may need several airdrops or the web faucet
  (`https://faucet.solana.com`).
- **Per-payment costs:** the agent signer pays the fee, about 0.000005 SOL, plus receipt rent of
  0.00202184 SOL (270-byte receipt; confirmed against devnet), which is permanent (PROTOCOL §5).
  Each owner, agent and demo wallet needs devnet SOL.

## 3. Exact steps (run them yourself; Fuse tooling never signs a deployment)

Every command passes `--url` and `--keypair` explicitly, so your global Solana CLI configuration
and `~/.config/solana/id.json` are never changed or used.

```bash
DEVNET=https://api.devnet.solana.com
DEPLOYER=~/fuse-devnet-deployer.json

# 0. Back up the program-id keypair FIRST (it alone defines 2D9rrDUK…; it is gitignored and lives
#    under target/, which `cargo clean` deletes). Copy it to encrypted offline storage, then:
solana-keygen pubkey target/deploy/fuse-keypair.json   # must print 2D9rrDUKRz2wUQ6dCmQbvW4hVQ2Ye9c2XvU8QCJSg1n9

# 1. A DEDICATED deployer key (it becomes the upgrade authority). Store its seed phrase offline.
solana-keygen new --outfile $DEPLOYER
solana airdrop 2 $(solana-keygen pubkey $DEPLOYER) --url $DEVNET   # repeat (or use the web faucet) to ≥ 3.3 SOL
solana balance $(solana-keygen pubkey $DEPLOYER) --url $DEVNET

# 2. Build and verify the binary hash matches the tested build.
npm run program:build
shasum -a 256 target/deploy/fuse.so      # expect 1fb6d89a325f6f39d8096812f6edbb6c5842db33d370f7e7211425d26dc267e1
DEPLOYER_PUBKEY=$(solana-keygen pubkey $DEPLOYER) npm run devnet:preflight   # checks balance ≥ minimum

# 3. Deploy to the program id defined by target/deploy/fuse-keypair.json.
solana program deploy target/deploy/fuse.so \
  --program-id target/deploy/fuse-keypair.json \
  --keypair $DEPLOYER \
  --upgrade-authority $DEPLOYER \
  --url $DEVNET
#    If it is interrupted, rerun the same command (it resumes), or reclaim the buffer:
#    solana program close --buffers --keypair $DEPLOYER --url $DEVNET

# 4. Verify on-chain: authority, data length, and the deployed bytes equal the tested binary.
solana program show 2D9rrDUKRz2wUQ6dCmQbvW4hVQ2Ye9c2XvU8QCJSg1n9 --url $DEVNET
solana program dump 2D9rrDUKRz2wUQ6dCmQbvW4hVQ2Ye9c2XvU8QCJSg1n9 /tmp/fuse-devnet.so --url $DEVNET
shasum -a 256 /tmp/fuse-devnet.so        # expect the same 1fb6d89a…c267e1
npm run devnet:preflight                 # now reports the program as deployed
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
AI_TIMEOUT_MS=15000            # live latency observed 4–8 s; the 10 s default leaves little margin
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
