/**
 * Shared live data for every console page: one poll of the Fuse API, owner-transaction signing
 * with a single status banner, and the in-tab demo agents.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { ExternalLink, Loader2 } from "lucide-react";
import { cx } from "../components/ui";
import { ApiError, explorerTx, type AdminTransaction, type Agent, type Incident, type Organization, type Payment, type Policy, type Vault } from "./api";
import type { DemoAgentKey } from "./agent";
import { useLive } from "./session";

export interface LiveData {
  orgs: Organization[];
  overview: Record<string, any> | null;
  vaults: Vault[];
  balances: Record<string, string | null>;
  policies: Policy[];
  agents: Agent[];
  payments: Payment[];
  incidents: Incident[];
}

export interface TxStatus {
  label: string;
  state: "signing" | AdminTransaction["state"] | "error";
  signature?: string | null;
  error?: string;
}

export type DemoAgents = Record<string, { key: DemoAgentKey; apiKey: string }>;

interface Ctx {
  data: LiveData;
  loading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
  runOwnerTx: (label: string, prepare: () => Promise<AdminTransaction>) => Promise<AdminTransaction | null>;
  tx: TxStatus | null;
  setTx: (t: TxStatus | null) => void;
  demoAgents: DemoAgents;
  setDemoAgents: (d: DemoAgents) => void;
  /** The policy the overview, policy and approvals pages work on. */
  primary: { policy: Policy; vault: Vault | undefined; agent: Agent | undefined } | null;
  emergencyStop: (agent: Agent) => Promise<string | null>;
}

const EMPTY: LiveData = { orgs: [], overview: null, vaults: [], balances: {}, policies: [], agents: [], payments: [], incidents: [] };
const C = createContext<Ctx | null>(null);

export function errText(e: unknown): string {
  if (e instanceof ApiError) return `${e.code}: ${e.message}${e.requestId ? ` (request ${e.requestId})` : ""}`;
  if (e instanceof Error) return e.message;
  return String(e);
}

export function LiveDataProvider({ children }: { children: ReactNode }) {
  const { api, wallet, orgId, setOrgId, signOut, signedIn } = useLive();
  const [data, setData] = useState<LiveData>(EMPTY);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tx, setTx] = useState<TxStatus | null>(null);
  const [demoAgents, setDemoAgents] = useState<DemoAgents>({});

  const refresh = useCallback(async () => {
    if (!signedIn) {
      setData(EMPTY);
      setLoading(false);
      return;
    }
    try {
      const orgs = await api.organizations();
      const org = orgId && orgs.some((o) => o.id === orgId) ? orgId : (orgs[0]?.id ?? null);
      if (org !== orgId) setOrgId(org);
      if (!org) {
        setData({ ...EMPTY, orgs });
        return;
      }
      const [overview, vaults, agents, payments, incidents] = await Promise.all([
        api.overview(org).catch(() => null),
        api.vaults(org),
        api.agents(org),
        api.transactions(org),
        api.incidents(org),
      ]);
      const [balances, policies] = await Promise.all([
        Promise.all(vaults.map((v) => api.vaultBalance(v.id).then((b) => [v.id, b.amount] as const, () => [v.id, null] as const))).then(Object.fromEntries),
        Promise.all(vaults.map((v) => api.policies(v.id).catch(() => [] as Policy[]))).then((x) => x.flat()),
      ]);
      setData({ orgs, overview, vaults, balances, policies, agents, payments, incidents });
      setError(null);
    } catch (e) {
      if (e instanceof ApiError && (e.status === 401 || e.code === "SESSION_EXPIRED")) {
        await signOut();
        return;
      }
      setError(errText(e));
    } finally {
      setLoading(false);
    }
  }, [api, orgId, setOrgId, signOut, signedIn]);

  useEffect(() => {
    void refresh();
    const t = setInterval(() => void refresh(), 6000);
    return () => clearInterval(t);
  }, [refresh]);

  const runOwnerTx = useCallback(
    async (label: string, prepare: () => Promise<AdminTransaction>) => {
      if (!wallet) {
        setTx({ label, state: "error", error: "Reconnect your wallet to sign: sign out and sign in again." });
        return null;
      }
      setTx({ label, state: "signing" });
      try {
        const prepared = await prepare();
        if (prepared.signer !== wallet.address) throw new Error(`This transaction must be signed by ${prepared.signer}, but the connected wallet is ${wallet.address}.`);
        const done = await api.signAndSubmit(prepared, wallet.signBytes, { onUpdate: (t) => setTx({ label, state: t.state, signature: t.signature }) });
        const err = done.error as { program?: { name?: string } } | null;
        setTx({ label, state: done.state, signature: done.signature, error: done.state === "failed" ? (err?.program?.name ?? "Transaction failed on-chain.") : undefined });
        await refresh();
        return done;
      } catch (e) {
        setTx({ label, state: "error", error: errText(e) });
        return null;
      }
    },
    [api, wallet, refresh],
  );

  const emergencyStop = useCallback(
    async (agent: Agent) => {
      try {
        const res = await api.emergencyStop(agent.id, "pause");
        await refresh();
        const pending = res.onchain.filter((o) => o.adminTransaction);
        for (const row of pending) await runOwnerTx(`On-chain pause (${row.vaultLabel})`, async () => row.adminTransaction!);
        return `API access suspended for ${agent.name} (in force now).${pending.length ? ` ${pending.length} on-chain pause(s) sent to your wallet.` : ""}${res.warnings.length ? ` ${res.warnings.join(" ")}` : ""}`;
      } catch (e) {
        setTx({ label: "Emergency stop", state: "error", error: errText(e) });
        return null;
      }
    },
    [api, refresh, runOwnerTx],
  );

  const primary = useMemo(() => {
    const order = { active: 0, paused: 1, revoked: 2 } as const;
    const sorted = [...data.policies].sort((a, b) => order[a.onChain?.status ?? "revoked"] - order[b.onChain?.status ?? "revoked"]);
    const policy = sorted[0];
    if (!policy) return null;
    return { policy, vault: data.vaults.find((v) => v.id === policy.vaultId), agent: data.agents.find((a) => a.id === policy.agentId) };
  }, [data.policies, data.vaults, data.agents]);

  const value = useMemo(
    () => ({ data, loading, error, refresh, runOwnerTx, tx, setTx, demoAgents, setDemoAgents, primary, emergencyStop }),
    [data, loading, error, refresh, runOwnerTx, tx, demoAgents, primary, emergencyStop],
  );
  return <C.Provider value={value}>{children}</C.Provider>;
}

export function useLiveData() {
  const c = useContext(C);
  if (!c) throw new Error("useLiveData must be used inside LiveDataProvider");
  return c;
}

export function TxBanner() {
  const { tx, setTx } = useLiveData();
  if (!tx) return null;
  const tone =
    tx.state === "confirmed" ? "bg-ok-dim text-ok" : tx.state === "failed" || tx.state === "error" || tx.state === "expired" ? "bg-bad-dim text-bad" : "bg-raised text-fg";
  const text: Record<TxStatus["state"], string> = {
    signing: "Waiting for your wallet…",
    prepared: "Prepared, waiting for signature",
    submitted: "Submitted, waiting for the chain (not in force yet)",
    unknown: "Checking the chain…",
    confirmed: "Confirmed on-chain. In force.",
    failed: "Failed on-chain. Not applied.",
    expired: "Expired before landing. Not applied. Try again.",
    error: "Not sent",
  };
  return (
    <div role="status" className={cx("mb-6 flex flex-wrap items-center gap-3 rounded-xl px-4 py-3 text-sm", tone)}>
      {["signing", "submitted", "unknown", "prepared"].includes(tx.state) && <Loader2 className="size-4 animate-spin" />}
      <span className="font-medium">{tx.label}:</span>
      <span>{text[tx.state]}</span>
      {tx.error && <span className="font-mono text-xs">{tx.error}</span>}
      {tx.signature && (
        <a className="inline-flex items-center gap-1 underline" href={explorerTx(tx.signature)} target="_blank" rel="noreferrer">
          Explorer <ExternalLink className="size-3" />
        </a>
      )}
      <button className="ml-auto text-xs underline" onClick={() => setTx(null)}>
        Dismiss
      </button>
    </div>
  );
}

/** UTC midnight of today: the program's daily window starts here. */
export function utcDayStart(now = Date.now()) {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

export const isPaid = (p: Payment) => p.status === "confirmed";
export const isBlocked = (p: Payment) => p.status === "blocked" || p.status === "failed";
