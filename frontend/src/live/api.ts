/**
 * Typed client for the Fuse API (backend/docs/FRONTEND_INTEGRATION.md).
 * Amounts are integer base-unit strings: keep them as strings/BigInt, never Number.
 */
import { base58Encode, base64ToBytes } from "./base58";

export type BaseUnits = string;

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public requestId?: string,
  ) {
    super(message);
  }
}

export interface Reason {
  code: string;
  message: string;
  guaranteed: boolean;
}

export interface AdminTransaction {
  id: string;
  kind: string;
  state: "prepared" | "submitted" | "confirmed" | "failed" | "expired" | "unknown";
  effective: boolean;
  vaultId: string;
  policyId: string | null;
  signer: string;
  messageBase64: string;
  signature: string | null;
  error: Record<string, unknown> | null;
  parameters: Record<string, unknown>;
}

export interface Vault {
  id: string;
  organizationId: string;
  label: string;
  cluster: string;
  programId: string;
  address: string;
  ownerWallet: string;
  mint: string;
  tokenAccount: string;
  onchainState: "pending" | "active" | "failed";
  statusCache: "active" | "paused" | null;
  createdAt: string;
}

export interface Allowance {
  spentToday: BaseUnits;
  remainingDaily: BaseUnits;
  remainingLifetime: BaseUnits;
  maxPayableNow: BaseUnits;
  blockedReason: string | null;
}

export interface Policy {
  id: string;
  vaultId: string;
  agentId: string;
  address: string;
  agentSigner: string;
  onchainState: "pending" | "active" | "failed";
  chainAvailable: boolean;
  onChain: {
    status: "active" | "paused" | "revoked";
    policyVersion: number;
    maxPerPayment: BaseUnits;
    dailyLimit: BaseUnits;
    lifetimeLimit: BaseUnits;
    /** Unix seconds as strings. validUntil = NO_EXPIRY means no expiry. */
    validFrom: string;
    validUntil: string;
    recipientMode: "allowlist" | "unrestricted";
    allowlist: string[];
    spentInDay: BaseUnits;
    lifetimeSpent: BaseUnits;
    paymentCount: string;
  } | null;
  allowance: Allowance | null;
}

export interface Agent {
  id: string;
  organizationId: string;
  name: string;
  description: string | null;
  status: string;
  publicKey: string | null;
  publicKeyVerifiedAt: string | null;
}

export interface Organization {
  id: string;
  name: string;
  role?: string;
}

export interface Incident {
  id: string;
  agentId: string | null;
  vaultId: string | null;
  transactionRequestId: string | null;
  reasonCodes: string[];
  type: string;
  severity: "info" | "low" | "medium" | "high" | "critical";
  status: "open" | "acknowledged" | "resolved";
  origin: string;
  title: string;
  occurrenceCount: number;
  paymentOutcome: string | null;
  lastSeenAt: string;
}

export interface ActivityItem {
  id: string;
  occurredAt: string;
  type: string;
  category: string;
  action: string;
  outcome: "success" | "failure";
  effective: boolean | null;
  details: Record<string, unknown>;
}

export interface Payment {
  id: string;
  state: string;
  status: string;
  agentId: string;
  vaultId: string;
  recipient: string;
  mint: string;
  amount: BaseUnits;
  purpose: string;
  reason: Reason | null;
  policyId: string | null;
  signature: string | null;
  confirmedSignature: string | null;
  createdAt: string;
  updatedAt: string;
  resolvedAt: string | null;
}

export interface EmergencyStopResult {
  agentId: string;
  backend: { agentStatus: string; apiKeysRevoked: number; effective: true; note: string };
  onchain: { policyId: string; vaultId: string; vaultLabel: string; action: string; adminTransaction: AdminTransaction | null; effective: false; skipped: string | null; note: string | null }[];
  warnings: string[];
}

/** Signs raw bytes with the connected wallet and returns the 64-byte signature. */
export type SignBytes = (bytes: Uint8Array) => Promise<Uint8Array>;

export class FuseApi {
  constructor(
    public baseUrl: string,
    public token: string | null = null,
  ) {}

  async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      throw new ApiError(res.status, "BAD_RESPONSE", `Unexpected response from the API (${res.status}).`);
    }
    if (!res.ok) {
      const err = (json as { error?: { code: string; message: string; requestId?: string } } | undefined)?.error;
      throw new ApiError(res.status, err?.code ?? "HTTP_ERROR", err?.message ?? `Request failed (${res.status}).`, err?.requestId);
    }
    return json as T;
  }

  async data<T>(method: string, path: string, body?: unknown): Promise<T> {
    return (await this.call<{ data: T }>(method, path, body)).data;
  }

  health() {
    return this.data<{ status: string; version: string }>("GET", "/health");
  }

  // ---- auth
  async signIn(address: string, sign: SignBytes): Promise<string> {
    const ch = await this.data<{ challengeId: string; message: string }>("POST", "/api/v1/auth/wallet/challenge", { address, action: "sign_in" });
    const sig = await sign(new TextEncoder().encode(ch.message));
    const res = await this.data<{ session: { token: string } }>("POST", "/api/v1/auth/wallet/verify", { challengeId: ch.challengeId, signature: base58Encode(sig) });
    this.token = res.session.token;
    return this.token;
  }
  me() {
    return this.data<{ user: { id: string; displayName: string | null }; memberships: { organizationId: string; organizationName: string; role: string }[] }>("GET", "/api/v1/auth/me");
  }
  async logout() {
    try {
      await this.call("POST", "/api/v1/auth/logout");
    } finally {
      this.token = null;
    }
  }

  // ---- organizations and agents
  organizations() {
    return this.data<Organization[]>("GET", "/api/v1/organizations");
  }
  createOrganization(name: string) {
    return this.data<Organization>("POST", "/api/v1/organizations", { name });
  }
  agents(organizationId: string) {
    return this.data<Agent[]>("GET", `/api/v1/agents?organizationId=${organizationId}`);
  }
  createAgent(organizationId: string, name: string, description?: string) {
    return this.data<Agent>("POST", "/api/v1/agents", { organizationId, name, description });
  }
  setAgentStatus(id: string, status: "active" | "disabled") {
    return this.data<Agent>("PATCH", `/api/v1/agents/${id}`, { status });
  }
  /** Proof of possession: the agent's own key signs the challenge (never the owner's wallet). */
  async bindSigner(agentId: string, publicKey: string, agentSign: SignBytes) {
    const ch = await this.data<{ challengeId: string; message: string }>("POST", `/api/v1/agents/${agentId}/signer-key/challenge`, { publicKey });
    const sig = await agentSign(new TextEncoder().encode(ch.message));
    return this.data<Agent>("POST", `/api/v1/agents/${agentId}/signer-key/verify`, { challengeId: ch.challengeId, signature: base58Encode(sig) });
  }
  issueApiKey(agentId: string, name: string) {
    return this.data<{ id: string; secret: string }>("POST", `/api/v1/agents/${agentId}/api-keys`, { name });
  }
  emergencyStop(agentId: string, onchainAction: "pause" | "revoke" | "none" = "pause") {
    return this.data<EmergencyStopResult>("POST", `/api/v1/agents/${agentId}/emergency-stop`, { onchainAction, revokeApiKeys: false });
  }

  // ---- vaults and policies
  vaults(organizationId: string) {
    return this.data<Vault[]>("GET", `/api/v1/vaults?organizationId=${organizationId}`);
  }
  vaultBalance(id: string) {
    return this.data<{ vaultId: string; mint: string; amount: BaseUnits; asOfSlot: string }>("GET", `/api/v1/vaults/${id}/balance`);
  }
  createVault(input: { organizationId: string; label: string; mint: string; ownerWallet: string }) {
    return this.data<{ vault: Vault; adminTransaction: AdminTransaction }>("POST", "/api/v1/vaults", input);
  }
  prepareDeposit(vaultId: string, amount: BaseUnits) {
    return this.data<AdminTransaction>("POST", `/api/v1/vaults/${vaultId}/deposit/prepare`, { amount });
  }
  prepareWithdraw(vaultId: string, amount: BaseUnits) {
    return this.data<AdminTransaction>("POST", `/api/v1/vaults/${vaultId}/withdraw/prepare`, { amount });
  }
  prepareVaultPause(vaultId: string, pause: boolean) {
    return this.data<AdminTransaction>("POST", `/api/v1/vaults/${vaultId}/${pause ? "pause" : "resume"}/prepare`);
  }
  policies(vaultId: string) {
    return this.data<Policy[]>("GET", `/api/v1/vaults/${vaultId}/policies`);
  }
  prepareDelegation(
    vaultId: string,
    input: { agentId: string; maxPerPayment: BaseUnits; dailyLimit: BaseUnits; lifetimeLimit: BaseUnits; recipientMode: "allowlist" | "unrestricted"; allowlist: string[] },
  ) {
    return this.data<{ policy: Policy; adminTransaction: AdminTransaction }>("POST", `/api/v1/vaults/${vaultId}/policies/prepare`, input);
  }
  /** update_policy: the full new configuration; the owner signs it like any admin transaction. */
  preparePolicyUpdate(
    policyId: string,
    input: { maxPerPayment: BaseUnits; dailyLimit: BaseUnits; lifetimeLimit: BaseUnits; validFrom?: string; validUntil?: string | null; recipientMode: "allowlist" | "unrestricted"; allowlist: string[] },
  ) {
    return this.data<{ policy: Policy; adminTransaction: AdminTransaction } | AdminTransaction>("PATCH", `/api/v1/policies/${policyId}/prepare`, input).then((r) =>
      "adminTransaction" in r ? r.adminTransaction : r,
    );
  }
  preparePolicyAction(policyId: string, action: "pause" | "resume" | "revoke") {
    return this.data<AdminTransaction>("POST", `/api/v1/policies/${policyId}/${action}/prepare`);
  }

  // ---- owner signing
  /** The owner's wallet signs the exact prepared message bytes; Fuse submits and tracks it. */
  async signAndSubmit(tx: AdminTransaction, sign: SignBytes, opts: { timeoutMs?: number; onUpdate?: (t: AdminTransaction) => void } = {}): Promise<AdminTransaction> {
    const sig = await sign(base64ToBytes(tx.messageBase64));
    let cur = await this.data<AdminTransaction>("POST", `/api/v1/admin-transactions/${tx.id}/submit`, { signature: base58Encode(sig) });
    opts.onUpdate?.(cur);
    const deadline = Date.now() + (opts.timeoutMs ?? 90_000);
    while (!["confirmed", "failed", "expired"].includes(cur.state) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 1500));
      cur = await this.data<AdminTransaction>("GET", `/api/v1/admin-transactions/${tx.id}`);
      opts.onUpdate?.(cur);
    }
    return cur;
  }

  // ---- dashboards and security
  overview(organizationId: string) {
    return this.data<Record<string, any>>("GET", `/api/v1/dashboard/overview?organizationId=${organizationId}`);
  }
  async activity(organizationId: string, after?: string) {
    const q = after ? `&after=${encodeURIComponent(after)}` : "&limit=50";
    return this.call<{ data: ActivityItem[]; meta: { nextCursor: string | null; hasMore?: boolean } }>("GET", `/api/v1/dashboard/activity?organizationId=${organizationId}${q}`);
  }
  incidents(organizationId: string) {
    return this.data<Incident[]>("GET", `/api/v1/security/incidents?organizationId=${organizationId}&limit=50`);
  }
  acknowledgeIncident(id: string) {
    return this.data<Incident>("POST", `/api/v1/security/incidents/${id}/acknowledge`);
  }
  resolveIncident(id: string, note?: string) {
    return this.data<Incident>("POST", `/api/v1/security/incidents/${id}/resolve`, note ? { note } : {});
  }
  transactions(organizationId: string) {
    return this.data<Payment[]>("GET", `/api/v1/transactions?organizationId=${organizationId}&limit=50`);
  }
  securityStatus() {
    return this.data<{ ai: { configured: boolean; provider: string | null; model: string | null; live: boolean }; research: { firecrawl: boolean; fixtures: boolean } }>("GET", "/api/v1/security/status");
  }
}

/** Formats integer base units with the mint's decimals. Never converts through Number. */
export function formatUnits(units: BaseUnits | null | undefined, decimals = 6, digits = 2): string {
  if (units == null) return "—";
  const v = BigInt(units);
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const base = 10n ** BigInt(decimals);
  const whole = abs / base;
  const frac = (abs % base).toString().padStart(decimals, "0").slice(0, digits);
  return `${neg ? "-" : ""}${whole.toLocaleString("en-US")}${digits > 0 ? `.${frac}` : ""}`;
}

/** Parses a decimal token amount ("12.5") into base units without floating point. */
export function parseUnits(text: string, decimals = 6): BaseUnits {
  const m = /^\s*(\d+)(?:\.(\d*))?\s*$/.exec(text);
  if (!m) throw new Error("Enter a positive number.");
  const frac = (m[2] ?? "").slice(0, decimals).padEnd(decimals, "0");
  const v = BigInt(m[1]) * 10n ** BigInt(decimals) + BigInt(frac || "0");
  if (v <= 0n) throw new Error("Amount must be greater than zero.");
  return v.toString();
}

export const API_BASE: string = (import.meta as { env?: Record<string, string | undefined> }).env?.VITE_FUSE_API_URL ?? "";
export const CLUSTER: string = (import.meta as { env?: Record<string, string | undefined> }).env?.VITE_FUSE_CLUSTER ?? "devnet";
export const DEFAULT_MINT = "FETvfKq2MpjdEu2BMQQ6HNdUh5wYSVaE64WxuWfb6YuJ";
export const NO_EXPIRY = "9223372036854775807";
export const PROGRAM_ID = "2D9rrDUKRz2wUQ6dCmQbvW4hVQ2Ye9c2XvU8QCJSg1n9";

export function explorerTx(sig: string) {
  return `https://explorer.solana.com/tx/${sig}?cluster=${CLUSTER}`;
}
export function explorerAddress(addr: string) {
  return `https://explorer.solana.com/address/${addr}?cluster=${CLUSTER}`;
}
