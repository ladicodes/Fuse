import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowRight, Lock, Plus, Trash2 } from "lucide-react";
import { RevokeControl } from "../components/shared";
import { Address, Button, Input, cx } from "../components/ui";
import { PageHeader } from "../layouts/ConsoleLayout";
import { PROGRAMS, PROGRAM_LABELS } from "../lib/addresses";
import { CHECKS, WINDOW_SECONDS, evaluate } from "../lib/engine";
import { num, short } from "../lib/format";
import { MOTION_OK, gsap, useGSAP } from "../lib/gsap";
import type { LedgerEntry, Policy as PolicyT, ReasonCode, TokenSymbol, UnapprovedRecipientMode } from "../lib/types";
import { DEFAULT_POLICY, useDerived, useStore } from "../state/store";

const TOKENS: TokenSymbol[] = ["USDC", "USDT", "SOL", "BONK"];
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

type Outcome = "paid" | "rejected" | "held";
const outcomeOf = (d: LedgerEntry["decision"]): Outcome => (d === "authorized" || d === "approved" ? "paid" : d === "pending" ? "held" : "rejected");

/** Replays the last 24h of agent requests against a draft policy, in order, from an empty spend window. */
function replay(entries: LedgerEntry[], draft: PolicyT, balance: number) {
  const now = Date.now();
  const recent = entries.filter((e) => now - e.ts < WINDOW_SECONDS * 1000 && e.request.origin !== "console").sort((a, b) => a.ts - b.ts);
  let spent = 0;
  const changed: { entry: LedgerEntry; before: Outcome; after: Outcome; code: ReasonCode }[] = [];
  for (const e of recent) {
    const r = evaluate({ ...draft, revoked: false }, { address: "", owner: "", agent: "", token: "USDC", balance, spentInWindow: spent, windowStart: now }, e.request);
    const after: Outcome = r.decision === "authorized" ? "paid" : r.decision === "pending" ? "held" : "rejected";
    if (after === "paid") spent += e.request.amount;
    const before = outcomeOf(e.decision);
    if (before !== after && e.code !== "VaultRevoked") changed.push({ entry: e, before, after, code: r.code });
  }
  return { total: recent.length, changed };
}

export function Policy() {
  const { state, dispatch } = useStore();
  const { vault } = useDerived();
  const [draft, setDraft] = useState<PolicyT>(state.policy);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const root = useRef<HTMLDivElement>(null);

  // Approvals and revocation change the live policy outside this form; fold those in.
  useEffect(() => setDraft((d) => ({ ...d, revoked: state.policy.revoked, recipients: state.policy.recipients })), [state.policy.revoked, state.policy.recipients]);

  const set = <K extends keyof PolicyT>(k: K, v: PolicyT[K]) => {
    setSavedAt(null);
    setDraft((d) => ({ ...d, [k]: v }));
  };

  const errors: Partial<Record<"perTx" | "daily" | "tokens", string>> = {};
  if (!(draft.perTxLimit > 0)) errors.perTx = "Must be greater than zero.";
  if (!(draft.dailyLimit > 0)) errors.daily = "Must be greater than zero.";
  else if (draft.perTxLimit > draft.dailyLimit) errors.perTx = "Cannot exceed the daily total.";
  if (draft.approvedTokens.length === 0) errors.tokens = "Approve at least one token, or revoke the agent instead.";
  const valid = Object.keys(errors).length === 0;

  const diff = useMemo(() => {
    const a = state.policy;
    const b = draft;
    const out: [string, string, string][] = [];
    if (a.perTxLimit !== b.perTxLimit) out.push(["Per-payment limit", num(a.perTxLimit), num(b.perTxLimit)]);
    if (a.dailyLimit !== b.dailyLimit) out.push(["Daily total", num(a.dailyLimit), num(b.dailyLimit)]);
    if (a.approvedTokens.join() !== b.approvedTokens.join()) out.push(["Tokens", a.approvedTokens.join(", ") || "none", b.approvedTokens.join(", ") || "none"]);
    if (a.allowedPrograms.join() !== b.allowedPrograms.join())
      out.push(["Programs", a.allowedPrograms.map((p) => PROGRAM_LABELS[p]).join(", "), b.allowedPrograms.map((p) => PROGRAM_LABELS[p]).join(", ")]);
    if (a.recipients.map((r) => r.address).join() !== b.recipients.map((r) => r.address).join()) out.push(["Recipients", String(a.recipients.length), String(b.recipients.length)]);
    if (a.unapprovedRecipientMode !== b.unapprovedRecipientMode)
      out.push(["Other recipients", a.unapprovedRecipientMode === "block" ? "rejected" : "held", b.unapprovedRecipientMode === "block" ? "rejected" : "held"]);
    return out;
  }, [state.policy, draft]);

  const impact = useMemo(() => replay(state.ledger, draft, vault.balance), [state.ledger, draft, vault.balance]);
  const fired = (code: string) => state.ledger.filter((e) => e.decision === "blocked" && e.code === code && Date.now() - e.ts < WINDOW_SECONDS * 1000).length;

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

  useGSAP(
    () => {
      if (!diff.length) return;
      const mm = gsap.matchMedia();
      mm.add(MOTION_OK, () => {
        gsap.from("[data-diff-row]:last-child", { x: 16, opacity: 0, duration: 0.35, ease: "expo.out" });
      });
    },
    { scope: root, dependencies: [diff.length] },
  );

  return (
    <div ref={root}>
      <PageHeader
        title="Policy"
        body="The program checks these rules in this order on every payment. The first rule that fails stops the payment. Only the owner key can change them."
      />

      <div className="grid grid-cols-1 gap-10 xl:grid-cols-12">
        <ol className="relative flex flex-col xl:col-span-8">
          <span data-spine aria-hidden="true" className="absolute top-4 bottom-4 left-4 w-px bg-line-strong" />

          <Rule n={1} title={CHECKS[0].rule} code={CHECKS[0].code} fired={fired(CHECKS[0].code)} note="Takes effect at once. No save needed.">
            <div className="flex flex-wrap items-center gap-3">
              <span className={cx("text-sm font-medium", state.policy.revoked ? "text-bad" : "text-ok")}>{state.policy.revoked ? "Revoked" : "Active"}</span>
              <RevokeControl compact />
            </div>
          </Rule>

          <Rule n={2} title={CHECKS[1].rule} code={CHECKS[1].code} fired={fired(CHECKS[1].code)} note="The vault only calls these programs. Every other program is rejected.">
            <ul className="flex flex-col gap-3">
              {[PROGRAMS.token, PROGRAMS.jupiter].map((p) => {
                const locked = p === PROGRAMS.token;
                const on = draft.allowedPrograms.includes(p);
                return (
                  <li key={p} className="flex items-center justify-between gap-3">
                    <span className="min-w-0">
                      <span className="block text-sm">{PROGRAM_LABELS[p]}</span>
                      <Address value={p} head={6} tail={6} />
                    </span>
                    {locked ? (
                      <span className="inline-flex items-center gap-1.5 text-xs text-muted">
                        <Lock className="size-3" /> Required
                      </span>
                    ) : (
                      <Segmented
                        value={on ? "on" : "off"}
                        options={[
                          ["off", "Blocked"],
                          ["on", "Allowed"],
                        ]}
                        onChange={(v) => set("allowedPrograms", v === "on" ? [...draft.allowedPrograms, p] : draft.allowedPrograms.filter((x) => x !== p))}
                      />
                    )}
                  </li>
                );
              })}
            </ul>
          </Rule>

          <Rule n={3} title={CHECKS[2].rule} code={CHECKS[2].code} fired={fired(CHECKS[2].code)} note="Tokens the vault will release." error={errors.tokens}>
            <div className="flex flex-wrap gap-2">
              {TOKENS.map((t) => {
                const on = draft.approvedTokens.includes(t);
                return (
                  <button
                    key={t}
                    type="button"
                    aria-pressed={on}
                    onClick={() => set("approvedTokens", on ? draft.approvedTokens.filter((x) => x !== t) : [...draft.approvedTokens, t])}
                    className={cx(
                      "h-9 rounded-full border px-4 font-mono text-sm transition-colors focus-visible:outline-2 focus-visible:outline-fuse-ink",
                      on ? "border-fg bg-fg text-bg" : "border-line-strong text-muted hover:text-fg",
                    )}
                  >
                    {t}
                  </button>
                );
              })}
            </div>
          </Rule>

          <Rule n={4} title={CHECKS[3].rule} code={CHECKS[3].code} fired={fired(CHECKS[3].code)} note="The largest single payment the agent can make." error={errors.perTx}>
            <Amount value={draft.perTxLimit} onChange={(v) => set("perTxLimit", v)} step={0.5} max={Math.max(50, draft.dailyLimit)} label="Per-payment limit in USDC" />
          </Rule>

          <Rule n={5} title={CHECKS[4].rule} code={CHECKS[4].code} fired={fired(CHECKS[4].code)} note="The most a compromised agent can spend in any 24 hours." error={errors.daily}>
            <Amount value={draft.dailyLimit} onChange={(v) => set("dailyLimit", v)} step={5} max={1000} label="Daily total in USDC" />
            <p className="mt-2 text-xs text-muted">
              {num((draft.dailyLimit / Math.max(1, vault.balance)) * 100, 1)}% of the {num(vault.balance)} USDC vault per day.
            </p>
          </Rule>

          <Rule n={6} title={CHECKS[5].rule} code={CHECKS[5].code} fired={fired(CHECKS[5].code)} note="Not configurable. The vault never pays more than it holds.">
            <p className="font-mono text-sm">{num(vault.balance)} USDC held</p>
          </Rule>

          <Rule n={7} title={CHECKS[6].rule} code={CHECKS[6].code} fired={fired(CHECKS[6].code)} note="Addresses the agent can pay without you." last>
            <Recipients draft={draft} onChange={(r) => set("recipients", r)} />
            <div className="mt-5 flex flex-wrap items-center gap-3">
              <span className="text-sm text-muted">Payments to any other address are</span>
              <Segmented<UnapprovedRecipientMode>
                value={draft.unapprovedRecipientMode}
                options={[
                  ["require_approval", "Held for approval"],
                  ["block", "Rejected"],
                ]}
                onChange={(v) => set("unapprovedRecipientMode", v)}
              />
            </div>
          </Rule>
        </ol>

        <aside className="xl:col-span-4">
          <div className="flex flex-col gap-6 xl:sticky xl:top-28">
            <div data-panel className="rounded-card border border-line bg-surface">
              <div className="border-b border-line px-5 py-4">
                <h2 className="text-base font-semibold">Changes</h2>
                <p className="mt-0.5 text-sm text-muted">
                  {diff.length === 0
                    ? savedAt
                      ? "Saved. The vault uses the new policy."
                      : "No changes yet."
                    : `${diff.length} rule${diff.length > 1 ? "s" : ""} changed. Saving sends one update_policy instruction.`}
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
                <Button
                  variant="primary"
                  disabled={!diff.length || !valid}
                  onClick={() => {
                    dispatch({ type: "updatePolicy", policy: draft });
                    setSavedAt(Date.now());
                  }}
                >
                  Sign with owner key
                </Button>
                <Button variant="ghost" disabled={!diff.length} onClick={() => setDraft(state.policy)}>
                  Discard
                </Button>
                <Button variant="ghost" onClick={() => setDraft({ ...DEFAULT_POLICY, revoked: state.policy.revoked, recipients: draft.recipients })}>
                  Defaults
                </Button>
              </div>
            </div>

            <div data-panel className="rounded-card border border-line bg-surface">
              <div className="border-b border-line px-5 py-4">
                <h2 className="text-base font-semibold">Replay the last 24 hours</h2>
                <p className="mt-0.5 text-sm text-muted">
                  {impact.total === 0
                    ? "No agent payments in the last 24 hours to replay."
                    : impact.changed.length === 0
                      ? `All ${impact.total} recent payments would end the same way under this policy.`
                      : `${impact.changed.length} of ${impact.total} recent payments would end differently under this policy.`}
                </p>
              </div>
              {impact.changed.length > 0 && (
                <ul className="divide-y divide-line">
                  {impact.changed.slice(0, 6).map(({ entry, before, after, code }) => (
                    <li key={entry.id} className="flex items-center justify-between gap-3 px-5 py-2.5 text-sm">
                      <span className="min-w-0">
                        <span className="block truncate">{entry.request.memo}</span>
                        <span className="block truncate font-mono text-xs text-faint">
                          {num(entry.request.amount)} {entry.request.token} · {short(entry.request.recipient)}
                          {code !== "Ok" && ` · ${code}`}
                        </span>
                      </span>
                      <span className="flex shrink-0 items-center gap-1.5 text-xs">
                        <OutcomeText o={before} muted />
                        <ArrowRight className="size-3 text-faint" />
                        <OutcomeText o={after} />
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
}

function OutcomeText({ o, muted }: { o: Outcome; muted?: boolean }) {
  const tone = muted ? "text-faint" : o === "paid" ? "text-ok" : o === "held" ? "text-hold" : "text-bad";
  return <span className={cx("font-medium", tone)}>{o === "paid" ? "Paid" : o === "held" ? "Held" : "Rejected"}</span>;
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

function Amount({ value, onChange, step, max, label }: { value: number; onChange: (v: number) => void; step: number; max: number; label: string }) {
  return (
    <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
      <div className="relative w-full sm:w-40">
        <Input
          type="number"
          min="0"
          step={step}
          inputMode="decimal"
          aria-label={label}
          value={Number.isFinite(value) ? value : ""}
          onChange={(e) => onChange(Number(e.target.value))}
          className="pr-14 font-mono"
        />
        <span className="pointer-events-none absolute top-1/2 right-3.5 -translate-y-1/2 text-xs text-faint">USDC</span>
      </div>
      <input
        type="range"
        min={0}
        max={max}
        step={step}
        value={Math.min(value || 0, max)}
        onChange={(e) => onChange(Number(e.target.value))}
        aria-label={`${label} slider`}
        className="w-full accent-fg"
      />
    </div>
  );
}

function Recipients({ draft, onChange }: { draft: PolicyT; onChange: (r: PolicyT["recipients"]) => void }) {
  const [label, setLabel] = useState("");
  const [address, setAddress] = useState("");
  const invalid = address.length > 0 && !BASE58.test(address);
  const dup = draft.recipients.some((r) => r.address === address);
  return (
    <div>
      {draft.recipients.length === 0 ? (
        <p className="text-sm text-muted">No approved recipients. Every payment will need your approval.</p>
      ) : (
        <ul className="divide-y divide-line rounded-xl border border-line">
          {draft.recipients.map((r) => (
            <li key={r.address} className="flex items-center gap-3 px-3.5 py-2">
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm">{r.label}</span>
                <Address value={r.address} head={6} tail={6} />
              </span>
              <button
                type="button"
                aria-label={`Remove ${r.label}`}
                onClick={() => onChange(draft.recipients.filter((x) => x.address !== r.address))}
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
          if (invalid || dup || !address) return;
          onChange([...draft.recipients, { address, label: label.trim() || "Recipient" }]);
          setLabel("");
          setAddress("");
        }}
      >
        <Input placeholder="Label" value={label} onChange={(e) => setLabel(e.target.value)} aria-label="Recipient label" className="sm:w-36" />
        <div className="flex-1">
          <Input
            placeholder="Wallet address"
            value={address}
            onChange={(e) => setAddress(e.target.value.trim())}
            aria-label="Recipient address"
            className={cx("font-mono", invalid && "border-bad")}
          />
          {invalid && <p className="mt-1 text-xs text-bad">Not a valid base58 address.</p>}
          {dup && <p className="mt-1 text-xs text-bad">Already approved.</p>}
        </div>
        <Button type="submit" disabled={!address || invalid || dup}>
          <Plus className="size-4" /> Add
        </Button>
      </form>
    </div>
  );
}
