import { useRef } from "react";
import { Link } from "react-router";
import { ArrowRight } from "lucide-react";
import { CountUp } from "../components/CountUp";
import { ActivityRow } from "../components/shared";
import { Button, cx } from "../components/ui";
import { PROGRAM_LABELS } from "../lib/addresses";
import { WINDOW_SECONDS } from "../lib/engine";
import { ago, num, time } from "../lib/format";
import { MOTION_OK, gsap, useGSAP } from "../lib/gsap";
import type { LedgerEntry, ReasonCode } from "../lib/types";
import { useNow } from "../lib/useNow";
import { useDerived, useStore } from "../state/store";

export function Overview() {
  const { state } = useStore();
  const { vault, remaining, pending } = useDerived();
  const now = useNow();
  const root = useRef<HTMLDivElement>(null);
  const { policy } = state;

  const today = state.ledger.filter((e) => now - e.ts < WINDOW_SECONDS * 1000);
  const rejectedToday = today.filter((e) => e.decision === "blocked");

  useGSAP(
    () => {
      const mm = gsap.matchMedia();
      mm.add(MOTION_OK, () => {
        gsap.from("[data-breaker]", { y: 30, opacity: 0, duration: 0.7, stagger: 0.07, ease: "expo.out", delay: 0.15 });
        gsap.from("[data-knob]", { scale: 0, duration: 0.5, stagger: 0.07, ease: "back.out(3)", delay: 0.5 });
      });
    },
    { scope: root },
  );

  return (
    <div ref={root} className="flex flex-col gap-10">
      <div data-head className="flex flex-col gap-6 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <p className="text-sm text-muted">research-agent · daily allowance</p>
          <p className="mt-2 font-display text-figure font-semibold tracking-display tabular-nums">
            <CountUp value={remaining} duration={1.6} />
            <span className="ml-3 align-middle text-base font-normal tracking-normal text-muted">USDC left today</span>
          </p>
          <p className="mt-2 text-sm text-muted">
            {num(vault.spentInWindow)} of {num(policy.dailyLimit, 0)} spent since {time(vault.windowStart)} ·{" "}
            {rejectedToday.length === 0 ? "no rejected payments" : `${rejectedToday.length} rejected, ${num(rejectedToday.reduce((s, e) => s + e.request.amount, 0))} USDC kept`}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Link to="/console/policy">
            <Button>Edit policy</Button>
          </Link>
          <Link to="/console/demo">
            <Button variant="primary">
              Run attack simulation <ArrowRight className="size-4" />
            </Button>
          </Link>
        </div>
      </div>

      <AllowanceChart entries={state.ledger} windowStart={vault.windowStart} limit={policy.dailyLimit} now={now} />

      <Breakers today={today} pendingCount={pending.length} />

      <div className="grid grid-cols-1 gap-10 xl:grid-cols-3">
        <div data-panel className="xl:col-span-2">
          <div className="mb-3 flex items-baseline justify-between">
            <h2 className="text-base font-semibold">Payment log</h2>
            <Link to="/console/activity" className="text-sm text-muted hover:text-fg">
              Full log
            </Link>
          </div>
          {state.ledger.length === 0 ? (
            <p className="rounded-card border border-dashed border-line-strong px-5 py-10 text-center text-sm text-muted">
              No payments yet. Run a scenario in the simulator to fill this log.
            </p>
          ) : (
            <ul className="divide-y divide-line rounded-card border border-line bg-surface">
              {state.ledger.slice(0, 8).map((e) => (
                <ActivityRow key={e.id} entry={e} policy={policy} now={now} />
              ))}
            </ul>
          )}
        </div>

        <div className="flex flex-col gap-10">
          <div data-panel>
            <div className="mb-3 flex items-baseline justify-between">
              <h2 className="text-base font-semibold">Waiting for your signature</h2>
              <Link to="/console/approvals" className="text-sm text-muted hover:text-fg">
                Approvals
              </Link>
            </div>
            {pending.length === 0 ? (
              <p className="text-sm text-muted">Nothing is waiting. Payments to new recipients will be held here.</p>
            ) : (
              <ul className="divide-y divide-line rounded-card border border-line bg-surface">
                {pending.slice(0, 4).map((e) => (
                  <li key={e.id} data-row className="flex items-baseline justify-between gap-3 px-4 py-3">
                    <span className="min-w-0 truncate text-sm">{e.request.memo}</span>
                    <span className="font-mono text-sm text-hold tabular-nums">{num(e.request.amount)}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div data-panel>
            <div className="mb-3 flex items-baseline justify-between">
              <h2 className="text-base font-semibold">Security events</h2>
              <Link to="/console/events" className="text-sm text-muted hover:text-fg">
                All events
              </Link>
            </div>
            <ol className="flex flex-col gap-3 border-l border-line pl-4">
              {state.events.slice(0, 5).map((ev) => (
                <li key={ev.id} data-row className="relative">
                  <span
                    className={cx(
                      "absolute top-1.5 -left-4 size-2 -translate-x-1/2 rounded-full",
                      ev.severity === "critical" ? "bg-bad" : ev.severity === "warn" ? "bg-hold" : "bg-line-strong",
                    )}
                  />
                  <p className="text-sm text-fg">{ev.message}</p>
                  <p className="mt-0.5 font-mono text-xs text-faint">
                    {ev.kind} · {ago(ev.ts, now)}
                  </p>
                </li>
              ))}
            </ol>
          </div>
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Cumulative spend across the 24h window, against the daily limit.    */
/* ------------------------------------------------------------------ */

const W = 1000;
const H = 220;

function AllowanceChart({ entries, windowStart, limit, now }: { entries: LedgerEntry[]; windowStart: number; limit: number; now: number }) {
  const ref = useRef<HTMLElement>(null);
  const end = windowStart + WINDOW_SECONDS * 1000;
  const inWindow = entries.filter((e) => e.ts >= windowStart && e.ts <= end);
  const paid = inWindow
    .filter((e) => e.decision === "authorized" || e.decision === "approved")
    .map((e) => ({ ts: e.resolvedAt ?? e.ts, amount: e.request.amount }))
    .sort((a, b) => a.ts - b.ts);
  const rejected = inWindow.filter((e) => e.decision === "blocked");

  const max = limit * 1.15;
  const x = (ts: number) => ((Math.min(Math.max(ts, windowStart), end) - windowStart) / (end - windowStart)) * W;
  const y = (v: number) => H - (v / max) * H;

  let cum = 0;
  let d = `M0,${H}`;
  for (const p of paid) {
    cum += p.amount;
    d += ` H${x(p.ts).toFixed(1)} V${y(cum).toFixed(1)}`;
  }
  const nowX = x(now);
  d += ` H${nowX.toFixed(1)}`;
  const area = `${d} V${H} H0 Z`;

  useGSAP(
    () => {
      const mm = gsap.matchMedia();
      mm.add(MOTION_OK, () => {
        const line = ref.current?.querySelector<SVGPathElement>("[data-line]");
        if (line) {
          const len = line.getTotalLength();
          gsap.fromTo(line, { strokeDasharray: len, strokeDashoffset: len }, { strokeDashoffset: 0, duration: 1.6, ease: "power2.inOut", delay: 0.2 });
        }
        gsap.from("[data-area]", { opacity: 0, duration: 1, delay: 0.8 });
        gsap.from("[data-limit]", { scaleX: 0, transformOrigin: "left", duration: 1, ease: "expo.out" });
        gsap.from("[data-reject]", { scaleY: 0, transformOrigin: "bottom", duration: 0.4, stagger: 0.04, ease: "back.out(3)", delay: 1 });
      });
    },
    { scope: ref, dependencies: [paid.length, rejected.length], revertOnUpdate: true },
  );

  const ticks = [0, 6, 12, 18, 24].map((h) => ({ h, left: (h / 24) * 100, label: time(windowStart + h * 3_600_000).slice(0, 5) }));

  return (
    <section ref={ref} className="rounded-card border border-line bg-surface p-5 sm:p-6">
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <h2 className="text-base font-semibold">Spend against the daily limit</h2>
        <div className="flex flex-wrap gap-4 text-xs text-muted">
          <span className="inline-flex items-center gap-1.5">
            <span className="h-0.5 w-4 bg-fg" /> Cumulative spend
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-0 w-4 border-t border-dashed border-bad" /> Limit {num(limit, 0)} USDC
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-0.5 bg-bad" /> Rejected payment
          </span>
        </div>
      </div>

      <div className="relative mt-6 h-56">
        <div className="grid-field absolute inset-0 rounded-lg" />
        <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="absolute inset-0 size-full overflow-visible" role="img" aria-label={`Spent ${num(cum)} of ${num(limit, 0)} USDC in the current window, ${rejected.length} payments rejected.`}>
          <path data-area d={area} className="fill-fuse/25" />
          <line data-limit x1="0" x2={W} y1={y(limit)} y2={y(limit)} className="stroke-bad" strokeWidth="1.5" strokeDasharray="6 6" vectorEffect="non-scaling-stroke" />
          <path data-line d={d} fill="none" className="stroke-fg" strokeWidth="2" vectorEffect="non-scaling-stroke" />
          <line x1={nowX} x2={nowX} y1="0" y2={H} className="stroke-line-strong" strokeWidth="1" vectorEffect="non-scaling-stroke" />
          {rejected.map((e) => (
            <rect key={e.id} data-reject x={x(e.ts) - 1.5} y={H - 18} width="3" height="18" className="fill-bad" />
          ))}
        </svg>
        <span className="absolute right-0 rounded bg-surface px-1 font-mono text-xs text-bad" style={{ top: `calc(${(y(limit) / H) * 100}% - 1.25rem)` }}>
          {num(limit, 0)}
        </span>
        <span className="absolute -top-6 -translate-x-1/2 font-mono text-xs text-muted" style={{ left: `${(nowX / W) * 100}%` }}>
          now
        </span>
      </div>
      <div className="relative mt-2 h-4 font-mono text-xs text-faint">
        {ticks.map((t) => (
          <span key={t.h} className={cx("absolute", t.h === 0 ? "" : t.h === 24 ? "-translate-x-full" : "-translate-x-1/2")} style={{ left: `${t.left}%` }}>
            {t.label}
          </span>
        ))}
      </div>
    </section>
  );
}

/* ------------------------------------------------------------------ */
/* One breaker per rule. A breaker drops when its rule rejected a      */
/* payment in the last 24 hours.                                       */
/* ------------------------------------------------------------------ */

function Lever({ tripped }: { tripped: boolean }) {
  return (
    <span className={cx("relative inline-block h-8 w-4 shrink-0 rounded-full border", tripped ? "border-bad bg-bad-dim" : "border-line-strong bg-raised")} aria-hidden="true">
      <span data-knob className={cx("absolute left-1/2 size-2.5 -translate-x-1/2 rounded-full transition-colors duration-300", tripped ? "bottom-1 bg-bad" : "top-1 bg-ok")} />
    </span>
  );
}

function Breakers({ today, pendingCount }: { today: LedgerEntry[]; pendingCount: number }) {
  const { state } = useStore();
  const { vault } = useDerived();
  const { policy } = state;
  const trips = (code: ReasonCode) => today.filter((e) => e.decision === "blocked" && e.code === code).length;
  const largest = Math.max(0, ...today.filter((e) => e.decision === "authorized" || e.decision === "approved").map((e) => e.request.amount));

  const items: { name: string; value: string; detail: string; code: ReasonCode; count: number; use?: number }[] = [
    { name: "Per payment", value: `${num(policy.perTxLimit, 0)} USDC max`, detail: `Largest today ${num(largest)}`, code: "PerTxLimitExceeded", count: trips("PerTxLimitExceeded"), use: largest / policy.perTxLimit },
    { name: "Daily total", value: `${num(policy.dailyLimit, 0)} USDC / 24h`, detail: `${num(vault.spentInWindow)} used`, code: "DailyLimitExceeded", count: trips("DailyLimitExceeded"), use: vault.spentInWindow / policy.dailyLimit },
    { name: "Tokens", value: policy.approvedTokens.join(", ") || "None", detail: "Other mints rejected", code: "TokenNotApproved", count: trips("TokenNotApproved") },
    {
      name: "Recipients",
      value: `${policy.recipients.length} approved`,
      detail: pendingCount ? `${pendingCount} held for approval` : policy.unapprovedRecipientMode === "block" ? "Others rejected" : "Others held for approval",
      code: "RecipientNotApproved",
      count: trips("RecipientNotApproved"),
    },
    { name: "Programs", value: policy.allowedPrograms.map((p) => PROGRAM_LABELS[p] ?? "Custom").join(", "), detail: "Other programs rejected", code: "UnknownProgram", count: trips("UnknownProgram") },
    { name: "Agent authority", value: policy.revoked ? "Revoked" : "Active", detail: "Owner can revoke any time", code: "VaultRevoked", count: trips("VaultRevoked") + (policy.revoked ? 1 : 0) },
  ];

  return (
    <section aria-labelledby="breakers-title">
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
        <h2 id="breakers-title" className="text-base font-semibold">
          Breakers
        </h2>
        <p className="text-sm text-muted">One per rule. A breaker drops when its rule rejected a payment in the last 24 hours.</p>
      </div>
      <ul className="grid grid-cols-1 overflow-hidden rounded-card border border-line bg-line sm:grid-cols-2 xl:grid-cols-6" style={{ gap: 1 }}>
        {items.map((b) => {
          const tripped = b.count > 0;
          return (
            <li key={b.name} data-breaker className={cx("flex flex-col gap-3 p-4", tripped ? "bg-bad-dim" : "bg-surface")}>
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-sm font-medium">{b.name}</p>
                  <p className="mt-1 truncate font-mono text-sm text-fg">{b.value}</p>
                </div>
                <Lever tripped={tripped} />
              </div>
              {b.use !== undefined && (
                <span className="h-1 overflow-hidden rounded-full bg-raised">
                  <span className={cx("block h-full rounded-full", b.use >= 1 ? "bg-bad" : "bg-fg")} style={{ width: `${Math.min(1, b.use) * 100}%` }} />
                </span>
              )}
              <div className="mt-auto">
                <p className="text-xs text-muted">{b.detail}</p>
                <p className={cx("mt-1 font-mono text-xs", tripped ? "text-bad" : "text-faint")}>{tripped ? `${b.code} × ${b.count}` : b.code}</p>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
