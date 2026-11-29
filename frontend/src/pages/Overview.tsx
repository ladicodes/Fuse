import { useRef } from "react";
import { Link } from "react-router";
import { ArrowRight } from "lucide-react";
import { Button, cx } from "../components/ui";
import { ago, short } from "../lib/format";
import { MOTION_OK, gsap, useGSAP } from "../lib/gsap";
import { useNow } from "../lib/useNow";
import { explorerTx, formatUnits, type Payment, type Policy } from "../live/api";
import { isBlocked, isPaid, useLiveData, utcDayStart } from "../live/data";
import { RequireSignIn } from "./Live";

const units = (s: string | null | undefined) => (s ? Number(BigInt(s)) / 1e6 : 0);

export function Overview() {
  return (
    <RequireSignIn>
      <OverviewInner />
    </RequireSignIn>
  );
}

function OverviewInner() {
  const { data, primary } = useLiveData();
  const now = useNow();
  const root = useRef<HTMLDivElement>(null);

  useGSAP(
    () => {
      const mm = gsap.matchMedia();
      mm.add(MOTION_OK, () => {
        gsap.from("[data-breaker]", { y: 30, opacity: 0, duration: 0.7, stagger: 0.07, ease: "expo.out", delay: 0.15 });
        gsap.from("[data-knob]", { scale: 0, duration: 0.5, stagger: 0.07, ease: "back.out(3)", delay: 0.5 });
      });
    },
    { scope: root, dependencies: [Boolean(primary)] },
  );

  if (!primary) {
    return (
      <div className="flex flex-col gap-8">
        <div data-head>
          <p className="text-sm text-muted">No agent policy yet</p>
          <h1 className="mt-2 font-display text-title font-semibold tracking-display">Set up your first vault</h1>
          <p className="mt-2 max-w-xl text-sm text-muted">Create a vault, deposit tokens and give an agent a policy. The overview fills in as soon as the program holds a policy for it.</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Link to="/console/setup">
            <Button variant="primary">
              Vaults & agents <ArrowRight className="size-4" />
            </Button>
          </Link>
          <Link to="/console/demo">
            <Button>Watch the attack simulator</Button>
          </Link>
        </div>
      </div>
    );
  }

  const { policy, vault, agent } = primary;
  const oc = policy.onChain;
  const dayStart = utcDayStart(now);
  const mine = data.payments.filter((p) => p.policyId === policy.id || (p.agentId === policy.agentId && p.vaultId === policy.vaultId));
  const today = mine.filter((p) => Date.parse(p.createdAt) >= dayStart);
  const rejectedToday = today.filter(isBlocked);
  const remaining = policy.allowance?.remainingDaily ?? null;
  const allowlist = oc?.allowlist ?? [];
  const waiting = blockedRecipients(mine, allowlist);
  const resetsIn = Math.max(0, Math.round((dayStart + 86_400_000 - now) / 3_600_000));

  return (
    <div ref={root} className="flex flex-col gap-10">
      <div data-head className="flex flex-col gap-6 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <p className="text-sm text-muted">
            {agent?.name ?? "agent"} · {vault?.label ?? "vault"} · daily allowance
          </p>
          <p className="mt-2 font-display text-figure font-semibold tracking-display tabular-nums">
            {formatUnits(remaining)}
            <span className="ml-3 align-middle text-base font-normal tracking-normal text-muted">left today</span>
          </p>
          <p className="mt-2 text-sm text-muted">
            {formatUnits(oc?.spentInDay)} of {formatUnits(oc?.dailyLimit, 6, 0)} spent today (UTC, resets in {resetsIn}h) ·{" "}
            {rejectedToday.length === 0 ? "no rejected payments" : `${rejectedToday.length} rejected, ${formatUnits(sum(rejectedToday))} requested and kept`}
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

      <AllowanceChart payments={today} dayStart={dayStart} limit={units(oc?.dailyLimit)} now={now} />

      <Breakers policy={policy} today={today} waiting={waiting.length} />

      <div className="grid grid-cols-1 gap-10 xl:grid-cols-3">
        <div data-panel className="xl:col-span-2">
          <div className="mb-3 flex items-baseline justify-between">
            <h2 className="text-base font-semibold">Payment log</h2>
            <Link to="/console/activity" className="text-sm text-muted hover:text-fg">
              Full log
            </Link>
          </div>
          {mine.length === 0 ? (
            <p className="rounded-card border border-dashed border-line-strong px-5 py-10 text-center text-sm text-muted">
              No payments yet. Payments the agent requests through Fuse appear here with the program's decision.
            </p>
          ) : (
            <ul className="divide-y divide-line rounded-card border border-line bg-surface">
              {mine.slice(0, 8).map((p) => (
                <PaymentRow key={p.id} p={p} allowlist={allowlist} now={now} />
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
            {waiting.length === 0 ? (
              <p className="text-sm text-muted">Nothing is waiting. Payments to recipients outside the allowlist show up here for review.</p>
            ) : (
              <ul className="divide-y divide-line rounded-card border border-line bg-surface">
                {waiting.slice(0, 4).map((w) => (
                  <li key={w.recipient} data-row className="flex items-baseline justify-between gap-3 px-4 py-3">
                    <span className="min-w-0 truncate text-sm">{w.latest.purpose}</span>
                    <span className="font-mono text-sm text-hold tabular-nums">{formatUnits(w.latest.amount)}</span>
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
            {data.incidents.length === 0 ? (
              <p className="text-sm text-muted">No incidents. Blocked or suspicious requests open one here.</p>
            ) : (
              <ol className="flex flex-col gap-3 border-l border-line pl-4">
                {data.incidents.slice(0, 5).map((i) => (
                  <li key={i.id} data-row className="relative">
                    <span
                      className={cx(
                        "absolute top-1.5 -left-4 size-2 -translate-x-1/2 rounded-full",
                        i.severity === "critical" || i.severity === "high" ? "bg-bad" : i.severity === "medium" ? "bg-hold" : "bg-line-strong",
                      )}
                    />
                    <p className="text-sm text-fg">{i.title}</p>
                    <p className="mt-0.5 font-mono text-xs text-faint">
                      {i.type} · {i.status} · {ago(Date.parse(i.lastSeenAt), now)}
                    </p>
                  </li>
                ))}
              </ol>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function sum(ps: Payment[]) {
  return ps.reduce((s, p) => s + BigInt(p.amount), 0n).toString();
}

/** Blocked payments to recipients outside the allowlist, one entry per recipient. */
export function blockedRecipients(payments: Payment[], allowlist: string[]) {
  const by = new Map<string, { recipient: string; latest: Payment; attempts: Payment[] }>();
  for (const p of payments) {
    if (p.reason?.code !== "RECIPIENT_NOT_ALLOWED" || allowlist.includes(p.recipient)) continue;
    const cur = by.get(p.recipient);
    if (cur) cur.attempts.push(p);
    else by.set(p.recipient, { recipient: p.recipient, latest: p, attempts: [p] });
  }
  return [...by.values()];
}

const STATUS: Record<string, [string, string]> = {
  confirmed: ["Paid", "text-ok"],
  blocked: ["Rejected", "text-bad"],
  failed: ["Failed", "text-bad"],
  pending: ["Pending", "text-hold"],
  unknown: ["Checking", "text-hold"],
  expired: ["Expired", "text-muted"],
};

export function PaymentRow({ p, allowlist, now }: { p: Payment; allowlist: string[]; now: number }) {
  const [status, tone] = STATUS[p.status] ?? [p.status, "text-muted"];
  const blocked = isBlocked(p);
  const approved = allowlist.includes(p.recipient);
  return (
    <li data-row className="grid grid-cols-[4.5rem_1fr_auto] items-baseline gap-x-4 gap-y-0.5 px-5 py-3 sm:grid-cols-[4.5rem_5rem_1fr_auto]">
      <span className="font-mono text-xs text-faint" title={new Date(p.createdAt).toLocaleString()}>
        {ago(Date.parse(p.createdAt), now)}
      </span>
      <span className={cx("hidden text-sm font-medium sm:block", tone)}>{status}</span>
      <span className="min-w-0">
        <span className="block truncate text-sm text-fg">{p.purpose}</span>
        <span className="block truncate text-xs text-muted">
          <span className={cx("sm:hidden", tone)}>{status} · </span>
          <span className="font-mono">{short(p.recipient)}</span>
          {approved ? " · approved" : ""}
          {p.reason && <span className={cx("font-mono", tone)}> · {p.reason.code}</span>}
          {p.confirmedSignature && (
            <>
              {" · "}
              <a className="underline" href={explorerTx(p.confirmedSignature)} target="_blank" rel="noreferrer">
                tx
              </a>
            </>
          )}
        </span>
      </span>
      <span className={cx("text-right font-mono text-sm tabular-nums", blocked ? "text-bad line-through" : "text-fg")}>{formatUnits(p.amount)}</span>
    </li>
  );
}

/* ------------------------------------------------------------------ */
/* Cumulative confirmed spend across today's UTC window vs the limit.  */
/* ------------------------------------------------------------------ */

const W = 1000;
const H = 220;

function AllowanceChart({ payments, dayStart, limit, now }: { payments: Payment[]; dayStart: number; limit: number; now: number }) {
  const ref = useRef<HTMLElement>(null);
  const end = dayStart + 86_400_000;
  const paid = payments
    .filter(isPaid)
    .map((p) => ({ ts: Date.parse(p.resolvedAt ?? p.updatedAt ?? p.createdAt), amount: units(p.amount) }))
    .sort((a, b) => a.ts - b.ts);
  const rejected = payments.filter(isBlocked);

  const max = Math.max(limit * 1.15, 1);
  const x = (ts: number) => ((Math.min(Math.max(ts, dayStart), end) - dayStart) / (end - dayStart)) * W;
  const y = (v: number) => H - (Math.min(v, max) / max) * H;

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

  const ticks = [0, 6, 12, 18, 24].map((h) => ({ h, left: (h / 24) * 100, label: `${String(h).padStart(2, "0")}:00` }));

  return (
    <section ref={ref} data-panel className="rounded-card border border-line bg-surface p-5 sm:p-6">
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <h2 className="text-base font-semibold">Spend against the daily limit</h2>
        <div className="flex flex-wrap gap-4 text-xs text-muted">
          <span className="inline-flex items-center gap-1.5">
            <span className="h-0.5 w-4 bg-fg" /> Confirmed spend
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-0 w-4 border-t border-dashed border-bad" /> Limit {limit.toLocaleString()}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-0.5 bg-bad" /> Rejected payment
          </span>
        </div>
      </div>

      <div className="relative mt-6 h-56">
        <div className="grid-field absolute inset-0 rounded-lg" />
        <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="absolute inset-0 size-full overflow-visible" role="img" aria-label={`Spent ${cum} of ${limit} today, ${rejected.length} payments rejected.`}>
          <path data-area d={area} className="fill-fuse/25" />
          <line data-limit x1="0" x2={W} y1={y(limit)} y2={y(limit)} className="stroke-bad" strokeWidth="1.5" strokeDasharray="6 6" vectorEffect="non-scaling-stroke" />
          <path data-line d={d} fill="none" className="stroke-fg" strokeWidth="2" vectorEffect="non-scaling-stroke" />
          <line x1={nowX} x2={nowX} y1="0" y2={H} className="stroke-line-strong" strokeWidth="1" vectorEffect="non-scaling-stroke" />
          {rejected.map((p) => (
            <rect key={p.id} data-reject x={x(Date.parse(p.createdAt)) - 1.5} y={H - 18} width="3" height="18" className="fill-bad" />
          ))}
        </svg>
        <span className="absolute right-0 rounded bg-surface px-1 font-mono text-xs text-bad" style={{ top: `calc(${(y(limit) / H) * 100}% - 1.25rem)` }}>
          {limit.toLocaleString()}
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
      <p className="mt-3 text-xs text-faint">Times in UTC. The program's daily window resets at 00:00 UTC.</p>
    </section>
  );
}

/* ------------------------------------------------------------------ */
/* One breaker per on-chain rule. A breaker drops when its rule        */
/* rejected a payment today.                                           */
/* ------------------------------------------------------------------ */

function Lever({ tripped }: { tripped: boolean }) {
  return (
    <span className={cx("relative inline-block h-8 w-4 shrink-0 rounded-full border", tripped ? "border-bad bg-bad-dim" : "border-line-strong bg-raised")} aria-hidden="true">
      <span data-knob className={cx("absolute left-1/2 size-2.5 -translate-x-1/2 rounded-full transition-colors duration-300", tripped ? "bottom-1 bg-bad" : "top-1 bg-ok")} />
    </span>
  );
}

function Breakers({ policy, today, waiting }: { policy: Policy; today: Payment[]; waiting: number }) {
  const oc = policy.onChain;
  const trips = (...codes: string[]) => today.filter((p) => isBlocked(p) && p.reason && codes.includes(p.reason.code)).length;
  const largest = today.filter(isPaid).reduce((m, p) => (BigInt(p.amount) > m ? BigInt(p.amount) : m), 0n);
  const status = oc?.status ?? "unknown";
  const expiry = oc && oc.validUntil !== "9223372036854775807" ? new Date(Number(oc.validUntil) * 1000).toLocaleDateString() : "No expiry";

  const items: { name: string; value: string; detail: string; code: string; count: number; use?: number }[] = [
    {
      name: "Per payment",
      value: `${formatUnits(oc?.maxPerPayment, 6, 0)} max`,
      detail: `Largest today ${formatUnits(largest.toString())}`,
      code: "ExceedsPerPaymentLimit",
      count: trips("EXCEEDS_PER_PAYMENT_LIMIT"),
      use: units(largest.toString()) / Math.max(units(oc?.maxPerPayment), 1e-9),
    },
    {
      name: "Daily total",
      value: `${formatUnits(oc?.dailyLimit, 6, 0)} / UTC day`,
      detail: `${formatUnits(oc?.spentInDay)} used`,
      code: "ExceedsDailyLimit",
      count: trips("EXCEEDS_DAILY_LIMIT"),
      use: units(oc?.spentInDay) / Math.max(units(oc?.dailyLimit), 1e-9),
    },
    {
      name: "Lifetime",
      value: `${formatUnits(oc?.lifetimeLimit, 6, 0)} total`,
      detail: `${formatUnits(oc?.lifetimeSpent)} spent`,
      code: "ExceedsLifetimeLimit",
      count: trips("EXCEEDS_LIFETIME_LIMIT"),
      use: units(oc?.lifetimeSpent) / Math.max(units(oc?.lifetimeLimit), 1e-9),
    },
    {
      name: "Recipients",
      value: oc?.recipientMode === "unrestricted" ? "Unrestricted" : `${oc?.allowlist.length ?? 0} approved`,
      detail: waiting ? `${waiting} waiting for review` : "Others rejected",
      code: "RecipientNotAllowed",
      count: trips("RECIPIENT_NOT_ALLOWED"),
    },
    { name: "Validity window", value: expiry, detail: "Outside it, payments fail", code: "AuthorizationExpired", count: trips("AUTHORIZATION_EXPIRED", "AUTHORIZATION_NOT_YET_VALID") },
    {
      name: "Agent authority",
      value: status === "active" ? "Active" : status === "paused" ? "Paused" : status === "revoked" ? "Revoked" : "Unknown",
      detail: "Owner can pause or revoke",
      code: status === "revoked" ? "AgentRevoked" : "AgentPaused",
      count: trips("AGENT_PAUSED", "AGENT_REVOKED") + (status !== "active" ? 1 : 0),
    },
  ];

  return (
    <section aria-labelledby="breakers-title" data-panel>
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
        <h2 id="breakers-title" className="text-base font-semibold">
          Breakers
        </h2>
        <p className="text-sm text-muted">One per on-chain rule. A breaker drops when its rule rejected a payment today.</p>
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
