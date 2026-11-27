import { getBase58Decoder, getBase64Encoder, signBytes } from "@solana/kit";
import { FuseClient, signerFromCryptoKeyPair } from "@fuse/sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startStack, type Stack } from "./stack.js";
import { buildWorld, ownerSigns, signInWallet, TOKEN, type World } from "./world.js";

/** END-TO-END ownership, roles and tenant isolation of vault/policy/transaction APIs. */
describe("vault and policy API ownership", () => {
  let stack: Stack;
  let w: World;
  let outsider: { token: string };
  let operatorToken: string;
  let foreign: World;

  beforeAll(async () => {
    stack = await startStack();
    w = await buildWorld({ baseUrl: stack.baseUrl, rpcUrl: stack.rpcUrl, wsUrl: stack.wsUrl });
    foreign = await buildWorld({ baseUrl: stack.baseUrl, rpcUrl: stack.rpcUrl, wsUrl: stack.wsUrl });
    outsider = { token: foreign.ownerToken };
    const operatorWallet = await w.rpc.wallet(1n);
    operatorToken = await signInWallet(w.api, operatorWallet);
    await w.api.must("POST", `/api/v1/organizations/${w.organizationId}/members`, { token: w.ownerToken, body: { walletAddress: operatorWallet.address, role: "operator" } });
  }, 300_000);
  afterAll(async () => {
    await stack.close();
  });

  it("hides another organization's vaults, policies, balances and admin transactions (404)", async () => {
    const paths: [string, string, unknown?][] = [
      ["GET", `/api/v1/vaults/${w.vaultId}`],
      ["GET", `/api/v1/vaults/${w.vaultId}/balance`],
      ["GET", `/api/v1/vaults/${w.vaultId}/policies`],
      ["GET", `/api/v1/policies/${w.policyId}`],
      ["GET", `/api/v1/policies/${w.policyId}/usage`],
      ["POST", `/api/v1/vaults/${w.vaultId}/withdraw/prepare`, { amount: "1", destination: foreign.owner.address }],
      ["POST", `/api/v1/vaults/${w.vaultId}/pause/prepare`],
      ["POST", `/api/v1/policies/${w.policyId}/revoke/prepare`],
      ["PATCH", `/api/v1/policies/${w.policyId}/prepare`, { maxPerPayment: "1", dailyLimit: "1", lifetimeLimit: "1", recipientMode: "unrestricted", allowlist: [] }],
    ];
    for (const [method, path, body] of paths) {
      const result = await w.api.call(method, path, { token: outsider.token, ...(body === undefined ? {} : { body }) });
      expect(result.status, `${method} ${path}`).toBe(404);
    }
    const list = await w.api.call("GET", `/api/v1/vaults?organizationId=${w.organizationId}`, { token: outsider.token });
    expect(list.status).toBe(404);
    const txs = await w.api.call("GET", `/api/v1/transactions?organizationId=${w.organizationId}`, { token: outsider.token });
    expect(txs.status).toBe(404);
  });

  it("enforces roles: operators read and contain, only owners withdraw, delegate or resume", async () => {
    expect((await w.api.call("GET", `/api/v1/vaults/${w.vaultId}`, { token: operatorToken })).status).toBe(200);
    expect((await w.api.call("POST", `/api/v1/vaults/${w.vaultId}/withdraw/prepare`, { token: operatorToken, body: { amount: "1" } })).status).toBe(403);
    expect((await w.api.call("POST", `/api/v1/vaults/${w.vaultId}/resume/prepare`, { token: operatorToken })).status).toBe(403);
    expect((await w.api.call("POST", `/api/v1/vaults`, { token: operatorToken, body: { organizationId: w.organizationId, label: "x", mint: w.mint, ownerWallet: w.owner.address } })).status).toBe(403);
    const pause = await w.api.call("POST", `/api/v1/vaults/${w.vaultId}/pause/prepare`, { token: operatorToken });
    expect(pause.status).toBe(201); // prepared — but only the OWNER WALLET can make it effective
    expect(pause.body.data).toMatchObject({ kind: "pause_vault", state: "prepared", effective: false, signer: w.owner.address });
  });

  it("only the vault owner wallet's signature is accepted; substituted transactions are rejected", async () => {
    const prepared = await w.api.must<{ id: string; messageBase64: string; transactionBase64: string }>("POST", `/api/v1/vaults/${w.vaultId}/withdraw/prepare`, { token: w.ownerToken, body: { amount: TOKEN.toString() } });
    const bytes = new Uint8Array(getBase64Encoder().encode(prepared.messageBase64));
    const wrongSigner = getBase58Decoder().decode(await signBytes(w.agentSigner.keyPair.privateKey, bytes));
    const rejected = await w.api.call("POST", `/api/v1/admin-transactions/${prepared.id}/submit`, { token: w.ownerToken, body: { signature: wrongSigner } });
    expect(rejected.status).toBe(400);
    expect(rejected.body.error.code).toBe("TRANSACTION_SIGNATURE_INVALID");
    // A wallet-signed transaction with a different message (e.g. larger amount) is rejected.
    const bigger = await w.api.must<{ id: string; messageBase64: string }>("POST", `/api/v1/vaults/${w.vaultId}/withdraw/prepare`, { token: w.ownerToken, body: { amount: (50n * TOKEN).toString() } });
    const biggerBytes = new Uint8Array(getBase64Encoder().encode(bigger.messageBase64));
    const sig = await signBytes(w.owner.keyPair.privateKey, biggerBytes);
    const { getBase64EncodedWireTransaction } = await import("@solana/kit");
    const wire = getBase64EncodedWireTransaction({ messageBytes: biggerBytes, signatures: { [w.owner.address]: sig } } as never);
    const swapped = await w.api.call("POST", `/api/v1/admin-transactions/${prepared.id}/submit`, { token: w.ownerToken, body: { signedTransaction: wire } });
    expect(swapped.body.error.code).toBe("TRANSACTION_MESSAGE_MISMATCH");
    // The genuine owner signature works and moves exactly 1 token.
    const before = await w.rpc.balance(w.ownerAta);
    const confirmed = await ownerSigns(w.api, w.ownerToken, prepared, w.owner);
    expect(confirmed).toMatchObject({ state: "confirmed", effective: true });
    expect(await w.rpc.balance(w.ownerAta)).toBe(before + TOKEN);
  });

  it("refuses to create a vault for a wallet the caller has not verified", async () => {
    const result = await w.api.call("POST", "/api/v1/vaults", { token: w.ownerToken, body: { organizationId: w.organizationId, label: "theft", mint: w.mint, ownerWallet: foreign.owner.address } });
    expect(result.status).toBe(403);
  });

  it("agent credentials cannot administer vaults; a foreign agent cannot pay from this vault", async () => {
    const asAgent = await w.api.call("POST", `/api/v1/vaults/${w.vaultId}/withdraw/prepare`, { token: w.apiKey, body: { amount: "1" } });
    expect(asAgent.status).toBe(403);
    expect(asAgent.body.error.code).toBe("WRONG_PRINCIPAL_TYPE");
    const foreignSdk = new FuseClient({ apiKey: foreign.apiKey, baseUrl: stack.baseUrl, signer: await signerFromCryptoKeyPair(foreign.agentSigner.keyPair) });
    await expect(foreignSdk.prepare({ vaultId: w.vaultId, recipient: w.merchant.address, mint: w.mint, amount: "1", purpose: "cross-tenant", idempotencyKey: "x-tenant" })).rejects.toMatchObject({ status: 404 });
    // An agent sees only its own payments and policies.
    expect((await foreignSdk.getPolicies()).map((p) => p.vaultId)).toEqual([foreign.vaultId]);
  });

  it("owner pause takes effect only once confirmed on-chain, blocks payments, and resume restores them", async () => {
    const pause = await w.api.must<{ id: string; messageBase64: string }>("POST", `/api/v1/vaults/${w.vaultId}/pause/prepare`, { token: w.ownerToken });
    const before = await w.sdk.validate({ vaultId: w.vaultId, recipient: w.merchant.address, mint: w.mint, amount: "1", purpose: "x", idempotencyKey: "pre-pause" });
    expect(before.allowed).toBe(true); // prepared but unsigned: nothing changed on-chain
    expect((await ownerSigns(w.api, w.ownerToken, pause, w.owner)).state).toBe("confirmed");
    const blocked = await w.sdk.pay({ vaultId: w.vaultId, recipient: w.merchant.address, mint: w.mint, amount: "1", purpose: "while paused", idempotencyKey: "while-paused" });
    expect(blocked).toMatchObject({ status: "blocked", reason: { code: "VAULT_PAUSED" } });
    const vault = await w.api.must<{ onChain: { status: string } }>("GET", `/api/v1/vaults/${w.vaultId}`, { token: w.ownerToken });
    expect(vault.onChain.status).toBe("paused");
    const resume = await w.api.must<{ id: string; messageBase64: string }>("POST", `/api/v1/vaults/${w.vaultId}/resume/prepare`, { token: w.ownerToken });
    expect((await ownerSigns(w.api, w.ownerToken, resume, w.owner)).state).toBe("confirmed");
    expect((await w.sdk.pay({ vaultId: w.vaultId, recipient: w.merchant.address, mint: w.mint, amount: "1", purpose: "after resume", idempotencyKey: "after-resume" })).status).toBe("confirmed");
  });

  it("policy updates take effect after confirmation and never reset counters", async () => {
    const usageBefore = await w.api.must<{ counters: { lifetimeSpent: string; policyVersion: number } }>("GET", `/api/v1/policies/${w.policyId}/usage`, { token: w.ownerToken });
    const update = await w.api.must<{ id: string; messageBase64: string }>("PATCH", `/api/v1/policies/${w.policyId}/prepare`, {
      token: w.ownerToken,
      body: { maxPerPayment: (2n * TOKEN).toString(), dailyLimit: (25n * TOKEN).toString(), lifetimeLimit: (100n * TOKEN).toString(), recipientMode: "allowlist", allowlist: [w.merchant.address] },
    });
    expect((await ownerSigns(w.api, w.ownerToken, update, w.owner)).state).toBe("confirmed");
    const usageAfter = await w.api.must<{ counters: { lifetimeSpent: string; policyVersion: number; maxPerPayment: string } }>("GET", `/api/v1/policies/${w.policyId}/usage`, { token: w.ownerToken });
    expect(usageAfter.counters).toMatchObject({ lifetimeSpent: usageBefore.counters.lifetimeSpent, policyVersion: usageBefore.counters.policyVersion + 1, maxPerPayment: "2000000" });
    const [snapshots] = await stack.db.handle.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM policy_snapshots ps JOIN policies p ON p.id = ps.policy_id WHERE p.id = ${w.policyId}`;
    expect(snapshots?.n).toBeGreaterThanOrEqual(2); // observed after delegation and after the update
  });
});
