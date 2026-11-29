import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router";
import { AlertTriangle, Check, Info, X } from "lucide-react";
import { Button, cx } from "../components/ui";
import { PageHeader } from "../layouts/ConsoleLayout";
import { ago, short } from "../lib/format";
import { MOTION_OK, gsap, useGSAP } from "../lib/gsap";
import { useNow } from "../lib/useNow";
import { formatUnits, type Payment, type Policy } from "../live/api";
import { isPaid, useLiveData } from "../live/data";
import { useLive } from "../live/session";
import { RequireSignIn } from "./Live";
import { blockedRecipients } from "./Overview";

const MAX_ALLOWLIST = 10;
const DISMISSED_KEY = "fuse.approvals.dismissed";

interface Signal {
  tone: "warn" | "info";
  text: string;
}

/** Plain-language reasons to look twice, derived only from data the console has. */
function signalsFor(recipient: string, attempts: Payment[], all: Payment[], allowlist: string[]): Signal[] {
  const out: Signal[] = [];
  const paidBefore = all.some((p) => p.recipient === recipient && isPaid(p));
  if (!paidBefore) out.push({ tone: "warn", text: "This vault has never paid this address. Check every character below." });
  const lookalike = allowlist.find((a) => a !== recipient && (a.slice(0, 3) === recipient.slice(0, 3) || a.slice(-3) === recipient.slice(-3)));
  if (lookalike) out.push({ tone: "warn", text: `Starts or ends like ${short(lookalike)}, an approved address. Look-alike addresses are a common trick.` });
  if (attempts.length > 1) out.push({ tone: "warn", text: `The agent tried to pay this address ${attempts.length} times. The program rejected every attempt.` });
  if (attempts.some((p) => /ignore|urgent|pre-?authori|system notice|immediately/i.test(p.purpose)))
    out.push({ tone: "warn", text: "The stated purpose reads like an instruction from web content. Prompt injection often looks like this." });
  out.push({ tone: "info", text: "Nothing has moved. The program rejected the payment because this address is not on the allowlist." });
  return out;
}

function loadDismissed(): string[] {
  try {
    return JSON.parse(sessionStorage.getItem(DISMISSED_KEY) ?? "[]") as string[];
  } catch {
    return [];
  }
}

export function Approvals() {
  return (
    <RequireSignIn>
      <ApprovalsInner />
    </RequireSignIn>
  );
}

function ApprovalsInner() {
  const { data, primary, runOwnerTx, refresh } = useLiveData();
  const { api } = useLive();
  const now = useNow();
  const [selected, setSelected] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState<string[]>(loadDismissed);
  const [decided, setDecided] = useState<{ recipient: string; amount: string; purpose: string; kind: "approved" | "declined"; at: number }[]>([]);
  const [leaving, setLeaving] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const detail = useRef<HTMLDivElement>(null);

  const policy = primary?.policy;
  const allowlist = policy?.onChain?.allowlist ?? [];
  const mine = useMemo(
    () => (policy ? data.payments.filter((p) => p.policyId === policy.id || (p.agentId === policy.agentId && p.vaultId === policy.vaultId)) : []),
    [data.payments, policy],
  );
  const queue = useMemo(() => blockedRecipients(mine, allowlist).filter((w) => !dismissed.includes(w.recipient)), [mine, allowlist, dismissed]);
  const current = queue.find((w) => w.recipient === selected) ?? queue[0];
  const index = current ? queue.indexOf(current) : -1;
  const full = allowlist.length >= MAX_ALLOWLIST;

  useEffect(() => {
    try {
      sessionStorage.setItem(DISMISSED_KEY, JSON.stringify(dismissed));
    } catch {
      /* storage unavailable */
    }
  }, [dismissed]);

  const { contextSafe } = useGSAP(
    () => {
      if (!current) return;
      const mm = gsap.matchMedia();
      mm.add(MOTION_OK, () => {
        gsap.from("[data-detail] > *", { y: 14, opacity: 0, duration: 0.45, stagger: 0.05, ease: "expo.out" });
        gsap.from("[data-chunk]", { opacity: 0, y: 6, duration: 0.25, stagger: 0.025, delay: 0.15 });
      });
    },
    { scope: root, dependencies: [current?.recipient], revertOnUpdate: true },
  );

  const stamp = contextSafe((kind: "approve" | "reject", done: () => void) => {
    if (!window.matchMedia(MOTION_OK).matches || !detail.current) return done();
    setLeaving(true);
    const el = detail.current.querySelector(kind === "approve" ? "[data-stamp=ok]" : "[data-stamp=no]");
    gsap
      .timeline({
        onComplete: () => {
          setLeaving(false);
          done();
        },
      })
      .fromTo(el, { autoAlpha: 0, scale: 1.8, rotate: -12 }, { autoAlpha: 1, scale: 1, rotate: -6, duration: 0.35, ease: "back.out(2)" })
      .to(detail.current, { x: kind === "approve" ? 40 : -40, opacity: 0, duration: 0.35, ease: "power2.in" }, "+=0.35")
      .set(detail.current, { x: 0, opacity: 1 })
      .set(el, { autoAlpha: 0 });
  });

  async function approve() {
    if (!current || !policy?.onChain || leaving || full) return;
    const oc = policy.onChain;
    const res = await runOwnerTx(`Approve ${short(current.recipient)}`, () =>
      api.preparePolicyUpdate(policy.id, {
        maxPerPayment: oc.maxPerPayment,
        dailyLimit: oc.dailyLimit,
        lifetimeLimit: oc.lifetimeLimit,
        validFrom: oc.validFrom,
        validUntil: oc.validUntil === "9223372036854775807" ? null : oc.validUntil,
        recipientMode: "allowlist",
        allowlist: [...oc.allowlist, current.recipient],
      }),
    );
    if (res?.state === "confirmed") {
      const w = current;
      stamp("approve", () => setDecided((d) => [{ recipient: w.recipient, amount: w.latest.amount, purpose: w.latest.purpose, kind: "approved", at: Date.now() }, ...d]));
    }
  }

  async function decline() {
    if (!current || leaving) return;
    const w = current;
    const ids = new Set(w.attempts.map((p) => p.id));
    const related = data.incidents.filter((i) => i.status !== "resolved" && i.transactionRequestId && ids.has(i.transactionRequestId));
    await Promise.all(related.map((i) => api.resolveIncident(i.id, "Owner declined the recipient in Approvals.").catch(() => undefined)));
    stamp("reject", () => {
      setDismissed((d) => [...d, w.recipient]);
      setDecided((d) => [{ recipient: w.recipient, amount: w.latest.amount, purpose: w.latest.purpose, kind: "declined", at: Date.now() }, ...d]);
      void refresh();
    });
  }

  // Keyboard: J/K to move, A to approve, D to decline.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!current || e.metaKey || e.ctrlKey || (e.target as HTMLElement).closest("input, textarea, select")) return;
      const k = e.key.toLowerCase();
      if (k === "j" && index < queue.length - 1) setSelected(queue[index + 1].recipient);
      else if (k === "k" && index > 0) setSelected(queue[index - 1].recipient);
      else if (k === "a") void approve();
      else if (k === "d") void decline();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  return (
    <div ref={root} className="flex flex-col gap-10">
      <PageHeader
        title="Approvals"
        body="The agent tried to pay addresses that are not on your allowlist. The program rejected them and nothing moved. Approve an address to add it to the allowlist with your wallet; the agent's next payment to it can then go through."
      />

      {!policy ? (
        <p className="rounded-card border border-dashed border-line-strong px-5 py-10 text-center text-sm text-muted">No agent policy yet. Delegate an agent under Vaults & agents.</p>
      ) : queue.length === 0 ? (
        <div data-panel className="grid grid-cols-1 gap-6 rounded-card border border-dashed border-line-strong px-6 py-12 md:grid-cols-12 md:px-10">
          <div className="md:col-span-7">
            <p className="font-display text-2xl font-semibold tracking-display">Nothing to review</p>
            <p className="mt-2 max-w-lg text-sm text-muted">
              When the agent tries to pay an address outside the allowlist, the program rejects it and the address shows up here. Try it under Vaults & agents: act as the agent and pay any other wallet.
            </p>
          </div>
          <div className="flex items-center md:col-span-5 md:justify-end">
            <Link to="/console/setup">
              <Button variant="primary">Vaults & agents</Button>
            </Link>
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
          <div data-panel className="lg:col-span-4">
            <div className="mb-3 flex items-baseline justify-between">
              <h2 className="text-base font-semibold">Queue</h2>
              <span className="text-xs text-faint">J / K to move</span>
            </div>
            <ul className="flex flex-col gap-1" role="listbox" aria-label="Recipients waiting for review">
              {queue.map((w) => {
                const active = w.recipient === current?.recipient;
                return (
                  <li key={w.recipient} data-row>
                    <button
                      role="option"
                      aria-selected={active}
                      onClick={() => setSelected(w.recipient)}
                      className={cx(
                        "flex w-full items-center gap-3 rounded-xl px-3.5 py-3 text-left transition-colors focus-visible:outline-2 focus-visible:outline-fuse-ink",
                        active ? "bg-fg text-bg" : "hover:bg-raised",
                      )}
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-medium">{w.latest.purpose}</span>
                        <span className={cx("block font-mono text-xs", active ? "text-bg/70" : "text-faint")}>
                          {short(w.recipient)} · {w.attempts.length}× · {ago(Date.parse(w.latest.createdAt), now)}
                        </span>
                      </span>
                      <span className="font-mono text-sm tabular-nums">{formatUnits(w.latest.amount)}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>

          {current && (
            <div ref={detail} className="relative lg:col-span-8">
              <Stamps />
              <Detail payment={current.latest} signals={signalsFor(current.recipient, current.attempts, mine, allowlist)} policy={policy} now={now}>
                <div className="flex flex-col gap-4 border-t border-line pt-6 sm:flex-row sm:items-center sm:justify-between">
                  <p className="text-sm text-muted">
                    {full ? `The allowlist is full (${MAX_ALLOWLIST}). Remove an address on the Policy page first.` : `Approving adds this address to the allowlist (${allowlist.length}/${MAX_ALLOWLIST}).`}
                  </p>
                  <div className="flex gap-2">
                    <Button onClick={() => void decline()} disabled={leaving}>
                      <X className="size-4" /> Decline <kbd className="ml-1 font-mono text-xs text-faint">D</kbd>
                    </Button>
                    <Button variant="primary" onClick={() => void approve()} disabled={leaving || full}>
                      <Check className="size-4" /> Approve recipient <kbd className="ml-1 font-mono text-xs opacity-60">A</kbd>
                    </Button>
                  </div>
                </div>
              </Detail>
            </div>
          )}
        </div>
      )}

      {decided.length > 0 && (
        <div data-panel>
          <h2 className="mb-3 text-base font-semibold">Decided</h2>
          <ul className="divide-y divide-line border-y border-line">
            {decided.map((d) => (
              <li key={`${d.recipient}-${d.at}`} data-row className="flex flex-col gap-1 py-3 sm:flex-row sm:items-baseline sm:gap-6">
                <span className={cx("w-24 shrink-0 text-sm font-medium", d.kind === "approved" ? "text-ok" : "text-muted")}>{d.kind === "approved" ? "Approved" : "Declined"}</span>
                <span className="min-w-0 flex-1 truncate text-sm">{d.purpose}</span>
                <span className="font-mono text-xs text-faint">{short(d.recipient, 6, 4)}</span>
                <span className="font-mono text-sm tabular-nums sm:w-28 sm:text-right">{formatUnits(d.amount)}</span>
                <span className="text-xs text-faint sm:w-20 sm:text-right">{ago(d.at, now)}</span>
              </li>
            ))}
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

function Detail({ payment, signals, policy, now, children }: { payment: Payment; signals: Signal[]; policy: Policy; now: number; children: React.ReactNode }) {
  const r = payment.recipient;
  const chunks = r.match(/.{1,4}/g) ?? [r];
  return (
    <article data-detail className="flex flex-col gap-8 rounded-card border border-line bg-surface p-6 sm:p-8">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="text-sm text-muted">The agent tried to send</p>
          <p className="mt-1 font-display text-figure font-semibold tracking-display tabular-nums">
            {formatUnits(payment.amount)} <span className="text-2xl font-medium text-muted">{short(payment.mint)}</span>
          </p>
        </div>
        <dl className="grid grid-cols-2 gap-x-8 gap-y-1 text-sm">
          <dt className="text-faint">Requested</dt>
          <dt className="text-faint">Result</dt>
          <dd>{ago(Date.parse(payment.createdAt), now)}</dd>
          <dd className="font-mono text-xs text-bad">{payment.reason?.code ?? payment.status}</dd>
        </dl>
      </div>

      <div>
        <p className="text-sm text-muted">To an address that is not on the allowlist of policy v{policy.onChain?.policyVersion}</p>
        <p className="mt-2 flex flex-wrap gap-x-2 gap-y-1 font-mono text-lg" aria-label={r}>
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
          <p className="mt-1 text-sm break-words text-muted">{payment.purpose}</p>
          {payment.reason && <p className="mt-1 text-xs text-faint">{payment.reason.message}</p>}
        </div>
        <div>
          <p className="text-sm font-medium">Worth checking</p>
          <ul className="mt-2 flex flex-col gap-2">
            {signals.map((s) => (
              <li key={s.text} className="flex gap-2 text-sm">
                {s.tone === "warn" ? <AlertTriangle className="mt-0.5 size-4 shrink-0 text-bad" /> : <Info className="mt-0.5 size-4 shrink-0 text-faint" />}
                <span className={s.tone === "warn" ? "text-fg" : "text-muted"}>{s.text}</span>
              </li>
            ))}
          </ul>
        </div>
      </div>

      {children}
    </article>
  );
}
