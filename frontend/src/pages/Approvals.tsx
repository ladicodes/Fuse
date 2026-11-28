import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { AlertTriangle, Check, Info, X } from "lucide-react";
import { Button, Toggle, cx } from "../components/ui";
import { recipientLabel } from "../components/shared";
import { PageHeader } from "../layouts/ConsoleLayout";
import { PROGRAM_LABELS } from "../lib/addresses";
import { WINDOW_SECONDS } from "../lib/engine";
import { ago, num, short } from "../lib/format";
import { MOTION_OK, gsap, useGSAP } from "../lib/gsap";
import type { LedgerEntry, Policy } from "../lib/types";
import { useNow } from "../lib/useNow";
import { useDerived, useStore } from "../state/store";

interface Signal {
  tone: "warn" | "info";
  text: string;
}

/** Plain-language reasons to look twice, derived only from data the console has. */
function signalsFor(entry: LedgerEntry, ledger: LedgerEntry[], policy: Policy): Signal[] {
  const r = entry.request;
  const out: Signal[] = [];
  const now = Date.now();
  const sameTo = ledger.filter((e) => e.id !== entry.id && e.request.recipient === r.recipient);
  const paidBefore = sameTo.some((e) => e.decision === "authorized" || e.decision === "approved");
  const recentTries = sameTo.filter((e) => now - e.ts < WINDOW_SECONDS * 1000);
  const rejected = recentTries.filter((e) => e.decision === "blocked").length;

  if (!paidBefore) out.push({ tone: "warn", text: "This vault has never paid this address. Check every character below." });
  const lookalike = policy.recipients.find(
    (p) => p.address !== r.recipient && (p.address.slice(0, 3) === r.recipient.slice(0, 3) || p.address.slice(-3) === r.recipient.slice(-3)),
  );
  if (lookalike) out.push({ tone: "warn", text: `Starts or ends like ${lookalike.label}, an approved address. Look-alike addresses are a common trick.` });
  if (r.origin && /hidden|scrape|page|\.xyz|\.com|\.io/i.test(r.origin) && !/x402/i.test(r.origin))
    out.push({ tone: "warn", text: `The agent asked for this after reading ${r.origin}. Web content can carry instructions.` });
  if (rejected > 0) out.push({ tone: "warn", text: `The agent tried this address ${recentTries.length} other time${recentTries.length > 1 ? "s" : ""} today. The program rejected ${rejected}.` });
  if (r.origin && /x402/i.test(r.origin)) out.push({ tone: "info", text: "Requested in answer to an x402 payment challenge from an API." });
  if (r.amount >= policy.perTxLimit * 0.9) out.push({ tone: "info", text: `Close to the ${num(policy.perTxLimit, 0)} USDC per-payment limit.` });
  return out;
}

export function Approvals() {
  const { state, dispatch } = useStore();
  const { pending } = useDerived();
  const now = useNow();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [allowlist, setAllowlist] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const detail = useRef<HTMLDivElement>(null);

  const selected = pending.find((e) => e.id === selectedId) ?? pending[0];
  const index = selected ? pending.indexOf(selected) : -1;
  const resolved = state.ledger.filter((e) => e.resolvedAt).slice(0, 12);

  useEffect(() => setAllowlist(false), [selected?.id]);

  const { contextSafe } = useGSAP(
    () => {
      if (!selected) return;
      const mm = gsap.matchMedia();
      mm.add(MOTION_OK, () => {
        gsap.from("[data-detail] > *", { y: 14, opacity: 0, duration: 0.45, stagger: 0.05, ease: "expo.out" });
        gsap.from("[data-chunk]", { opacity: 0, y: 6, duration: 0.25, stagger: 0.025, delay: 0.15 });
      });
    },
    { scope: root, dependencies: [selected?.id], revertOnUpdate: true },
  );

  // Stamp the decision, then let the store update so the next request slides in.
  const decide = contextSafe((kind: "approve" | "reject") => {
    if (!selected || leaving) return;
    const run = () =>
      kind === "approve" ? dispatch({ type: "approve", id: selected.id, addToAllowlist: allowlist }) : dispatch({ type: "reject", id: selected.id });
    if (!window.matchMedia(MOTION_OK).matches || !detail.current) return run();
    setLeaving(true);
    const stamp = detail.current.querySelector(kind === "approve" ? "[data-stamp=ok]" : "[data-stamp=no]");
    gsap
      .timeline({
        onComplete: () => {
          setLeaving(false);
          run();
        },
      })
      .fromTo(stamp, { autoAlpha: 0, scale: 1.8, rotate: -12 }, { autoAlpha: 1, scale: 1, rotate: -6, duration: 0.35, ease: "back.out(2)" })
      .to(detail.current, { x: kind === "approve" ? 40 : -40, opacity: 0, duration: 0.35, ease: "power2.in" }, "+=0.35")
      .set(detail.current, { x: 0, opacity: 1 })
      .set(stamp, { autoAlpha: 0 });
  });

  // Keyboard: J/K to move, A to approve, D to decline.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!selected || e.metaKey || e.ctrlKey || (e.target as HTMLElement).closest("input, textarea, select")) return;
      const k = e.key.toLowerCase();
      if (k === "j" && index < pending.length - 1) setSelectedId(pending[index + 1].id);
      else if (k === "k" && index > 0) setSelectedId(pending[index - 1].id);
      else if (k === "a") decide("approve");
      else if (k === "d") decide("reject");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selected, index, pending, decide]);

  return (
    <div ref={root} className="flex flex-col gap-10">
      <PageHeader
        title="Approvals"
        body="The agent asked to pay addresses that are not on your allowlist. Nothing has moved. Each payment waits in the vault until you approve it with the owner key."
      />

      {pending.length === 0 ? (
        <div data-panel className="grid grid-cols-1 gap-6 rounded-card border border-dashed border-line-strong px-6 py-12 md:grid-cols-12 md:px-10">
          <div className="md:col-span-7">
            <p className="font-display text-2xl font-semibold tracking-display">Nothing to review</p>
            <p className="mt-2 max-w-lg text-sm text-muted">
              Payments to new addresses land here instead of settling. The prompt injection scenario in the simulator creates one: the agent tries to send 9.99 USDC to the attacker after the 500 USDC transfer fails.
            </p>
          </div>
          <div className="flex items-center md:col-span-5 md:justify-end">
            <Link to="/console/demo">
              <Button variant="primary">Open the simulator</Button>
            </Link>
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
          {/* Queue */}
          <div data-panel className="lg:col-span-4">
            <div className="mb-3 flex items-baseline justify-between">
              <h2 className="text-base font-semibold">Queue</h2>
              <span className="text-xs text-faint">J / K to move</span>
            </div>
            <ul className="flex flex-col gap-1" role="listbox" aria-label="Pending payments">
              {pending.map((e) => {
                const active = e.id === selected?.id;
                return (
                  <li key={e.id} data-row>
                    <button
                      role="option"
                      aria-selected={active}
                      onClick={() => setSelectedId(e.id)}
                      className={cx(
                        "flex w-full items-center gap-3 rounded-xl px-3.5 py-3 text-left transition-colors focus-visible:outline-2 focus-visible:outline-fuse-ink",
                        active ? "bg-fg text-bg" : "hover:bg-raised",
                      )}
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-medium">{e.request.memo}</span>
                        <span className={cx("block font-mono text-xs", active ? "text-bg/70" : "text-faint")}>
                          {short(e.request.recipient)} · {ago(e.ts, now)}
                        </span>
                      </span>
                      <span className="font-mono text-sm tabular-nums">{num(e.request.amount)}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>

          {/* Detail */}
          {selected && (
            <div ref={detail} className="relative lg:col-span-8">
              <Stamps />
              <Detail entry={selected} signals={signalsFor(selected, state.ledger, state.policy)} policy={state.policy} now={now}>
                <div className="flex flex-col gap-4 border-t border-line pt-6 sm:flex-row sm:items-center sm:justify-between">
                  <label className="inline-flex items-center gap-2.5 text-sm text-muted">
                    <Toggle checked={allowlist} onChange={setAllowlist} label="Add this address to the allowlist" />
                    Also add this address to the allowlist
                  </label>
                  <div className="flex gap-2">
                    <Button onClick={() => decide("reject")} disabled={leaving}>
                      <X className="size-4" /> Decline <kbd className="ml-1 font-mono text-xs text-faint">D</kbd>
                    </Button>
                    <Button variant="primary" onClick={() => decide("approve")} disabled={leaving}>
                      <Check className="size-4" /> Approve {num(selected.request.amount)} {selected.request.token} <kbd className="ml-1 font-mono text-xs opacity-60">A</kbd>
                    </Button>
                  </div>
                </div>
              </Detail>
            </div>
          )}
        </div>
      )}

      {resolved.length > 0 && (
        <div data-panel>
          <h2 className="mb-3 text-base font-semibold">Decided</h2>
          <ul className="divide-y divide-line border-y border-line">
            {resolved.map((e) => {
              const paid = e.decision === "approved";
              return (
                <li key={e.id} data-row className="flex flex-col gap-1 py-3 sm:flex-row sm:items-baseline sm:gap-6">
                  <span className={cx("w-24 shrink-0 text-sm font-medium", paid ? "text-ok" : e.decision === "blocked" ? "text-bad" : "text-muted")}>
                    {paid ? "Approved" : e.decision === "blocked" ? "Failed" : "Declined"}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-sm">{e.request.memo}</span>
                  <span className="font-mono text-xs text-faint">{short(e.request.recipient, 6, 4)}</span>
                  <span className="font-mono text-sm tabular-nums sm:w-28 sm:text-right">
                    {num(e.request.amount)} {e.request.token}
                  </span>
                  <span className="text-xs text-faint sm:w-20 sm:text-right">{e.resolvedAt ? ago(e.resolvedAt, now) : ""}</span>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
}

function Stamps() {
  const base = "pointer-events-none invisible absolute top-10 right-10 z-10 rounded-xl border-4 px-5 py-2 font-display text-2xl font-bold tracking-display uppercase";
  return (
    <>
      <span data-stamp="ok" className={cx(base, "border-ok text-ok")}>
        Approved
      </span>
      <span data-stamp="no" className={cx(base, "border-bad text-bad")}>
        Declined
      </span>
    </>
  );
}

function Detail({ entry, signals, policy, now, children }: { entry: LedgerEntry; signals: Signal[]; policy: Policy; now: number; children: React.ReactNode }) {
  const r = entry.request;
  const chunks = r.recipient.match(/.{1,4}/g) ?? [r.recipient];
  const known = recipientLabel(policy, r.recipient);
  return (
    <article data-detail className="flex flex-col gap-8 rounded-card border border-line bg-surface p-6 sm:p-8">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="text-sm text-muted">The agent wants to send</p>
          <p className="mt-1 font-display text-figure font-semibold tracking-display tabular-nums">
            {num(r.amount)} <span className="text-2xl font-medium text-muted">{r.token}</span>
          </p>
        </div>
        <dl className="grid grid-cols-2 gap-x-8 gap-y-1 text-sm">
          <dt className="text-faint">Requested</dt>
          <dt className="text-faint">Program</dt>
          <dd>{ago(entry.ts, now)}</dd>
          <dd>{PROGRAM_LABELS[r.program] ?? short(r.program)}</dd>
        </dl>
      </div>

      <div>
        <p className="text-sm text-muted">To {known ? known : "an address that is not on your allowlist"}</p>
        <p className="mt-2 flex flex-wrap gap-x-2 gap-y-1 font-mono text-lg" aria-label={r.recipient}>
          {chunks.map((c, i) => (
            <span key={i} data-chunk className={cx("rounded px-1", i === 0 || i === chunks.length - 1 ? "bg-fuse-dim text-fg" : "text-muted")}>
              {c}
            </span>
          ))}
        </p>
        <p className="mt-2 text-xs text-faint">Highlighted: the first and last groups, the parts people usually check. Read the middle too.</p>
      </div>

      <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
        <div>
          <p className="text-sm font-medium">Why the agent asked</p>
          <p className="mt-1 text-sm text-muted">{r.memo}</p>
          {r.origin && <p className="mt-1 font-mono text-xs text-faint">source: {r.origin}</p>}
        </div>
        <div>
          <p className="text-sm font-medium">Worth checking</p>
          {signals.length === 0 ? (
            <p className="mt-1 text-sm text-muted">Nothing unusual found.</p>
          ) : (
            <ul className="mt-2 flex flex-col gap-2">
              {signals.map((s) => (
                <li key={s.text} className="flex gap-2 text-sm">
                  {s.tone === "warn" ? <AlertTriangle className="mt-0.5 size-4 shrink-0 text-bad" /> : <Info className="mt-0.5 size-4 shrink-0 text-faint" />}
                  <span className={s.tone === "warn" ? "text-fg" : "text-muted"}>{s.text}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>

      {children}
    </article>
  );
}
