import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowRight, Plus, Trash2 } from "lucide-react";
import { Address, Button, Input, Select, cx } from "../components/ui";
import { PageHeader } from "../layouts/ConsoleLayout";
import { short } from "../lib/format";
import { MOTION_OK, gsap, useGSAP } from "../lib/gsap";
import { NO_EXPIRY, formatUnits, parseUnits, type Payment, type Policy as PolicyT } from "../live/api";
import { isBlocked, isPaid, useLiveData, utcDayStart } from "../live/data";
import { useLive as useLiveApi } from "../live/session";
import { RequireSignIn } from "./Live";

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const MAX_ALLOWLIST = 10;

interface Draft {
  perTx: string;
  daily: string;
  lifetime: string;
  validUntil: string; // yyyy-mm-dd or "" for no expiry
  mode: "allowlist" | "unrestricted";
  allowlist: string[];
}

/** Base units → plain decimal string without trailing zeros ("10000000" → "10", "2500000" → "2.5"). */
function toDecimal(units: string, decimals = 6): string {
  const v = BigInt(units);
  const base = 10n ** BigInt(decimals);
  const frac = (v % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return frac ? `${v / base}.${frac}` : `${v / base}`;
}

function toDraft(p: PolicyT): Draft {
  const oc = p.onChain!;
  return {
    perTx: toDecimal(oc.maxPerPayment),
    daily: toDecimal(oc.dailyLimit),
    lifetime: toDecimal(oc.lifetimeLimit),
    validUntil: oc.validUntil === NO_EXPIRY ? "" : new Date(Number(oc.validUntil) * 1000).toISOString().slice(0, 10),
    mode: oc.recipientMode,
    allowlist: [...oc.allowlist],
  };
}

export function Policy() {
  return (
    <RequireSignIn>
      <PolicyInner />
    </RequireSignIn>
  );
}

function PolicyInner() {
  const { data, primary } = useLiveData();
  const live = data.policies.filter((p) => p.onChain);
  const [policyId, setPolicyId] = useState<string | null>(null);
  const policy = live.find((p) => p.id === policyId) ?? (primary?.policy.onChain ? primary.policy : live[0]);

  if (!policy?.onChain) {
    return (
      <>
        <PageHeader title="Policy" body="The program checks these rules on every payment. Delegate an agent to a vault first; its policy appears here." />
        <p className="rounded-card border border-dashed border-line-strong px-5 py-10 text-center text-sm text-muted">No on-chain policy yet. Create one under Vaults & agents.</p>
      </>
    );
  }
  return <PolicyEditor key={`${policy.id}:${policy.onChain.policyVersion}`} policy={policy} all={live} onSelect={setPolicyId} />;
}

function PolicyEditor({ policy, all, onSelect }: { policy: PolicyT; all: PolicyT[]; onSelect: (id: string) => void }) {
  const { data, runOwnerTx } = useLiveData();
  const { api } = useLiveApi();
  const oc = policy.onChain!;
  const [draft, setDraft] = useState<Draft>(() => toDraft(policy));
  const root = useRef<HTMLDivElement>(null);
  const agentName = (id: string) => data.agents.find((a) => a.id === id)?.name ?? "agent";
  const vaultLabel = (id: string) => data.vaults.find((v) => v.id === id)?.label ?? "vault";

  useEffect(() => setDraft(toDraft(policy)), [policy]);
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setDraft((d) => ({ ...d, [k]: v }));

  const parsed = useMemo(() => {
    const errors: Partial<Record<"perTx" | "daily" | "lifetime" | "validUntil" | "allowlist", string>> = {};
    const p = (s: string, key: "perTx" | "daily" | "lifetime") => {
      try {
        return BigInt(parseUnits(s));
      } catch (e) {
        errors[key] = (e as Error).message;
        return 0n;
      }
    };
    const perTx = p(draft.perTx, "perTx");
    const daily = p(draft.daily, "daily");
    const lifetime = p(draft.lifetime, "lifetime");
    if (!errors.perTx && !errors.daily && perTx > daily) errors.perTx = "Cannot exceed the daily limit.";
    if (!errors.daily && !errors.lifetime && daily > lifetime) errors.daily = "Cannot exceed the lifetime limit.";
    let validUntil: string | null = null;
    if (draft.validUntil) {
      const t = Date.parse(`${draft.validUntil}T00:00:00Z`);
      if (!Number.isFinite(t) || t <= Date.now()) errors.validUntil = "Pick a date in the future.";
      else validUntil = String(Math.floor(t / 1000));
    }
    if (draft.mode === "allowlist" && draft.allowlist.length === 0) errors.allowlist = "Add at least one recipient, or the agent cannot pay anyone.";
    if (draft.allowlist.length > MAX_ALLOWLIST) errors.allowlist = `The program allows up to ${MAX_ALLOWLIST} recipients.`;
    return { errors, perTx, daily, lifetime, validUntil };
  }, [draft]);
  const valid = Object.keys(parsed.errors).length === 0;

  const diff = useMemo(() => {
    const out: [string, string, string][] = [];
    const base = toDraft(policy);
    if (base.perTx !== draft.perTx) out.push(["Per payment", base.perTx, draft.perTx]);
    if (base.daily !== draft.daily) out.push(["Daily limit", base.daily, draft.daily]);
    if (base.lifetime !== draft.lifetime) out.push(["Lifetime limit", base.lifetime, draft.lifetime]);
    if (base.validUntil !== draft.validUntil) out.push(["Expires", base.validUntil || "never", draft.validUntil || "never"]);
    if (base.mode !== draft.mode) out.push(["Recipients", base.mode, draft.mode]);
    if (base.allowlist.join() !== draft.allowlist.join()) out.push(["Allowlist", `${base.allowlist.length}`, `${draft.allowlist.length}`]);
    return out;
  }, [policy, draft]);

  const mine = data.payments.filter((p) => p.policyId === policy.id || (p.agentId === policy.agentId && p.vaultId === policy.vaultId));
  const impact = useMemo(() => replay(mine, parsed, draft), [mine, parsed, draft]);
  const today = mine.filter((p) => Date.parse(p.createdAt) >= utcDayStart());
  const fired = (...codes: string[]) => today.filter((p) => isBlocked(p) && p.reason && codes.includes(p.reason.code)).length;

  useGSAP(
    () => {
      const mm = gsap.matchMedia();
      mm.add(MOTION_OK, () => {
        gsap.from("[data-rule]", { y: 24, opacity: 0, duration: 0.6, stagger: 0.06, ease: "expo.out", delay: 0.1 });
        gsap.from("[data-spine]", { scaleY: 0, transformOrigin: "top", duration: 1.2, ease: "power2.inOut" });
      });
    },
    { scope: root },
  );

  async function save() {
    await runOwnerTx("Update policy", () =>
      api.preparePolicyUpdate(policy.id, {
        maxPerPayment: parsed.perTx.toString(),
        dailyLimit: parsed.daily.toString(),
        lifetimeLimit: parsed.lifetime.toString(),
        validFrom: oc.validFrom,
        validUntil: parsed.validUntil,
        recipientMode: draft.mode,
        allowlist: draft.mode === "allowlist" ? draft.allowlist : [],
      }),
    );
  }

  const status = oc.status;

  return (
    <div ref={root}>
      <PageHeader
        title="Policy"
        body="The program checks these rules in this order on every payment. The first rule that fails stops the payment. Only your wallet can change them."
        action={
          all.length > 1 ? (
            <Select value={policy.id} onChange={(e) => onSelect(e.target.value)} className="w-64" aria-label="Policy">
              {all.map((p) => (
                <option key={p.id} value={p.id}>
                  {agentName(p.agentId)} · {vaultLabel(p.vaultId)}
                </option>
              ))}
            </Select>
          ) : undefined
        }
      />

      <div className="grid grid-cols-1 gap-10 xl:grid-cols-12">
        <ol className="relative flex flex-col xl:col-span-8">
          <span data-spine aria-hidden="true" className="absolute top-4 bottom-4 left-4 w-px bg-line-strong" />

          <Rule n={1} title="Agent authority is active" code={status === "revoked" ? "AgentRevoked" : "AgentPaused"} fired={fired("AGENT_PAUSED", "AGENT_REVOKED")} note="Pause stops every payment until you resume. Revoke is permanent.">
            <div className="flex flex-wrap items-center gap-3">
              <span className={cx("text-sm font-medium", status === "active" ? "text-ok" : "text-bad")}>{status === "active" ? "Active" : status === "paused" ? "Paused" : "Revoked"}</span>
              {status === "active" && (
                <Button size="sm" onClick={() => runOwnerTx("Pause agent", () => api.preparePolicyAction(policy.id, "pause"))}>
                  Pause
                </Button>
              )}
              {status === "paused" && (
                <Button size="sm" onClick={() => runOwnerTx("Resume agent", () => api.preparePolicyAction(policy.id, "resume"))}>
                  Resume
                </Button>
              )}
              {status !== "revoked" && (
                <Button size="sm" variant="ghost" className="text-bad" onClick={() => runOwnerTx("Revoke agent (permanent)", () => api.preparePolicyAction(policy.id, "revoke"))}>
                  Revoke permanently
                </Button>
              )}
            </div>
          </Rule>

          <Rule n={2} title="Inside the validity window" code="AuthorizationExpired" fired={fired("AUTHORIZATION_EXPIRED", "AUTHORIZATION_NOT_YET_VALID")} note={`Valid since ${new Date(Number(oc.validFrom) * 1000).toLocaleString()}. After the end date every payment fails.`} error={parsed.errors.validUntil}>
            <div className="flex flex-wrap items-center gap-3">
              <Segmented
                value={draft.validUntil ? "date" : "never"}
                options={[
                  ["never", "No expiry"],
                  ["date", "Ends on"],
                ]}
                onChange={(v) => set("validUntil", v === "never" ? "" : new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10))}
              />
              {draft.validUntil && <Input type="date" aria-label="Valid until" value={draft.validUntil} onChange={(e) => set("validUntil", e.target.value)} className="w-44" />}
            </div>
          </Rule>

          <Rule n={3} title="Recipient is approved" code="RecipientNotAllowed" fired={fired("RECIPIENT_NOT_ALLOWED")} note={`Up to ${MAX_ALLOWLIST} wallets. Payments anywhere else fail on-chain.`} error={parsed.errors.allowlist}>
            <Segmented
              value={draft.mode}
              options={[
                ["allowlist", "Allowlist only"],
                ["unrestricted", "Anyone"],
              ]}
              onChange={(v) => set("mode", v)}
            />
            {draft.mode === "allowlist" ? (
              <div className="mt-4">
                <Recipients list={draft.allowlist} onChange={(l) => set("allowlist", l)} />
              </div>
            ) : (
              <p className="mt-3 text-sm text-bad">Any recipient is accepted. Only the limits protect the vault.</p>
            )}
          </Rule>

          <Rule n={4} title="Within the per-payment limit" code="ExceedsPerPaymentLimit" fired={fired("EXCEEDS_PER_PAYMENT_LIMIT")} note="The largest single payment the agent can make." error={parsed.errors.perTx}>
            <Amount value={draft.perTx} onChange={(v) => set("perTx", v)} label="Per-payment limit" />
          </Rule>

          <Rule n={5} title="Within the daily limit" code="ExceedsDailyLimit" fired={fired("EXCEEDS_DAILY_LIMIT")} note={`Total per UTC day. ${formatUnits(oc.spentInDay)} spent today.`} error={parsed.errors.daily}>
            <Amount value={draft.daily} onChange={(v) => set("daily", v)} label="Daily limit" />
          </Rule>

          <Rule n={6} title="Within the lifetime limit" code="ExceedsLifetimeLimit" fired={fired("EXCEEDS_LIFETIME_LIMIT")} note={`Total the agent can ever spend from this vault. ${formatUnits(oc.lifetimeSpent)} spent so far.`} error={parsed.errors.lifetime} last>
            <Amount value={draft.lifetime} onChange={(v) => set("lifetime", v)} label="Lifetime limit" />
          </Rule>
        </ol>

        <aside className="xl:col-span-4">
          <div className="flex flex-col gap-6 xl:sticky xl:top-28">
            <div data-panel className="rounded-card border border-line bg-surface">
              <div className="border-b border-line px-5 py-4">
                <h2 className="text-base font-semibold">Changes</h2>
                <p className="mt-0.5 text-sm text-muted">
                  {diff.length === 0 ? `Policy version ${oc.policyVersion}. No changes yet.` : `${diff.length} rule${diff.length > 1 ? "s" : ""} changed. Saving sends one update_policy transaction for your wallet to sign.`}
                </p>
              </div>
              {diff.length > 0 && (
                <ul className="divide-y divide-line">
                  {diff.map(([k, a, b]) => (
                    <li key={k} data-diff-row className="flex items-center justify-between gap-3 px-5 py-2.5 text-sm">
                      <span className="text-muted">{k}</span>
                      <span className="flex items-center gap-2 font-mono">
                        <span className="text-faint line-through">{a}</span>
                        <ArrowRight className="size-3.5 text-faint" />
                        <span>{b}</span>
                      </span>
                    </li>
                  ))}
                </ul>
              )}
              <div className="flex flex-wrap gap-2 border-t border-line px-5 py-4">
                <Button variant="primary" disabled={!diff.length || !valid || status === "revoked"} onClick={save}>
                  Sign with owner wallet
                </Button>
                <Button variant="ghost" disabled={!diff.length} onClick={() => setDraft(toDraft(policy))}>
                  Discard
                </Button>
              </div>
            </div>

            <div data-panel className="rounded-card border border-line bg-surface">
              <div className="border-b border-line px-5 py-4">
                <h2 className="text-base font-semibold">Replay today's payments</h2>
                <p className="mt-0.5 text-sm text-muted">
                  {impact.total === 0
                    ? "No agent payments today to replay."
                    : impact.changed.length === 0
                      ? `All ${impact.total} payments today would end the same way under this draft.`
                      : `${impact.changed.length} of ${impact.total} payments today would end differently under this draft.`}
                </p>
              </div>
              {impact.changed.length > 0 && (
                <ul className="divide-y divide-line">
                  {impact.changed.slice(0, 6).map(({ p, after, code }) => (
                    <li key={p.id} className="flex items-center justify-between gap-3 px-5 py-2.5 text-sm">
                      <span className="min-w-0">
                        <span className="block truncate">{p.purpose}</span>
                        <span className="block truncate font-mono text-xs text-faint">
                          {formatUnits(p.amount)} · {short(p.recipient)}
                          {code && ` · ${code}`}
                        </span>
                      </span>
                      <span className="flex shrink-0 items-center gap-1.5 text-xs">
                        <OutcomeText paid={isPaid(p)} muted />
                        <ArrowRight className="size-3 text-faint" />
                        <OutcomeText paid={after} />
                      </span>
                    </li>
                  ))}
                </ul>
              )}
              <p className="border-t border-line px-5 py-3 text-xs text-faint">Estimate from the limits and allowlist. The program decides at payment time.</p>
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
}


/** Replays today's agent payments against a draft, in order, from an empty daily window. */
function replay(payments: Payment[], parsed: { perTx: bigint; daily: bigint }, draft: Draft) {
  const day = utcDayStart();
  const recent = payments
    .filter((p) => Date.parse(p.createdAt) >= day && (isPaid(p) || (p.reason && ["RECIPIENT_NOT_ALLOWED", "EXCEEDS_PER_PAYMENT_LIMIT", "EXCEEDS_DAILY_LIMIT"].includes(p.reason.code))))
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  let spent = 0n;
  const changed: { p: Payment; after: boolean; code: string | null }[] = [];
  for (const p of recent) {
    const amt = BigInt(p.amount);
    let code: string | null = null;
    if (draft.mode === "allowlist" && !draft.allowlist.includes(p.recipient)) code = "RecipientNotAllowed";
    else if (amt > parsed.perTx) code = "ExceedsPerPaymentLimit";
    else if (spent + amt > parsed.daily) code = "ExceedsDailyLimit";
    const after = code === null;
    if (after) spent += amt;
    if (after !== isPaid(p)) changed.push({ p, after, code });
  }
  return { total: recent.length, changed };
}

function OutcomeText({ paid, muted }: { paid: boolean; muted?: boolean }) {
  const tone = muted ? "text-faint" : paid ? "text-ok" : "text-bad";
  return <span className={cx("font-medium", tone)}>{paid ? "Paid" : "Rejected"}</span>;
}

function Rule({ n, title, code, note, fired, error, last, children }: { n: number; title: string; code: string; note: string; fired: number; error?: string; last?: boolean; children: React.ReactNode }) {
  return (
    <li data-rule className={cx("relative grid grid-cols-1 gap-4 pl-12 md:grid-cols-12", !last && "mb-8 border-b border-line pb-8")}>
      <span className={cx("absolute top-0 left-0 grid size-8 place-items-center rounded-full border bg-bg font-mono text-sm", fired ? "border-bad text-bad" : "border-line-strong text-muted")}>{n}</span>
      <div className="md:col-span-5">
        <h2 className="text-base font-semibold">{title}</h2>
        <p className="mt-1 text-sm text-muted">{note}</p>
        <p className="mt-2 font-mono text-xs text-faint">
          {code}
          {fired > 0 && <span className="text-bad"> · stopped {fired} today</span>}
        </p>
      </div>
      <div className="md:col-span-7">
        {children}
        {error && <p className="mt-2 text-sm text-bad">{error}</p>}
      </div>
    </li>
  );
}

function Segmented<T extends string>({ value, options, onChange }: { value: T; options: [T, string][]; onChange: (v: T) => void }) {
  return (
    <div role="radiogroup" className="inline-flex rounded-full border border-line-strong p-1">
      {options.map(([v, label]) => (
        <button
          key={v}
          type="button"
          role="radio"
          aria-checked={value === v}
          onClick={() => onChange(v)}
          className={cx("h-7 rounded-full px-3 text-xs transition-colors focus-visible:outline-2 focus-visible:outline-fuse-ink", value === v ? "bg-fg text-bg" : "text-muted hover:text-fg")}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

function Amount({ value, onChange, label }: { value: string; onChange: (v: string) => void; label: string }) {
  const n = Number(value);
  const max = Math.max(100, Number.isFinite(n) ? n * 2 : 100);
  return (
    <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
      <div className="relative w-full sm:w-40">
        <Input inputMode="decimal" aria-label={label} value={value} onChange={(e) => onChange(e.target.value)} className="pr-14 font-mono" />
        <span className="pointer-events-none absolute top-1/2 right-3.5 -translate-y-1/2 text-xs text-faint">tokens</span>
      </div>
      <input
        type="range"
        min={0}
        max={max}
        step={max > 1000 ? 10 : 0.5}
        value={Number.isFinite(n) ? Math.min(n, max) : 0}
        onChange={(e) => onChange(e.target.value)}
        aria-label={`${label} slider`}
        className="w-full accent-fg"
      />
    </div>
  );
}

function Recipients({ list, onChange }: { list: string[]; onChange: (l: string[]) => void }) {
  const [address, setAddress] = useState("");
  const invalid = address.length > 0 && !BASE58.test(address);
  const dup = list.includes(address);
  const full = list.length >= MAX_ALLOWLIST;
  return (
    <div>
      {list.length === 0 ? (
        <p className="text-sm text-muted">No approved recipients.</p>
      ) : (
        <ul className="divide-y divide-line rounded-xl border border-line">
          {list.map((r) => (
            <li key={r} className="flex items-center gap-3 px-3.5 py-2">
              <span className="min-w-0 flex-1">
                <Address value={r} head={8} tail={8} />
              </span>
              <button
                type="button"
                aria-label={`Remove ${r}`}
                onClick={() => onChange(list.filter((x) => x !== r))}
                className="grid size-8 place-items-center rounded-full text-faint hover:bg-raised hover:text-bad focus-visible:outline-2 focus-visible:outline-fuse-ink"
              >
                <Trash2 className="size-4" />
              </button>
            </li>
          ))}
        </ul>
      )}
      <form
        className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-start"
        onSubmit={(e) => {
          e.preventDefault();
          if (invalid || dup || full || !address) return;
          onChange([...list, address]);
          setAddress("");
        }}
      >
        <div className="flex-1">
          <Input placeholder="Wallet address" value={address} onChange={(e) => setAddress(e.target.value.trim())} aria-label="Recipient address" className={cx("font-mono", invalid && "border-bad")} />
          {invalid && <p className="mt-1 text-xs text-bad">Not a valid base58 address.</p>}
          {dup && <p className="mt-1 text-xs text-bad">Already approved.</p>}
          {full && <p className="mt-1 text-xs text-bad">The allowlist is full ({MAX_ALLOWLIST}).</p>}
        </div>
        <Button type="submit" disabled={!address || invalid || dup || full}>
          <Plus className="size-4" /> Add
        </Button>
      </form>
    </div>
  );
}
