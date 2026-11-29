import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Bot, ExternalLink, Loader2, LogOut, Plus, Power, RefreshCw, Send, ShieldAlert, Wallet } from "lucide-react";
import { Address, Button, Empty, Field, Input, Select, cx } from "../components/ui";
import { PageHeader } from "../layouts/ConsoleLayout";
import { ago } from "../lib/format";
import {
  API_BASE,
  ApiError,
  CLUSTER,
  DEFAULT_MINT,
  explorerAddress,
  explorerTx,
  formatUnits,
  parseUnits,
  type ActivityItem,
  type AdminTransaction,
  type Agent,
  type Incident,
  type Organization,
  type Payment,
  type Policy,
  type Vault,
} from "../live/api";
import { agentPay, generateAgentKey, getSolBalance, requestAirdrop, type AgentPayment, type DemoAgentKey } from "../live/agent";
import { useLive } from "../live/session";
import { detectWallets } from "../live/wallet";

const RPC_URL: string =
  (import.meta as { env?: Record<string, string | undefined> }).env?.VITE_FUSE_RPC_URL ?? (CLUSTER === "localnet" ? "http://127.0.0.1:8899" : `https://api.${CLUSTER}.solana.com`);

function errText(e: unknown): string {
  if (e instanceof ApiError) return `${e.code}: ${e.message}${e.requestId ? ` (request ${e.requestId})` : ""}`;
  if (e instanceof Error) return e.message;
  return String(e);
}

/** Signing status shown while an owner transaction is in flight. */
interface TxStatus {
  label: string;
  state: "signing" | AdminTransaction["state"] | "error";
  signature?: string | null;
  error?: string;
}

export function Live() {
  const { signedIn } = useLive();
  return (
    <div className="flex flex-col gap-8">
      <PageHeader
        eyebrow={`Live · ${CLUSTER}`}
        title="Live vault"
        body="Real wallet, real Fuse API, real Solana program. Every owner change is signed by your wallet and only shown as in force once the chain confirms it."
      />
      {signedIn ? <LiveConsole /> : <SignIn />}
    </div>
  );
}

function SignIn() {
  const { signIn, api } = useLive();
  const [wallets] = useState(detectWallets);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [apiUp, setApiUp] = useState<boolean | null>(null);

  useEffect(() => {
    api.health().then(() => setApiUp(true), () => setApiUp(false));
  }, [api]);

  return (
    <section className="max-w-xl rounded-card border border-line bg-surface p-6">
      <h2 className="text-base font-semibold">Connect a wallet</h2>
      <p className="mt-1 text-sm text-muted">
        Fuse asks your wallet to sign a sign-in message. It never asks for a private key or seed phrase. Switch your wallet to {CLUSTER}.
      </p>
      <p className="mt-3 flex items-center gap-2 text-xs text-muted">
        <span className={cx("size-2 rounded-full", apiUp ? "bg-ok" : apiUp === false ? "bg-bad" : "bg-fuse")} />
        {apiUp ? "Fuse API reachable" : apiUp === false ? `Fuse API unreachable at ${API_BASE || "this origin"}. Start it with npm run dev in backend/.` : "Checking Fuse API…"}
      </p>
      <ul className="mt-5 flex flex-col gap-2">
        {wallets.length === 0 && (
          <li className="rounded-xl border border-dashed border-line-strong px-4 py-6 text-center text-sm text-muted">
            No Solana wallet extension found. Install{" "}
            <a className="underline" href="https://phantom.com" target="_blank" rel="noreferrer">
              Phantom
            </a>{" "}
            or Solflare, then reload. To try Fuse without a wallet, use the Simulator.
          </li>
        )}
        {wallets.map((w) => (
          <li key={w.name}>
            <button
              disabled={busy !== null}
              onClick={async () => {
                setBusy(w.name);
                setError(null);
                try {
                  await signIn(w);
                } catch (e) {
                  setError(errText(e));
                } finally {
                  setBusy(null);
                }
              }}
              className="flex h-12 w-full items-center gap-3 rounded-xl border border-line px-4 text-left text-sm hover:border-line-strong hover:bg-raised disabled:opacity-50"
            >
              {busy === w.name ? <Loader2 className="size-4 animate-spin" /> : <Wallet className="size-4 text-fuse-ink" />}
              <span className="flex-1 font-medium">{w.name}</span>
              <span className="text-xs text-faint">{busy === w.name ? "Approve in wallet…" : "Sign in"}</span>
            </button>
          </li>
        ))}
      </ul>
      {error && <p className="mt-4 rounded-lg bg-bad-dim px-3 py-2 text-sm text-bad">{error}</p>}
    </section>
  );
}

interface Data {
  orgs: Organization[];
  overview: Record<string, any> | null;
  vaults: Vault[];
  balances: Record<string, string | null>;
  policies: Policy[];
  agents: Agent[];
  payments: Payment[];
  incidents: Incident[];
}

const EMPTY: Data = { orgs: [], overview: null, vaults: [], balances: {}, policies: [], agents: [], payments: [], incidents: [] };

function LiveConsole() {
  const { api, wallet, orgId, setOrgId, signOut } = useLive();
  const [data, setData] = useState<Data>(EMPTY);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tx, setTx] = useState<TxStatus | null>(null);
  const [demoAgents, setDemoAgents] = useState<Record<string, { key: DemoAgentKey; apiKey: string }>>({});

  const refresh = useCallback(async () => {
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
  }, [api, orgId, setOrgId, signOut]);

  useEffect(() => {
    refresh();
    const t = setInterval(refresh, 6000);
    return () => clearInterval(t);
  }, [refresh]);

  /** Signs a prepared owner transaction with the connected wallet and tracks it to a final state. */
  const runOwnerTx = useCallback(
    async (label: string, prepare: () => Promise<AdminTransaction>) => {
      if (!wallet) {
        setTx({ label, state: "error", error: "Reconnect your wallet to sign. Sign out and sign in again." });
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

  if (loading) return <p className="flex items-center gap-2 text-sm text-muted"><Loader2 className="size-4 animate-spin" /> Loading your organization…</p>;

  const ov = data.overview;
  const chainUp = ov?.chain?.available;

  return (
    <div className="flex flex-col gap-8">
      <div className="flex flex-wrap items-center gap-x-6 gap-y-3 border-y border-line py-3 text-sm">
        <span className="inline-flex items-center gap-2">
          <span className="size-2 rounded-full bg-ok" /> {wallet ? wallet.name : "Session"} {wallet && <Address value={wallet.address} />}
        </span>
        {data.orgs.length > 0 && (
          <label className="inline-flex items-center gap-2 text-muted">
            Organization
            <Select value={orgId ?? ""} onChange={(e) => setOrgId(e.target.value)} className="h-9 w-48">
              {data.orgs.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.name}
                </option>
              ))}
            </Select>
          </label>
        )}
        <span className="inline-flex items-center gap-2 text-muted">
          <span className={cx("size-2 rounded-full", chainUp ? "bg-ok" : "bg-bad")} /> {chainUp ? `Chain ${CLUSTER} · slot ${ov?.chain?.slot}` : "Chain unavailable"}
        </span>
        <span className="ml-auto flex gap-2">
          <Button size="sm" variant="ghost" onClick={refresh}>
            <RefreshCw className="size-3.5" /> Refresh
          </Button>
          <Button size="sm" variant="ghost" onClick={signOut}>
            <LogOut className="size-3.5" /> Sign out
          </Button>
        </span>
      </div>

      {error && <p className="rounded-lg bg-bad-dim px-3 py-2 text-sm text-bad">{error}</p>}
      {tx && <TxBanner tx={tx} onClose={() => setTx(null)} />}

      {!orgId ? (
        <CreateOrg onCreated={async (id) => { setOrgId(id); await refresh(); }} />
      ) : (
        <>
          <Stats data={data} />
          <Vaults data={data} runOwnerTx={runOwnerTx} />
          <Agents data={data} runOwnerTx={runOwnerTx} demoAgents={demoAgents} setDemoAgents={setDemoAgents} refresh={refresh} />
          <AgentPaymentPanel data={data} demoAgents={demoAgents} refresh={refresh} />
          <Payments payments={data.payments} />
          <Incidents incidents={data.incidents} refresh={refresh} />
          <ActivityFeed orgId={orgId} />
        </>
      )}
    </div>
  );
}

function TxBanner({ tx, onClose }: { tx: TxStatus; onClose: () => void }) {
  const tone = tx.state === "confirmed" ? "bg-ok-dim text-ok" : tx.state === "failed" || tx.state === "error" || tx.state === "expired" ? "bg-bad-dim text-bad" : "bg-raised text-fg";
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
    <div role="status" className={cx("flex flex-wrap items-center gap-3 rounded-xl px-4 py-3 text-sm", tone)}>
      {["signing", "submitted", "unknown", "prepared"].includes(tx.state) && <Loader2 className="size-4 animate-spin" />}
      <span className="font-medium">{tx.label}:</span>
      <span>{text[tx.state]}</span>
      {tx.error && <span className="font-mono text-xs">{tx.error}</span>}
      {tx.signature && (
        <a className="inline-flex items-center gap-1 underline" href={explorerTx(tx.signature)} target="_blank" rel="noreferrer">
          Explorer <ExternalLink className="size-3" />
        </a>
      )}
      <button className="ml-auto text-xs underline" onClick={onClose}>
        Dismiss
      </button>
    </div>
  );
}

function Section({ title, body, action, children }: { title: string; body?: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="rounded-card border border-line bg-surface">
      <header className="flex flex-wrap items-end justify-between gap-3 border-b border-line px-5 py-4">
        <div>
          <h2 className="text-base font-semibold">{title}</h2>
          {body && <p className="mt-0.5 text-sm text-muted">{body}</p>}
        </div>
        {action}
      </header>
      <div className="p-5">{children}</div>
    </section>
  );
}

function CreateOrg({ onCreated }: { onCreated: (id: string) => void }) {
  const { api } = useLive();
  const [name, setName] = useState("My agents");
  const [error, setError] = useState<string | null>(null);
  return (
    <Section title="Create an organization" body="Vaults, agents and incidents belong to an organization. You are its owner.">
      <form
        className="flex flex-wrap items-end gap-3"
        onSubmit={async (e) => {
          e.preventDefault();
          try {
            const org = await api.createOrganization(name);
            onCreated(org.id);
          } catch (err) {
            setError(errText(err));
          }
        }}
      >
        <Field label="Name">
          <Input value={name} onChange={(e) => setName(e.target.value)} required maxLength={100} />
        </Field>
        <Button variant="primary" type="submit">
          <Plus className="size-4" /> Create
        </Button>
      </form>
      {error && <p className="mt-3 text-sm text-bad">{error}</p>}
    </Section>
  );
}

function Stats({ data }: { data: Data }) {
  const ov = data.overview;
  const pay = (ov?.paymentsByMint ?? []) as { mint: string; confirmedCount: number; confirmedVolumeBaseUnits: string; blockedCount: number; blockedRequestedVolumeBaseUnits: string }[];
  const bal = (ov?.balancesByMint ?? []) as { mint: string; availableBaseUnits: string | null }[];
  const open = data.incidents.filter((i) => i.status !== "resolved").length;
  const items: [string, string, string?][] = [
    ["Vault balance", bal.map((b) => formatUnits(b.availableBaseUnits)).join(" · ") || "0.00", bal[0] ? short(bal[0].mint) : undefined],
    ["Confirmed payments", String(pay.reduce((s, p) => s + p.confirmedCount, 0)), pay.map((p) => formatUnits(p.confirmedVolumeBaseUnits)).join(" · ") || undefined],
    ["Blocked requests", String(pay.reduce((s, p) => s + p.blockedCount, 0)), pay.length ? `${pay.map((p) => formatUnits(p.blockedRequestedVolumeBaseUnits)).join(" · ")} requested` : undefined],
    ["Open incidents", String(open)],
  ];
  return (
    <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
      {items.map(([k, v, sub]) => (
        <div key={k} className="rounded-card border border-line bg-surface px-5 py-4">
          <p className="text-sm text-muted">{k}</p>
          <p className="mt-1 font-display text-2xl font-semibold tabular-nums">{v}</p>
          {sub && <p className="mt-0.5 truncate font-mono text-xs text-faint">{sub}</p>}
        </div>
      ))}
    </div>
  );
}

const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;

type RunOwnerTx = (label: string, prepare: () => Promise<AdminTransaction>) => Promise<AdminTransaction | null>;

function Vaults({ data, runOwnerTx }: { data: Data; runOwnerTx: RunOwnerTx }) {
  const { api, wallet, orgId } = useLive();
  const [label, setLabel] = useState("Agent budget");
  const [mint, setMint] = useState(DEFAULT_MINT);
  const [amounts, setAmounts] = useState<Record<string, string>>({});

  async function create(e: FormEvent) {
    e.preventDefault();
    if (!orgId || !wallet) return;
    await runOwnerTx("Create vault", async () => (await api.createVault({ organizationId: orgId, label, mint, ownerWallet: wallet.address })).adminTransaction);
  }

  return (
    <Section title="Vaults" body="Funds sit in a program-owned account. Only your wallet can deposit, withdraw, pause or delegate.">
      {data.vaults.length > 0 && (
        <ul className="mb-6 divide-y divide-line border-y border-line">
          {data.vaults.map((v) => {
            const paused = v.statusCache === "paused";
            const amt = amounts[v.id] ?? "10";
            const withAmount = (fn: (units: string) => Promise<AdminTransaction>) => () => {
              let units: string;
              try {
                units = parseUnits(amt);
              } catch (err) {
                return Promise.reject(err);
              }
              return fn(units);
            };
            return (
              <li key={v.id} className="flex flex-wrap items-center gap-x-6 gap-y-3 py-4">
                <div className="min-w-48 flex-1">
                  <p className="font-medium">{v.label}</p>
                  <p className="flex flex-wrap items-center gap-2 text-xs text-muted">
                    <a className="underline" href={explorerAddress(v.address)} target="_blank" rel="noreferrer">
                      {short(v.address)}
                    </a>
                    · mint {short(v.mint)} ·{" "}
                    <span className={cx(v.onchainState !== "active" ? "text-hold" : paused ? "text-bad" : "text-ok")}>{v.onchainState !== "active" ? v.onchainState : paused ? "paused" : "active"}</span>
                  </p>
                </div>
                <p className="font-mono text-lg tabular-nums">{formatUnits(data.balances[v.id] ?? null)}</p>
                {v.onchainState === "active" && (
                  <div className="flex flex-wrap items-center gap-2">
                    <Input aria-label="Amount" className="h-8 w-24" inputMode="decimal" value={amt} onChange={(e) => setAmounts({ ...amounts, [v.id]: e.target.value })} />
                    <Button size="sm" onClick={() => runOwnerTx(`Deposit ${amt}`, withAmount((u) => api.prepareDeposit(v.id, u)))}>
                      Deposit
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => runOwnerTx(`Withdraw ${amt}`, withAmount((u) => api.prepareWithdraw(v.id, u)))}>
                      Withdraw
                    </Button>
                    <Button size="sm" variant={paused ? "secondary" : "ghost"} onClick={() => runOwnerTx(paused ? "Resume vault" : "Pause vault", () => api.prepareVaultPause(v.id, !paused))}>
                      {paused ? "Resume" : "Pause"}
                    </Button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <form onSubmit={create} className="grid grid-cols-1 items-end gap-3 sm:grid-cols-[1fr_2fr_auto]">
        <Field label="Label">
          <Input value={label} onChange={(e) => setLabel(e.target.value)} required maxLength={100} />
        </Field>
        <Field label="Token mint" hint="Default is the FUSE-DEV devnet token. You need a balance of this token to deposit.">
          <Input value={mint} onChange={(e) => setMint(e.target.value.trim())} required className="font-mono text-xs" />
        </Field>
        <Button variant="primary" type="submit" disabled={!wallet}>
          <Plus className="size-4" /> Create vault
        </Button>
      </form>
    </Section>
  );
}

function Agents({
  data,
  runOwnerTx,
  demoAgents,
  setDemoAgents,
  refresh,
}: {
  data: Data;
  runOwnerTx: RunOwnerTx;
  demoAgents: Record<string, { key: DemoAgentKey; apiKey: string }>;
  setDemoAgents: (d: Record<string, { key: DemoAgentKey; apiKey: string }>) => void;
  refresh: () => Promise<void>;
}) {
  const { api, orgId } = useLive();
  const [name, setName] = useState("research-agent");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stopNote, setStopNote] = useState<string | null>(null);
  const activeVaults = data.vaults.filter((v) => v.onchainState === "active");
  const [form, setForm] = useState({ agentId: "", vaultId: "", perTx: "10", daily: "25", lifetime: "100", allowlist: "" });

  async function createDemoAgent(e: FormEvent) {
    e.preventDefault();
    if (!orgId) return;
    setBusy(true);
    setError(null);
    try {
      const agent = await api.createAgent(orgId, name, "Demo agent with an in-browser key");
      const key = await generateAgentKey();
      await api.bindSigner(agent.id, key.address, key.sign);
      const issued = await api.issueApiKey(agent.id, "dashboard-demo");
      setDemoAgents({ ...demoAgents, [agent.id]: { key, apiKey: issued.secret } });
      setForm((f) => ({ ...f, agentId: agent.id }));
      await refresh();
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  }

  async function delegate(e: FormEvent) {
    e.preventDefault();
    setError(null);
    const vaultId = form.vaultId || activeVaults[0]?.id;
    const agentId = form.agentId || data.agents.find((a) => a.publicKey)?.id;
    if (!vaultId || !agentId) return setError("Create a vault and an agent with a bound signer first.");
    let body;
    try {
      body = {
        agentId,
        maxPerPayment: parseUnits(form.perTx),
        dailyLimit: parseUnits(form.daily),
        lifetimeLimit: parseUnits(form.lifetime),
        recipientMode: "allowlist" as const,
        allowlist: form.allowlist.split(/[\s,]+/).filter(Boolean),
      };
    } catch (err) {
      return setError(errText(err));
    }
    if (body.allowlist.length === 0) return setError("Add at least one approved recipient wallet.");
    await runOwnerTx("Delegate agent", async () => (await api.prepareDelegation(vaultId, body)).adminTransaction);
  }

  async function emergencyStop(agent: Agent) {
    setStopNote(null);
    try {
      const res = await api.emergencyStop(agent.id, "pause");
      setStopNote(`API access suspended for ${agent.name} (in force now). ${res.onchain.filter((o) => o.adminTransaction).length} on-chain pause(s) awaiting your signature.${res.warnings.length ? ` ${res.warnings.join(" ")}` : ""}`);
      await refresh();
      for (const row of res.onchain) {
        if (row.adminTransaction) await runOwnerTx(`On-chain pause (${row.vaultLabel})`, async () => row.adminTransaction!);
      }
    } catch (err) {
      setError(errText(err));
    }
  }

  return (
    <Section title="Agents and policies" body="Each agent gets a revocable policy enforced by the program: per-payment, daily and lifetime limits plus a recipient allowlist.">
      {data.agents.length === 0 ? (
        <p className="mb-6 text-sm text-muted">No agents yet.</p>
      ) : (
        <ul className="mb-6 flex flex-col gap-3">
          {data.agents.map((a) => {
            const pols = data.policies.filter((p) => p.agentId === a.id);
            const suspended = a.status !== "active";
            return (
              <li key={a.id} className="rounded-xl border border-line p-4">
                <div className="flex flex-wrap items-center gap-3">
                  <Bot className="size-4 text-muted" />
                  <span className="font-medium">{a.name}</span>
                  {demoAgents[a.id] && <span className="rounded-full bg-raised px-2 py-0.5 text-xs text-muted">demo key in this tab</span>}
                  <span className={cx("text-xs", suspended ? "text-bad" : "text-ok")}>{suspended ? "API access suspended" : "API access active"}</span>
                  <span className="text-xs text-faint">{a.publicKey ? `signer ${short(a.publicKey)}` : "no signer bound"}</span>
                  <span className="ml-auto flex gap-2">
                    {suspended ? (
                      <Button size="sm" onClick={async () => { await api.setAgentStatus(a.id, "active").catch((e) => setError(errText(e))); await refresh(); }}>
                        Restore API access
                      </Button>
                    ) : (
                      <Button size="sm" variant="danger" onClick={() => emergencyStop(a)}>
                        <Power className="size-3.5" /> Emergency stop
                      </Button>
                    )}
                  </span>
                </div>
                {pols.map((p) => {
                  const oc = p.onChain;
                  const status = oc?.status ?? p.onchainState;
                  return (
                    <div key={p.id} className="mt-3 grid grid-cols-2 gap-x-6 gap-y-1 border-t border-line pt-3 text-sm sm:grid-cols-4">
                      <span className="text-muted">
                        On-chain: <span className={cx(status === "active" ? "text-ok" : "text-bad")}>{status}</span>
                      </span>
                      <span className="text-muted">
                        Per payment <span className="font-mono text-fg">{formatUnits(oc?.maxPerPayment)}</span>
                      </span>
                      <span className="text-muted">
                        Today <span className="font-mono text-fg">{formatUnits(oc?.spentInDay)}</span> / {formatUnits(oc?.dailyLimit)}
                      </span>
                      <span className="text-muted">
                        Lifetime <span className="font-mono text-fg">{formatUnits(oc?.lifetimeSpent)}</span> / {formatUnits(oc?.lifetimeLimit)}
                      </span>
                      <span className="col-span-full text-xs text-faint">Allowlist: {oc?.allowlist.map(short).join(", ") || "—"}</span>
                      {status !== "revoked" && oc && (
                        <span className="col-span-full mt-1 flex gap-2">
                          {status === "active" ? (
                            <Button size="sm" variant="ghost" onClick={() => runOwnerTx("Pause agent on-chain", () => api.preparePolicyAction(p.id, "pause"))}>
                              Pause on-chain
                            </Button>
                          ) : (
                            <Button size="sm" variant="ghost" onClick={() => runOwnerTx("Resume agent on-chain", () => api.preparePolicyAction(p.id, "resume"))}>
                              Resume on-chain
                            </Button>
                          )}
                          <Button size="sm" variant="ghost" className="text-bad" onClick={() => runOwnerTx("Revoke agent (permanent)", () => api.preparePolicyAction(p.id, "revoke"))}>
                            Revoke permanently
                          </Button>
                        </span>
                      )}
                    </div>
                  );
                })}
              </li>
            );
          })}
        </ul>
      )}
      {stopNote && <p className="mb-4 rounded-lg bg-hold-dim px-3 py-2 text-sm text-hold">{stopNote}</p>}

      <div className="grid grid-cols-1 gap-8 lg:grid-cols-2">
        <form onSubmit={createDemoAgent} className="flex flex-col gap-3">
          <h3 className="text-sm font-semibold">Add a demo agent</h3>
          <p className="text-xs text-muted">
            Generates the agent's signing key in this tab (memory only, {CLUSTER} only), proves possession to Fuse and issues an API key. In production the agent key and API key stay with the agent.
          </p>
          <Field label="Agent name">
            <Input value={name} onChange={(e) => setName(e.target.value)} required maxLength={100} />
          </Field>
          <Button type="submit" disabled={busy} className="w-fit">
            {busy ? <Loader2 className="size-4 animate-spin" /> : <Plus className="size-4" />} Create agent
          </Button>
        </form>

        <form onSubmit={delegate} className="grid grid-cols-2 gap-3">
          <h3 className="col-span-2 text-sm font-semibold">Delegate an agent to a vault</h3>
          <Field label="Agent">
            <Select value={form.agentId} onChange={(e) => setForm({ ...form, agentId: e.target.value })}>
              <option value="">Choose…</option>
              {data.agents.filter((a) => a.publicKey).map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Vault">
            <Select value={form.vaultId} onChange={(e) => setForm({ ...form, vaultId: e.target.value })}>
              <option value="">Choose…</option>
              {activeVaults.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.label}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Per payment">
            <Input inputMode="decimal" value={form.perTx} onChange={(e) => setForm({ ...form, perTx: e.target.value })} />
          </Field>
          <Field label="Daily (UTC day)">
            <Input inputMode="decimal" value={form.daily} onChange={(e) => setForm({ ...form, daily: e.target.value })} />
          </Field>
          <Field label="Lifetime">
            <Input inputMode="decimal" value={form.lifetime} onChange={(e) => setForm({ ...form, lifetime: e.target.value })} />
          </Field>
          <Field label="Approved recipients" hint="Wallet addresses, up to 10, comma separated.">
            <Input value={form.allowlist} onChange={(e) => setForm({ ...form, allowlist: e.target.value })} className="font-mono text-xs" />
          </Field>
          <Button type="submit" variant="primary" className="col-span-2 w-fit">
            Sign delegation
          </Button>
        </form>
      </div>
      {error && <p className="mt-4 rounded-lg bg-bad-dim px-3 py-2 text-sm text-bad">{error}</p>}
    </Section>
  );
}

function AgentPaymentPanel({ data, demoAgents, refresh }: { data: Data; demoAgents: Record<string, { key: DemoAgentKey; apiKey: string }>; refresh: () => Promise<void> }) {
  const ids = Object.keys(demoAgents).filter((id) => data.policies.some((p) => p.agentId === id));
  const [agentId, setAgentId] = useState("");
  const [recipient, setRecipient] = useState("");
  const [amount, setAmount] = useState("5");
  const [purpose, setPurpose] = useState("Dataset purchase");
  const [result, setResult] = useState<AgentPayment | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [sol, setSol] = useState<number | null>(null);
  const id = agentId || ids[0] || "";
  const demo = demoAgents[id];
  const policy = data.policies.find((p) => p.agentId === id);
  const vault = data.vaults.find((v) => v.id === policy?.vaultId);

  useEffect(() => {
    if (demo) getSolBalance(RPC_URL, demo.key.address).then(setSol, () => setSol(null));
  }, [demo, result]);

  if (ids.length === 0) return null;

  return (
    <Section title="Act as the agent" body="Send a payment request as the demo agent. Fuse checks it, the agent key signs the exact prepared transaction, and the program has the final word.">
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <form
          className="grid grid-cols-2 gap-3"
          onSubmit={async (e) => {
            e.preventDefault();
            if (!demo || !policy || !vault) return;
            setBusy(true);
            setError(null);
            setResult(null);
            try {
              const r = await agentPay(API_BASE, demo.apiKey, demo.key, {
                vaultId: vault.id,
                mint: vault.mint,
                recipient: recipient.trim(),
                amount: parseUnits(amount),
                purpose,
                idempotencyKey: crypto.randomUUID(),
              }, setResult);
              setResult(r);
              await refresh();
            } catch (err) {
              setError(errText(err));
            } finally {
              setBusy(false);
            }
          }}
        >
          <Field label="Agent">
            <Select value={id} onChange={(e) => setAgentId(e.target.value)}>
              {ids.map((x) => (
                <option key={x} value={x}>
                  {data.agents.find((a) => a.id === x)?.name ?? x}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Amount">
            <Input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
          </Field>
          <Field label="Recipient wallet" hint={policy?.onChain?.allowlist.length ? `Approved: ${policy.onChain.allowlist.map(short).join(", ")}` : undefined}>
            <Input value={recipient} onChange={(e) => setRecipient(e.target.value)} required className="font-mono text-xs" placeholder={policy?.onChain?.allowlist[0]} />
          </Field>
          <Field label="Purpose">
            <Input value={purpose} onChange={(e) => setPurpose(e.target.value)} maxLength={200} />
          </Field>
          <div className="col-span-2 flex flex-wrap items-center gap-3">
            <Button type="submit" variant="primary" disabled={busy}>
              {busy ? <Loader2 className="size-4 animate-spin" /> : <Send className="size-4" />} Request payment
            </Button>
            {demo && (
              <span className="text-xs text-muted">
                Agent key {short(demo.key.address)} · {sol === null ? "…" : `${sol.toFixed(3)} SOL`}
                {sol !== null && sol < 0.003 && (
                  <button type="button" className="ml-2 underline" onClick={() => requestAirdrop(RPC_URL, demo.key.address).then(() => setTimeout(() => getSolBalance(RPC_URL, demo.key.address).then(setSol), 2000), (e) => setError(errText(e)))}>
                    Airdrop SOL for fees
                  </button>
                )}
              </span>
            )}
          </div>
        </form>
        <div>
          {error && <p className="rounded-lg bg-bad-dim px-3 py-2 text-sm text-bad">{error}</p>}
          {result ? <PaymentResult p={result} /> : !error && <p className="rounded-xl border border-dashed border-line-strong px-4 py-8 text-center text-sm text-muted">The decision appears here.</p>}
        </div>
      </div>
    </Section>
  );
}

function PaymentResult({ p }: { p: AgentPayment }) {
  const tone = p.status === "confirmed" ? "border-ok" : p.status === "blocked" || p.status === "failed" ? "border-bad" : "border-line";
  return (
    <div className={cx("rounded-xl border p-4 text-sm", tone)}>
      <p className="flex items-center justify-between">
        <span className="font-mono">{formatUnits(p.amount)} → {short(p.recipient)}</span>
        <StatusPill status={p.status} />
      </p>
      <p className="mt-1 text-xs text-muted">State {p.state}</p>
      {p.reason && (
        <p className="mt-2 flex flex-wrap items-center gap-2 text-sm">
          <ShieldAlert className="size-4 text-bad" />
          <span className="font-mono text-bad">{p.reason.code}</span>
          <span className={cx("rounded-full px-2 py-0.5 text-xs", p.reason.guaranteed ? "bg-bad-dim text-bad" : "bg-hold-dim text-hold")}>
            {p.reason.guaranteed ? "Guaranteed: the program rejects this" : "Fuse backend decision"}
          </span>
          <span className="w-full text-muted">{p.reason.message}</span>
        </p>
      )}
      {p.confirmedSignature && (
        <a className="mt-2 inline-flex items-center gap-1 text-xs underline" href={explorerTx(p.confirmedSignature)} target="_blank" rel="noreferrer">
          View on Explorer <ExternalLink className="size-3" />
        </a>
      )}
    </div>
  );
}

function StatusPill({ status }: { status: string }) {
  const cls =
    status === "confirmed" ? "bg-ok text-surface" : status === "blocked" || status === "failed" ? "bg-bad text-on-bad" : status === "unknown" ? "bg-hold text-surface" : "bg-raised text-muted";
  return <span className={cx("rounded-full px-2.5 py-0.5 text-xs font-medium", cls)}>{status}</span>;
}

function Payments({ payments }: { payments: Payment[] }) {
  return (
    <Section title="Payments" body="Paid only when confirmed on-chain. Blocked totals are requested volume, not money saved.">
      {payments.length === 0 ? (
        <Empty icon={<Send className="size-6" />} title="No payments yet" body="Agent payment requests and their decisions appear here." />
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[640px] text-left text-sm">
            <thead className="text-xs text-muted">
              <tr>
                <th className="py-2 font-medium">When</th>
                <th className="py-2 font-medium">Amount</th>
                <th className="py-2 font-medium">Recipient</th>
                <th className="py-2 font-medium">Purpose</th>
                <th className="py-2 font-medium">Status</th>
                <th className="py-2 font-medium">Reason / tx</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {payments.map((p) => (
                <tr key={p.id}>
                  <td className="py-2 text-muted">{ago(Date.parse(p.createdAt))}</td>
                  <td className="py-2 font-mono tabular-nums">{formatUnits(p.amount)}</td>
                  <td className="py-2 font-mono text-xs">{short(p.recipient)}</td>
                  <td className="max-w-48 truncate py-2 text-muted">{p.purpose}</td>
                  <td className="py-2">
                    <StatusPill status={p.status} />
                  </td>
                  <td className="py-2 font-mono text-xs">
                    {p.confirmedSignature ? (
                      <a className="underline" href={explorerTx(p.confirmedSignature)} target="_blank" rel="noreferrer">
                        {short(p.confirmedSignature)}
                      </a>
                    ) : (
                      <span className={p.reason?.guaranteed ? "text-bad" : "text-hold"}>{p.reason?.code ?? "—"}</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Section>
  );
}

const ORIGIN_LABEL: Record<string, string> = {
  simulated_demonstration: "Demo content",
  onchain_failure: "Observed on-chain",
  backend_blocked: "Blocked by Fuse (backend)",
  deterministic_violation: "Policy violation (on-chain rule)",
  ai_flagged: "Flagged, not blocked",
};

function Incidents({ incidents, refresh }: { incidents: Incident[]; refresh: () => Promise<void> }) {
  const { api } = useLive();
  return (
    <Section title="Security incidents" body="Opened automatically when a request breaks a rule or looks like an attack.">
      {incidents.length === 0 ? (
        <Empty icon={<ShieldAlert className="size-6" />} title="No incidents" body="Blocked or suspicious requests open an incident here." />
      ) : (
        <ul className="divide-y divide-line">
          {incidents.map((i) => (
            <li key={i.id} className="flex flex-wrap items-center gap-3 py-3 text-sm">
              <span className={cx("rounded-full px-2 py-0.5 text-xs font-medium", i.severity === "critical" || i.severity === "high" ? "bg-bad-dim text-bad" : "bg-hold-dim text-hold")}>{i.severity}</span>
              <span className="min-w-0 flex-1">
                <span className="block truncate">{i.title}</span>
                <span className="text-xs text-muted">
                  {ORIGIN_LABEL[i.origin] ?? i.origin} · {i.occurrenceCount}× · {ago(Date.parse(i.lastSeenAt))}
                </span>
              </span>
              <span className="text-xs text-muted">{i.status}</span>
              {i.status === "open" && (
                <Button size="sm" variant="ghost" onClick={async () => { await api.acknowledgeIncident(i.id).catch(() => undefined); await refresh(); }}>
                  Acknowledge
                </Button>
              )}
              {i.status !== "resolved" && (
                <Button size="sm" variant="ghost" onClick={async () => { await api.resolveIncident(i.id).catch(() => undefined); await refresh(); }}>
                  Resolve
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

function ActivityFeed({ orgId }: { orgId: string }) {
  const { api } = useLive();
  const [items, setItems] = useState<ActivityItem[]>([]);
  const cursor = useRef<string | null>(null);

  useEffect(() => {
    let stop = false;
    cursor.current = null;
    setItems([]);
    async function tick() {
      try {
        let more = true;
        while (more && !stop) {
          const page = await api.activity(orgId, cursor.current ?? undefined);
          if (page.data.length) setItems((cur) => {
            const seen = new Set(cur.map((x) => x.id));
            return [...cur, ...page.data.filter((x) => !seen.has(x.id))].slice(-200);
          });
          if (page.meta.nextCursor) cursor.current = page.meta.nextCursor;
          more = Boolean(page.meta.hasMore);
        }
      } catch {
        /* keep polling */
      }
    }
    tick();
    const t = setInterval(tick, 4000);
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, [api, orgId]);

  return (
    <Section title="Activity" body="Live feed, polled every few seconds. Owner actions count only once confirmed on-chain.">
      {items.length === 0 ? (
        <p className="text-sm text-muted">No activity yet.</p>
      ) : (
        <ol className="scroll-thin max-h-96 divide-y divide-line overflow-y-auto">
          {[...items].reverse().map((a) => (
            <li key={a.id} className="flex items-center gap-3 py-2 text-sm">
              <span className={cx("size-2 shrink-0 rounded-full", a.outcome === "failure" ? "bg-bad" : a.effective ? "bg-ok" : "bg-fuse")} />
              <span className="font-mono text-xs text-muted">{a.type}</span>
              <span className="min-w-0 flex-1 truncate">{a.action}</span>
              <span className="text-xs text-faint">{a.effective === false ? "not in force" : ""}</span>
              <span className="text-xs text-faint">{ago(Date.parse(a.occurredAt))}</span>
            </li>
          ))}
        </ol>
      )}
    </Section>
  );
}
