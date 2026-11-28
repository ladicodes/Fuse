/**
 * @fuse/sdk — let an autonomous agent pay through Fuse without handling Solana details.
 *
 *   const fuse = new FuseClient({ apiKey, baseUrl, signer });
 *   const result = await fuse.pay({ vaultId, recipient, mint, amount: "5000000", purpose, idempotencyKey });
 *   if (result.status === "confirmed") …   // "blocked" | "pending" | "confirmed" | "failed" | "expired" | "unknown"
 *
 * Security properties:
 * - The signer is external (wallet, KMS, HSM): the SDK only ever asks it to sign message bytes.
 * - Before signing, the SDK decodes the prepared transaction and refuses to sign unless it is
 *   exactly one Fuse `pay` instruction with the requested amount, mint, recipient token account
 *   and payment id, with the agent as the sole signer (protects against a compromised backend).
 * - Amounts are decimal strings of integer base units end to end (never JS numbers).
 * - `pay` is safe to retry with the same idempotency key: it never creates a second settlement.
 */
import { FUSE_PROGRAM_ADDRESS, getPayInstructionDataDecoder, PAY_DISCRIMINATOR } from "@fuse/program-client";
import {
  getAddressFromPublicKey,
  getBase58Decoder,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  signBytes,
} from "@solana/kit";

// ------------------------------------------------------------------ types

export type PaymentStatus = "blocked" | "pending" | "confirmed" | "failed" | "expired" | "unknown";

export interface PaymentRequest {
  vaultId: string;
  /** Recipient wallet (token-account authority). */
  recipient: string;
  /** Optional explicit token account (default: recipient's associated token account). */
  recipientTokenAccount?: string;
  mint: string;
  /** Integer base units as a decimal string, e.g. "5000000" for 5 tokens with 6 decimals. */
  amount: string;
  purpose: string;
  /** Your stable identifier for this logical payment. Re-using it never pays twice. */
  idempotencyKey: string;
  metadata?: Record<string, string | number | boolean | null>;
  /**
   * Optional security context, analysed before preparation (it never changes what is paid).
   * Pass what the agent was doing and what it read; untrusted content is treated as data.
   */
  context?: SecurityContext;
}

export interface SecurityContext {
  /** The agent's declared task. */
  task?: string;
  /** The recipient the task expects; a different recipient is a high-severity signal. */
  expectedRecipient?: string;
  /** Up to 3 items of untrusted content the agent consumed (≤ 20,000 chars each). */
  externalContent?: { source: string; content: string }[];
  /** Ids returned by `research()` (server-recorded provenance). */
  researchIds?: string[];
}

export interface SecuritySummary {
  mode: string;
  decision: "allow" | "block";
  /** policy = on-chain rule (guaranteed); heuristic/ai/ai_unavailable = Fuse backend only. */
  blockedBy: "policy" | "heuristic" | "ai" | "ai_unavailable" | null;
  riskLevel: string;
  signals: { code: string; severity: string; kind: "guaranteed" | "heuristic"; source: string; explanation: string }[];
  ai: { availability: string; provider: string | null; live: boolean; riskScore: number | null; recommendation: string | null };
  /** true when analysed content came from a controlled demonstration fixture. */
  simulatedInputs: boolean;
}

export interface ResearchDocument {
  id: string;
  url: string;
  provenance: "firecrawl" | "fixture";
  simulated: boolean;
  title: string | null;
  content: string;
  contentSha256: string;
  truncated: boolean;
  sourceStatusCode: number | null;
  fetchedAt: string;
}

export interface Reason {
  code: string;
  message: string;
  /** true = enforced by the Solana program (cannot be bypassed), false = Fuse-side check. */
  guaranteed: boolean;
}

export interface Payment {
  id: string;
  state: string;
  status: PaymentStatus;
  agentId: string;
  vaultId: string;
  recipient: string;
  recipientTokenAccount: string;
  mint: string;
  amount: string;
  purpose: string;
  idempotencyKey: string;
  paymentId: string;
  reason: Reason | null;
  failureClass: string | null;
  signature: string | null;
  confirmedSignature: string | null;
  confirmedSlot: string | null;
  attempt: number | null;
  signing: { signer: string; messageBase64: string; lastValidBlockHeight: string } | null;
  /** Security assessment made before preparation (null for pre-Part-4 requests). */
  security: SecuritySummary | null;
  createdAt: string;
  updatedAt: string;
  resolvedAt: string | null;
}

export interface Allowance {
  asOfUnixTimestamp: string;
  dayIndex: string;
  spentToday: string;
  remainingDaily: string;
  remainingLifetime: string;
  maxPayableNow: string;
  dailyWindowResetsAt: string;
  blockedReason: string | null;
}

export interface AgentPolicy {
  id: string;
  vaultId: string;
  address: string;
  agentSigner: string;
  onchainState: string;
  chainAvailable: boolean;
  onChain: {
    status: "active" | "paused" | "revoked";
    policyVersion: number;
    maxPerPayment: string;
    dailyLimit: string;
    lifetimeLimit: string;
    validFrom: string;
    validUntil: string;
    recipientMode: "allowlist" | "unrestricted";
    allowlist: string[];
    spentInDay: string;
    lifetimeSpent: string;
    paymentCount: string;
  } | null;
  allowance: Allowance | null;
  vault: { id: string; address: string; mint: string; label: string };
}

export interface ValidationResult {
  allowed: boolean;
  reason: Reason | null;
  allowance: Allowance | null;
  security: SecuritySummary | null;
}

/** Externally managed delegated signer (wallet, KMS, HSM). Signs raw bytes with Ed25519. */
export interface FuseSigner {
  /** Base58 public key — must equal the agent's verified signer key in Fuse. */
  publicKey: string;
  signMessage(message: Uint8Array): Promise<Uint8Array>;
}

export class FuseApiError extends Error {
  public constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly requestId: string | null,
    public readonly details: unknown,
  ) {
    super(message);
    this.name = "FuseApiError";
  }
}

/** The prepared transaction did not match the requested payment; nothing was signed. */
export class FuseIntentMismatchError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "FuseIntentMismatchError";
  }
}

export interface FuseClientOptions {
  apiKey: string;
  baseUrl: string;
  signer: FuseSigner;
  /** Fuse program id the SDK expects in prepared transactions (default: the Fuse program). */
  programId?: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

// ------------------------------------------------------------------ signer helpers

/** Wraps a WebCrypto Ed25519 key pair (e.g. from @solana/kit) as a FuseSigner. */
export async function signerFromCryptoKeyPair(keyPair: CryptoKeyPair): Promise<FuseSigner> {
  const publicKey = await getAddressFromPublicKey(keyPair.publicKey);
  return { publicKey, signMessage: async (message) => new Uint8Array(await signBytes(keyPair.privateKey, message)) };
}

// ------------------------------------------------------------------ client

const TERMINAL: readonly PaymentStatus[] = ["blocked", "confirmed", "failed"];
const PAY_DATA_SIZE = 8 + 8 + 32;

export class FuseClient {
  private readonly baseUrl: string;
  private readonly programId: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  public constructor(private readonly options: FuseClientOptions) {
    if (options.apiKey.length === 0) throw new Error("apiKey is required");
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.programId = options.programId ?? FUSE_PROGRAM_ADDRESS;
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.fetchImpl = options.fetch ?? fetch;
  }

  /** Precheck: on-chain policy against live state plus the security engine. Nothing is persisted or signed. */
  public async validate(request: PaymentRequest): Promise<ValidationResult> {
    return this.call<ValidationResult>("POST", "/api/v1/transactions/validate", request);
  }

  /** Creates or resumes the logical payment (by idempotency key) and prepares the transaction. */
  public async prepare(request: PaymentRequest): Promise<Payment> {
    return this.call<Payment>("POST", "/api/v1/transactions/prepare", request);
  }

  /**
   * Verifies the prepared transaction against `request`, signs it with the external signer and
   * submits the signature. Returns the payment (normally `pending`). Throws FuseIntentMismatchError
   * — without signing — if the transaction is not exactly the requested payment.
   */
  public async signAndSubmit(payment: Payment, request?: PaymentRequest): Promise<Payment> {
    if (payment.signing === null) return payment;
    const messageBytes = new Uint8Array(getBase64Encoder().encode(payment.signing.messageBase64));
    this.verifyPreparedMessage(messageBytes, payment, request);
    const signature = await this.options.signer.signMessage(messageBytes);
    if (signature.length !== 64) throw new Error("signer returned a signature that is not 64 bytes");
    return this.call<Payment>("POST", "/api/v1/transactions/submit", {
      transactionId: payment.id,
      signature: getBase58Decoder().decode(signature),
    });
  }

  /**
   * Full flow: prepare → verify → sign → submit → (optionally) wait for confirmation.
   * Never throws for policy rejections: inspect `status` and `reason`.
   */
  public async pay(request: PaymentRequest, options: { waitForConfirmation?: boolean; timeoutMs?: number } = {}): Promise<Payment> {
    let payment = await this.prepare(request);
    if (payment.state === "AWAITING_SIGNATURE") {
      payment = await this.signAndSubmit(payment, request);
    }
    if (options.waitForConfirmation === false || TERMINAL.includes(payment.status)) return payment;
    return this.waitForConfirmation(payment.id, { timeoutMs: options.timeoutMs ?? 60_000 });
  }

  public async getPayment(id: string): Promise<Payment> {
    return this.call<Payment>("GET", `/api/v1/transactions/${encodeURIComponent(id)}`);
  }

  /** Current status, asking Fuse to check the chain first if the payment is pending. */
  public async refreshPayment(id: string): Promise<Payment> {
    return this.call<Payment>("GET", `/api/v1/transactions/${encodeURIComponent(id)}/status`);
  }

  /**
   * Polls until the payment is confirmed, failed or blocked, or `timeoutMs` elapses. On timeout
   * the last observed (still pending/unknown) payment is returned — never assumed confirmed.
   */
  public async waitForConfirmation(id: string, options: { timeoutMs?: number; intervalMs?: number } = {}): Promise<Payment> {
    const deadline = Date.now() + (options.timeoutMs ?? 60_000);
    let payment = await this.refreshPayment(id);
    while (!TERMINAL.includes(payment.status) && payment.status !== "expired" && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, options.intervalMs ?? 750));
      payment = await this.refreshPayment(id);
    }
    return payment;
  }

  /**
   * Retrieves external content through Fuse (Firecrawl when configured on the server, or a
   * labelled `fixture://` demonstration document). Pass the returned id in `context.researchIds`.
   */
  public async research(url: string, fixtureParams?: { merchant?: string; attacker?: string }): Promise<ResearchDocument> {
    return this.call<ResearchDocument>("POST", "/api/v1/agent/research", fixtureParams === undefined ? { url } : { url, fixtureParams });
  }

  /** Dry-run security analysis (nothing persisted). `idempotencyKey` is optional here. */
  public async analyze(request: Omit<PaymentRequest, "idempotencyKey"> & { idempotencyKey?: string }): Promise<{ allowed: boolean; reason: Reason | null; assessment: Record<string, unknown> }> {
    return this.call("POST", "/api/v1/security/analyze", request);
  }

  public async getPolicies(): Promise<AgentPolicy[]> {
    return this.call<AgentPolicy[]>("GET", "/api/v1/agent/policies");
  }

  public async getPolicy(vaultId: string): Promise<AgentPolicy | null> {
    return (await this.getPolicies()).find((policy) => policy.vaultId === vaultId) ?? null;
  }

  /** Remaining allowance for this agent on `vaultId`, read live from the chain by Fuse. */
  public async getAllowance(vaultId: string): Promise<Allowance | null> {
    return (await this.getPolicy(vaultId))?.allowance ?? null;
  }

  // ---------------------------------------------------------------- internals

  /** Refuses anything other than exactly the expected single Fuse payment. */
  private verifyPreparedMessage(bytes: Uint8Array, payment: Payment, request?: PaymentRequest): void {
    const fail = (why: string): never => {
      throw new FuseIntentMismatchError(`Refusing to sign: ${why}`);
    };
    if (request !== undefined) {
      if (payment.amount !== request.amount) fail("amount differs from the request");
      if (payment.mint !== request.mint) fail("mint differs from the request");
      if (payment.recipient !== request.recipient) fail("recipient differs from the request");
      if (request.recipientTokenAccount !== undefined && payment.recipientTokenAccount !== request.recipientTokenAccount) fail("recipient token account differs");
    }
    let message;
    try {
      message = getCompiledTransactionMessageDecoder().decode(bytes);
    } catch {
      return fail("prepared message cannot be decoded");
    }
    // Fuse prepares version-0 messages only; refuse any other format outright.
    if (message.version !== 0) return fail("unexpected transaction message version");
    const keys = message.staticAccounts;
    if (keys[0] !== this.options.signer.publicKey) fail("fee payer is not this agent's signer");
    if (message.header.numSignerAccounts !== 1) fail("transaction requires additional signers");
    if (message.instructions.length !== 1) fail("transaction must contain exactly one instruction");
    const [ix] = message.instructions;
    if (ix === undefined || keys[ix.programAddressIndex] !== this.programId) return fail("instruction is not addressed to the Fuse program");
    const data = ix.data ?? new Uint8Array();
    if (data.length !== PAY_DATA_SIZE || !PAY_DISCRIMINATOR.every((byte, i) => data[i] === byte)) fail("instruction is not a Fuse pay");
    const decoded = getPayInstructionDataDecoder().decode(data);
    if (decoded.amount.toString() !== payment.amount) fail("instruction amount differs");
    if (Buffer.from(decoded.paymentId).toString("hex") !== payment.paymentId) fail("payment id differs");
    const accounts = ix.accountIndices ?? [];
    // pay accounts: agent, payer, vault, policy, mint, vault_token, recipient_token, receipt, token_program, system_program
    if (accounts.length !== 10) fail("unexpected account list");
    if (keys[accounts[0] ?? -1] !== this.options.signer.publicKey) fail("agent account is not this signer");
    if (keys[accounts[4] ?? -1] !== payment.mint) fail("mint account differs");
    if (keys[accounts[6] ?? -1] !== payment.recipientTokenAccount) fail("recipient token account differs");
    if (keys[accounts[8] ?? -1] !== "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA") fail("token program is not SPL Token");
  }

  private async call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.options.apiKey}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await response.text();
    const json = text.length > 0 ? (JSON.parse(text) as { data?: T; error?: { code: string; message: string; requestId?: string; details?: unknown } }) : {};
    if (!response.ok || json.data === undefined) {
      const error = json.error;
      throw new FuseApiError(response.status, error?.code ?? "HTTP_ERROR", error?.message ?? `HTTP ${String(response.status)}`, error?.requestId ?? null, error?.details);
    }
    return json.data;
  }
}
