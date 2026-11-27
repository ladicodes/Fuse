/**
 * Builds a complete, REAL Fuse world through the public HTTP API: real wallet signatures, a real
 * solana-test-validator, real PostgreSQL. Shared by the e2e tests and the combined demonstration.
 */
import { getCreateAssociatedTokenIdempotentInstructionAsync, findAssociatedTokenPda, TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import { type Address, getBase58Decoder, getBase64Encoder, getUtf8Encoder, type KeyPairSigner, signBytes } from "@solana/kit";
import { FuseClient, signerFromCryptoKeyPair } from "@fuse/sdk";
import { RpcEnv } from "../chain/rpc-env.js";

export const TOKEN = 1_000_000n; // FUSE-DEV has 6 decimals

export interface ApiResponse<T = any> {
  status: number;
  body: T;
}

export class Api {
  public constructor(public readonly baseUrl: string) {}

  public async call<T = any>(method: string, path: string, options: { token?: string; body?: unknown } = {}): Promise<ApiResponse<T>> {
    const response = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        ...(options.token === undefined ? {} : { authorization: `Bearer ${options.token}` }),
        ...(options.body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    });
    const text = await response.text();
    return { status: response.status, body: (text.length > 0 ? JSON.parse(text) : undefined) as T };
  }

  public async must<T = any>(method: string, path: string, options: { token?: string; body?: unknown } = {}, expected = [200, 201]): Promise<T> {
    const result = await this.call<{ data: T }>(method, path, options);
    if (!expected.includes(result.status)) {
      throw new Error(`${method} ${path} -> ${String(result.status)} ${JSON.stringify(result.body)}`);
    }
    return result.body.data;
  }
}

export async function signInWallet(api: Api, wallet: KeyPairSigner): Promise<string> {
  const challenge = await api.must<{ challengeId: string; message: string }>("POST", "/api/v1/auth/wallet/challenge", { body: { address: wallet.address } });
  const signature = getBase58Decoder().decode(await signBytes(wallet.keyPair.privateKey, getUtf8Encoder().encode(challenge.message)));
  const verified = await api.must<{ session: { token: string } }>("POST", "/api/v1/auth/wallet/verify", { body: { challengeId: challenge.challengeId, signature } });
  return verified.session.token;
}

/** The owner's wallet signs the exact prepared message; Fuse submits and tracks it. */
export async function ownerSigns(api: Api, token: string, adminTx: { id: string; messageBase64: string }, owner: KeyPairSigner, timeoutMs = 45_000) {
  const bytes = new Uint8Array(getBase64Encoder().encode(adminTx.messageBase64));
  const signature = getBase58Decoder().decode(await signBytes(owner.keyPair.privateKey, bytes));
  let tx = await api.must<{ id: string; state: string; signature: string; effective: boolean }>("POST", `/api/v1/admin-transactions/${adminTx.id}/submit`, { token, body: { signature } });
  const deadline = Date.now() + timeoutMs;
  while (!["confirmed", "failed", "expired"].includes(tx.state) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 400));
    tx = await api.must("GET", `/api/v1/admin-transactions/${adminTx.id}`, { token });
  }
  return tx;
}

export interface World {
  api: Api;
  rpc: RpcEnv;
  owner: KeyPairSigner;
  ownerToken: string;
  organizationId: string;
  agentSigner: KeyPairSigner;
  agentId: string;
  apiKey: string;
  mint: Address;
  merchant: KeyPairSigner;
  merchantAta: Address;
  stranger: KeyPairSigner;
  strangerAta: Address;
  ownerAta: Address;
  vaultId: string;
  vaultAddress: Address;
  vaultToken: Address;
  policyId: string;
  policyAddress: Address;
  sdk: FuseClient;
  log: (line: string) => void;
}

export async function createAta(rpc: RpcEnv, owner: Address, mint: Address): Promise<Address> {
  const ix = await getCreateAssociatedTokenIdempotentInstructionAsync({ payer: rpc.payer, owner, mint });
  await rpc.mustSend([ix]);
  const [ata] = await findAssociatedTokenPda({ owner, mint, tokenProgram: TOKEN_PROGRAM_ADDRESS });
  return ata;
}

/**
 * Steps 1–7 of the combined demonstration: owner authenticates, creates an organization,
 * registers an agent that proves possession of its key, creates a vault, deposits 100 FUSE-DEV,
 * and delegates the agent (10 per payment / 25 daily / 100 lifetime, allowlist = merchant).
 */
export async function buildWorld(input: {
  baseUrl: string;
  rpcUrl: string;
  wsUrl: string;
  log?: (line: string) => void;
  limits?: { maxPerPayment: bigint; dailyLimit: bigint; lifetimeLimit: bigint };
}): Promise<World> {
  const log = input.log ?? (() => undefined);
  const api = new Api(input.baseUrl);
  const rpc = await RpcEnv.create(input.rpcUrl, input.wsUrl);
  const owner = await rpc.wallet(10n);
  const agentSigner = await rpc.wallet(2n); // agent pays its own fees + receipt rent (D-023)
  const merchant = await rpc.wallet(1n);
  const stranger = await rpc.wallet(1n);

  const ownerToken = await signInWallet(api, owner);
  log(`1. owner ${owner.address} authenticated with a wallet signature`);
  const org = await api.must<{ id: string }>("POST", "/api/v1/organizations", { token: ownerToken, body: { name: "Demo Robotics" } });
  log(`2. organization ${org.id} created`);
  const agent = await api.must<{ id: string }>("POST", "/api/v1/agents", { token: ownerToken, body: { organizationId: org.id, name: "research-agent", description: "Autonomous research agent" } });
  const pop = await api.must<{ challengeId: string; message: string }>("POST", `/api/v1/agents/${agent.id}/signer-key/challenge`, { token: ownerToken, body: { publicKey: agentSigner.address } });
  const popSignature = getBase58Decoder().decode(await signBytes(agentSigner.keyPair.privateKey, getUtf8Encoder().encode(pop.message)));
  await api.must("POST", `/api/v1/agents/${agent.id}/signer-key/verify`, { token: ownerToken, body: { challengeId: pop.challengeId, signature: popSignature } });
  const key = await api.must<{ secret: string }>("POST", `/api/v1/agents/${agent.id}/api-keys`, { token: ownerToken, body: { name: "demo" } });
  log(`3. agent ${agent.id} registered; signer ${agentSigner.address} proved possession; API key issued`);

  const mint = await rpc.createMint(owner.address);
  const ownerAta = await createAta(rpc, owner.address, mint);
  const merchantAta = await createAta(rpc, merchant.address, mint);
  const strangerAta = await createAta(rpc, stranger.address, mint);
  await rpc.mintTo(mint, owner, ownerAta, 100n * TOKEN);
  log(`   development mint FUSE-DEV ${mint} (6 decimals) — NOT USDC; 100 FUSE-DEV minted to the owner`);

  const created = await api.must<{ vault: { id: string; address: Address; tokenAccount: Address }; adminTransaction: { id: string; messageBase64: string } }>("POST", "/api/v1/vaults", {
    token: ownerToken,
    body: { organizationId: org.id, label: "Research budget", mint, ownerWallet: owner.address },
  });
  const createTx = await ownerSigns(api, ownerToken, created.adminTransaction, owner);
  if (createTx.state !== "confirmed") throw new Error(`vault creation ${createTx.state}`);
  log(`4. vault ${created.vault.address} created (owner-signed tx ${createTx.signature}, confirmed)`);

  const deposit = await api.must<{ id: string; messageBase64: string }>("POST", `/api/v1/vaults/${created.vault.id}/deposit/prepare`, { token: ownerToken, body: { amount: (100n * TOKEN).toString() } });
  const depositTx = await ownerSigns(api, ownerToken, deposit, owner);
  if (depositTx.state !== "confirmed") throw new Error(`deposit ${depositTx.state}`);
  log(`5. owner deposited 100 FUSE-DEV (tx ${depositTx.signature}, confirmed)`);

  const limits = input.limits ?? { maxPerPayment: 10n * TOKEN, dailyLimit: 25n * TOKEN, lifetimeLimit: 100n * TOKEN };
  const delegation = await api.must<{ policy: { id: string; address: Address }; adminTransaction: { id: string; messageBase64: string } }>("POST", `/api/v1/vaults/${created.vault.id}/policies/prepare`, {
    token: ownerToken,
    body: {
      agentId: agent.id,
      maxPerPayment: limits.maxPerPayment.toString(),
      dailyLimit: limits.dailyLimit.toString(),
      lifetimeLimit: limits.lifetimeLimit.toString(),
      recipientMode: "allowlist",
      allowlist: [merchant.address],
    },
  });
  const delegateTx = await ownerSigns(api, ownerToken, delegation.adminTransaction, owner);
  if (delegateTx.state !== "confirmed") throw new Error(`delegation ${delegateTx.state}`);
  log(`6-7. agent authorized on-chain: 10 FUSE-DEV per payment, 25 daily, 100 lifetime; allowlist = [merchant ${merchant.address}] (tx ${delegateTx.signature}, confirmed)`);

  const sdk = new FuseClient({ apiKey: key.secret, baseUrl: input.baseUrl, signer: await signerFromCryptoKeyPair(agentSigner.keyPair) });
  return {
    api,
    rpc,
    owner,
    ownerToken,
    organizationId: org.id,
    agentSigner,
    agentId: agent.id,
    apiKey: key.secret,
    mint,
    merchant,
    merchantAta,
    stranger,
    strangerAta,
    ownerAta,
    vaultId: created.vault.id,
    vaultAddress: created.vault.address,
    vaultToken: created.vault.tokenAccount,
    policyId: delegation.policy.id,
    policyAddress: delegation.policy.address,
    sdk,
    log,
  };
}
