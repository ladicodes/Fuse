/**
 * DEMO AGENT — devnet/localnet only.
 *
 * In production the agent's signer key and API key live with the agent (server, KMS, HSM) and
 * never touch the dashboard. For a live demo from the browser this module generates an Ed25519
 * key with WebCrypto, keeps it in memory only (gone on refresh) and pays through the same API the
 * SDK uses: prepare → sign the exact prepared message → submit → poll.
 */
import { ApiError, type BaseUnits, type Payment, type Reason } from "./api";
import { base58Encode, base64ToBytes } from "./base58";

export interface DemoAgentKey {
  address: string;
  sign: (bytes: Uint8Array) => Promise<Uint8Array>;
}

export async function generateAgentKey(): Promise<DemoAgentKey> {
  const kp = (await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"])) as CryptoKeyPair;
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey));
  return {
    address: base58Encode(raw),
    sign: async (bytes) => new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, kp.privateKey, bytes as BufferSource)),
  };
}

export interface AgentPaymentRequest {
  vaultId: string;
  recipient: string;
  mint: string;
  amount: BaseUnits;
  purpose: string;
  idempotencyKey: string;
}

export interface AgentPayment extends Payment {
  signing: { signer: string; messageBase64: string } | null;
  reason: Reason | null;
}

async function agentCall<T>(baseUrl: string, apiKey: string, method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { authorization: `Bearer ${apiKey}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = (await res.json().catch(() => ({}))) as { data?: T; error?: { code: string; message: string; requestId?: string } };
  if (!res.ok || json.data === undefined) throw new ApiError(res.status, json.error?.code ?? "HTTP_ERROR", json.error?.message ?? `HTTP ${res.status}`, json.error?.requestId);
  return json.data;
}

const TERMINAL = ["blocked", "confirmed", "failed", "expired"];

/** Runs one agent payment end to end. Policy rejections come back as a `blocked` payment, not a throw. */
export async function agentPay(
  baseUrl: string,
  apiKey: string,
  key: DemoAgentKey,
  req: AgentPaymentRequest,
  onUpdate?: (p: AgentPayment) => void,
): Promise<AgentPayment> {
  let p = await agentCall<AgentPayment>(baseUrl, apiKey, "POST", "/api/v1/transactions/prepare", req);
  onUpdate?.(p);
  if (p.state === "AWAITING_SIGNATURE" && p.signing) {
    if (p.signing.signer !== key.address) throw new Error("Prepared transaction names a different signer. Nothing was signed.");
    const sig = await key.sign(base64ToBytes(p.signing.messageBase64));
    p = await agentCall<AgentPayment>(baseUrl, apiKey, "POST", "/api/v1/transactions/submit", { transactionId: p.id, signature: base58Encode(sig) });
    onUpdate?.(p);
  }
  const deadline = Date.now() + 60_000;
  while (!TERMINAL.includes(p.status) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1200));
    p = await agentCall<AgentPayment>(baseUrl, apiKey, "GET", `/api/v1/transactions/${p.id}/status`);
    onUpdate?.(p);
  }
  return p;
}

/** Devnet/localnet faucet: the agent pays its own fees and receipt rent. */
export async function requestAirdrop(rpcUrl: string, address: string, lamports = 100_000_000): Promise<string> {
  const res = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "requestAirdrop", params: [address, lamports, { commitment: "confirmed" }] }),
  });
  const json = (await res.json()) as { result?: string; error?: { message: string } };
  if (!json.result) throw new Error(json.error?.message ?? "Airdrop failed. Use https://faucet.solana.com instead.");
  return json.result;
}

export async function getSolBalance(rpcUrl: string, address: string): Promise<number> {
  const res = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getBalance", params: [address, { commitment: "confirmed" }] }),
  });
  const json = (await res.json()) as { result?: { value: number } };
  return (json.result?.value ?? 0) / 1e9;
}
