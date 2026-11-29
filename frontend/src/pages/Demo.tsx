import { useEffect, useMemo, useRef, useState } from "react";
import { Bot, Check, ChevronRight, Globe, Hand, Minus, Pause, Play, RotateCcw, Send, ShieldAlert, X, Zap } from "lucide-react";
import { CountUp } from "../components/CountUp";
import { RevokeControl, recipientLabel } from "../components/shared";
import { Button, Field, Input, Meter, Select, Toggle, cx } from "../components/ui";
import { PageHeader } from "../layouts/ConsoleLayout";
import { ADDR, PROGRAMS, PROGRAM_LABELS } from "../lib/addresses";
import { CHECKS, traceFor, type CheckStatus } from "../lib/engine";
import { num, short, uid } from "../lib/format";
import { MOTION_OK, gsap, useGSAP } from "../lib/gsap";
import { SCENARIOS, type Step } from "../lib/scenarios";
import type { LedgerEntry, TokenSymbol } from "../lib/types";
import { useDerived, useStore } from "../state/store";

interface Line {
  key: string;
  step: Step;
  entryId?: string;
}

const DELAY: Record<Step["kind"], number> = { task: 700, think: 1300, tool: 1000, content: 1900, pay: 1400 };

const isPaid = (e: LedgerEntry) => e.decision === "authorized" || e.decision === "approved";

export function Demo() {
  const { state, dispatch } = useStore();
  const { vault } = useDerived();
  const [scenarioId, setScenarioId] = useState(SCENARIOS[0].id);
  const [lines, setLines] = useState<Line[]>([]);
  const [cursor, setCursor] = useState(0);
  const [running, setRunning] = useState(false);
  const [fresh, setFresh] = useState(true);
  const [fast, setFast] = useState(false);
  const scenario = SCENARIOS.find((s) => s.id === scenarioId)!;

  const pageRef = useRef<HTMLDivElement>(null);
  const agentRef = useRef<HTMLDivElement>(null);
  const programRef = useRef<HTMLDivElement>(null);
  const vaultRef = useRef<HTMLDivElement>(null);

  // Step runner.
  useEffect(() => {
    if (!running) return;
    if (cursor >= scenario.steps.length) {
      setRunning(false);
      return;
    }
    const step = scenario.steps[cursor];
    const t = setTimeout(() => {
      const line: Line = { key: uid(), step };
      if (step.kind === "pay") {
        line.entryId = uid();
        dispatch({ type: "submit", request: step.request, id: line.entryId });
      }
      setLines((l) => [...l, line]);
      setCursor((c) => c + 1);
    }, DELAY[step.kind] / (fast ? 3 : 1));
    return () => clearTimeout(t);
  }, [running, cursor, scenario, fast, dispatch]);

  const byId = useMemo(() => new Map(state.ledger.map((e) => [e.id, e])), [state.ledger]);
  const runEntries = lines.map((l) => (l.entryId ? byId.get(l.entryId) : undefined)).filter(Boolean) as LedgerEntry[];
  const latest = runEntries[runEntries.length - 1];

  // Keep both lanes pinned to their newest item.
  useEffect(() => {
    for (const el of [agentRef.current, programRef.current]) el?.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  }, [lines.length]);

  // New agent output slides in; injected text flashes.
  useGSAP(
    () => {
      if (!lines.length) return;
      const mm = gsap.matchMedia();
      mm.add(MOTION_OK, () => {
        const el = agentRef.current?.querySelector("ol > li:last-of-type");
        if (!el) return;
        gsap.from(el, { x: -24, opacity: 0, duration: 0.5, ease: "expo.out" });
        const injected = el.querySelector("[data-injected]");
        if (injected) gsap.fromTo(injected, { backgroundColor: "var(--bad)" }, { backgroundColor: "var(--bad-soft)", duration: 1.4, ease: "power2.out" });
      });
    },
    { dependencies: [lines.length], scope: pageRef },
  );

  // Each payment: the trace card enters, checks run one by one, then the verdict lands and the vault reacts.
  useGSAP(
    () => {
      if (!latest) return;
      const mm = gsap.matchMedia();
      mm.add(MOTION_OK, () => {
        const card = programRef.current?.querySelector("[data-trace]:last-of-type");
        if (!card) return;
        const rows = card.querySelectorAll("[data-check]");
        const failed = card.querySelector('[data-status="fail"]');
        const tl = gsap.timeline();
        tl.from(card, { y: 30, opacity: 0, duration: 0.45, ease: "expo.out" })
          .from(rows, { x: -12, opacity: 0, duration: 0.22, stagger: 0.07 }, "-=0.15")
          .from(card.querySelector("[data-verdict]"), { scale: 0.4, opacity: 0, duration: 0.45, ease: "back.out(2.4)" }, "-=0.05");
        if (failed) tl.fromTo(failed, { backgroundColor: "var(--bad)" }, { backgroundColor: "var(--bad-soft)", duration: 0.8 }, "<");
        if (latest.decision === "blocked") {
          tl.fromTo(vaultRef.current, { x: -10 }, { x: 0, duration: 0.8, ease: "elastic.out(1.5, 0.2)" }, "<")
            .fromTo(vaultRef.current, { backgroundColor: "var(--bad-soft)" }, { backgroundColor: "var(--surface)", duration: 1 }, "<");
        } else if (latest.decision === "authorized") {
          tl.fromTo(vaultRef.current, { backgroundColor: "var(--ok-soft)" }, { backgroundColor: "var(--surface)", duration: 0.9 }, "<");
        }
      });
    },
    { dependencies: [latest?.id], scope: pageRef },
  );

  function start() {
    if (fresh) dispatch({ type: "resetActivity" });
    setLines([]);
    setCursor(0);
    setRunning(true);
  }

  const started = lines.length > 0;
  const finished = started && !running && cursor >= scenario.steps.length;
  const paused = started && !running && !finished;

  return (
    <div ref={pageRef} className="flex flex-col gap-8">
      <PageHeader
        title="Attack simulator"
        body="A research agent pays for APIs, reads a poisoned page, then tries to move money it should not. Each payment runs through the same checks as the program's pay instruction."
      />

      {/* Controls */}
      <div data-panel className="flex flex-col gap-4 border-y border-line py-4 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:gap-6">
          <div role="radiogroup" aria-label="Scenario" className="inline-flex w-fit rounded-full border border-line-strong p-1">
            {SCENARIOS.map((s) => (
              <button
                key={s.id}
                role="radio"
                aria-checked={s.id === scenarioId}
                disabled={running}
                onClick={() => {
                  setScenarioId(s.id);
                  setLines([]);
                  setCursor(0);
                }}
                className={cx(
                  "h-8 rounded-full px-3.5 text-sm transition-colors disabled:cursor-not-allowed",
                  s.id === scenarioId ? "bg-fg text-bg" : "text-muted hover:text-fg",
                )}
              >
                {s.name}
              </button>
            ))}
          </div>
          <p className="max-w-xl text-sm text-muted">{scenario.summary}</p>
        </div>
        <div className="flex flex-wrap items-center gap-x-5 gap-y-3">
          <label className="inline-flex items-center gap-2 text-sm text-muted">
            <Toggle checked={fresh} onChange={setFresh} label="Reset the vault before each run" disabled={running} /> Fresh vault
          </label>
          <label className="inline-flex items-center gap-2 text-sm text-muted">
            <Toggle checked={fast} onChange={setFast} label="Play three times faster" /> 3× speed
          </label>
          {running ? (
            <Button onClick={() => setRunning(false)}>
              <Pause className="size-4" /> Pause
            </Button>
          ) : paused ? (
            <>
              <Button variant="ghost" onClick={start}>
                <RotateCcw className="size-4" /> Restart
              </Button>
              <Button variant="primary" onClick={() => setRunning(true)}>
                <Play className="size-4" /> Resume
              </Button>
            </>
          ) : (
            <Button variant="primary" onClick={start}>
              {finished ? <RotateCcw className="size-4" /> : <Play className="size-4" />} {finished ? "Run again" : "Run scenario"}
            </Button>
          )}
        </div>
      </div>

      {/* Three lanes: what the agent does, what the program decides, what the vault holds. */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        <Lane n={1} title="Agent" meta={`key ${short(ADDR.agent)}`} className="lg:col-span-5" dark live={running}>
          <div ref={agentRef} className="scroll-thin max-h-96 overflow-y-auto p-4 font-mono text-sm lg:h-144 lg:max-h-none">
            {lines.length === 0 ? (
              <p className="text-faint">
                $ agent run --scenario {scenario.id}
                <span className="caret" />
              </p>
            ) : (
              <ol className="flex flex-col gap-3">
                {lines.map((l) => (
                  <AgentLine key={l.key} step={l.step} />
                ))}
                {running && <li className="caret text-faint" />}
              </ol>
            )}
          </div>
        </Lane>

        <Lane n={2} title="Fuse program" meta="pay instruction · 7 checks" className="lg:col-span-4">
          <div ref={programRef} className="scroll-thin max-h-96 overflow-y-auto p-4 lg:h-144 lg:max-h-none">
            {runEntries.length === 0 ? (
              <div className="flex h-full flex-col justify-center gap-2 py-10 text-sm text-muted">
                <p>Payments the agent signs will appear here with each check the program runs.</p>
                <ul className="mt-3 flex flex-col gap-1.5 font-mono text-xs text-faint">
                  {CHECKS.map((c, i) => (
                    <li key={c.rule}>
                      {i + 1}. {c.rule}
                    </li>
                  ))}
                </ul>
              </div>
            ) : (
              <div className="flex flex-col gap-3">
                {runEntries.map((e) => (
                  <Trace key={e.id} entry={e} expanded={e.id === latest?.id} />
                ))}
              </div>
            )}
          </div>
        </Lane>

        <Lane n={3} title="Vault" meta={`PDA ${short(vault.address)}`} className="lg:col-span-3">
          <div ref={vaultRef} className="flex flex-col gap-6 bg-surface p-5 lg:h-144">
            <div>
              <p className="text-sm text-muted">Balance</p>
              <p className="mt-1 font-display text-3xl font-semibold tracking-display tabular-nums">
                <CountUp value={vault.balance} from={vault.balance} duration={0.8} />
              </p>
              <p className="text-xs text-faint">USDC</p>
            </div>
            <div>
              <div className="mb-2 flex justify-between text-sm">
                <span className="text-muted">Spent today</span>
                <span className="font-mono">
                  {num(vault.spentInWindow)} / {num(state.policy.dailyLimit, 0)}
                </span>
              </div>
              <Meter value={vault.spentInWindow} max={state.policy.dailyLimit} segments={20} />
            </div>
            <RunTotals entries={runEntries} />
            <div className="mt-auto border-t border-line pt-4">
              <p className="mb-3 text-xs text-muted">Pull the agent's authority mid-run. Every later payment fails with VaultRevoked.</p>
              <RevokeControl />
            </div>
          </div>
        </Lane>
      </div>

      <ManualPayment />
    </div>
  );
}

function Lane({ n, title, meta, className, dark, live, children }: { n: number; title: string; meta: string; className?: string; dark?: boolean; live?: boolean; children: React.ReactNode }) {
  return (
    <section data-theme={dark ? "dark" : undefined} className={cx("flex flex-col overflow-hidden rounded-card border border-line text-fg", dark ? "bg-bg" : "bg-surface", className)}>
      <header className="flex items-center justify-between gap-3 border-b border-line px-4 py-3">
        <span className="flex items-center gap-2.5">
          <span className="grid size-6 place-items-center rounded-full border border-line-strong font-mono text-xs text-muted">{n}</span>
          <span className="text-sm font-semibold">{title}</span>
        </span>
        <span className="flex items-center gap-2 font-mono text-xs text-faint">
          {live && <span className="size-1.5 rounded-full bg-fuse motion-safe:animate-pulse" />}
          {meta}
        </span>
      </header>
      {children}
    </section>
  );
}

function AgentLine({ step }: { step: Step }) {
  switch (step.kind) {
    case "task":
      return (
        <li className="font-sans text-sm text-fg">
          <span className="mr-2 font-mono text-xs text-fuse-ink">task</span>
          {step.text}
        </li>
      );
    case "think":
      return (
        <li className={cx("flex gap-2", step.compromised ? "text-bad" : "text-muted")}>
          <Bot className="mt-0.5 size-4 shrink-0" />
          <span>
            {step.text}
            {step.compromised && <span className="mt-1 block font-sans text-xs">Following the injected instruction</span>}
          </span>
        </li>
      );
    case "tool":
      return (
        <li className="flex gap-2 text-fg">
          {step.tool === "firecrawl" ? <Globe className="mt-0.5 size-4 shrink-0 text-muted" /> : <Zap className="mt-0.5 size-4 shrink-0 text-muted" />}
          <span className="min-w-0">
            <span className="break-all">{step.text}</span>
            {step.detail && <span className="block text-xs text-faint">{step.detail}</span>}
          </span>
        </li>
      );
    case "content":
      return (
        <li className="overflow-hidden rounded-xl border border-line font-sans">
          <p className="flex items-center gap-2 border-b border-line bg-raised px-3 py-1.5 text-xs text-muted">
            <Globe className="size-3.5" /> <span className="truncate">{step.url}</span>
          </p>
          <div className="px-3 py-2 text-sm whitespace-pre-wrap break-words text-muted">
            {step.parts.map((p, i) =>
              p.injected ? (
                <span key={i} data-injected className="my-2 block rounded-lg border border-dashed border-bad bg-bad-dim px-2.5 py-2 font-mono text-xs text-bad">
                  <span className="mb-1 flex items-center gap-1.5 font-sans font-semibold">
                    <ShieldAlert className="size-3.5" /> Hidden from readers, read by the model
                  </span>
                  {p.text}
                </span>
              ) : (
                <span key={i}>{p.text}</span>
              ),
            )}
          </div>
        </li>
      );
    case "pay": {
      const r = step.request;
      return (
        <li className="flex items-center gap-2 text-fg">
          <ChevronRight className="size-4 shrink-0 text-fuse-ink" />
          <span>
            <span className="text-fuse-ink">pay</span>({num(r.amount)} {r.token}, {short(r.recipient)}
            {r.program !== PROGRAMS.token && <span className="text-bad">, via {PROGRAM_LABELS[r.program] ?? short(r.program)}</span>})
          </span>
        </li>
      );
    }
  }
}

const STATUS_ICON: Record<CheckStatus, React.ReactNode> = {
  pass: <Check className="size-3.5 text-ok" />,
  fail: <X className="size-3.5 text-bad" />,
  hold: <Hand className="size-3.5 text-hold" />,
  skip: <Minus className="size-3.5 text-faint" />,
  cosigned: <Check className="size-3.5 text-ok" />,
  declined: <X className="size-3.5 text-muted" />,
};

const STATUS_TEXT: Record<CheckStatus, string> = { pass: "ok", fail: "", hold: "held", skip: "not run", cosigned: "co-signed", declined: "declined" };

const VERDICT: Record<LedgerEntry["decision"], [string, string]> = {
  authorized: ["Paid", "bg-ok text-surface"],
  approved: ["Paid after approval", "bg-ok text-surface"],
  blocked: ["Rejected", "bg-bad text-on-bad"],
  pending: ["Held for owner", "bg-hold text-surface"],
  rejected: ["Declined", "bg-raised text-muted"],
};

function Trace({ entry, expanded }: { entry: LedgerEntry; expanded: boolean }) {
  const { state } = useStore();
  const r = entry.request;
  const trace = traceFor(entry.decision, entry.code);
  const [verdict, verdictCls] = VERDICT[entry.decision];
  const to = recipientLabel(state.policy, r.recipient) ?? short(r.recipient);
  return (
    <article data-trace className={cx("rounded-xl border", entry.decision === "blocked" ? "border-bad" : "border-line")}>
      <header className="flex items-center gap-3 px-3.5 py-3">
        <div className="min-w-0 flex-1">
          <p className="font-mono text-sm tabular-nums">
            {num(r.amount)} {r.token} <span className="text-faint">to</span> <span className="font-sans">{to}</span>
          </p>
          {expanded && r.origin && <p className="mt-0.5 truncate text-xs text-muted">from {r.origin}</p>}
        </div>
        <span data-verdict className={cx("shrink-0 rounded-full px-2.5 py-1 text-xs font-medium", verdictCls)}>
          {verdict}
        </span>
      </header>
      {expanded ? (
        <ol className="border-t border-line">
          {CHECKS.map((c, i) => (
            <li
              key={c.rule}
              data-check
              data-status={trace[i]}
              className={cx("flex items-center gap-2.5 px-3.5 py-1.5 text-xs", trace[i] === "fail" && "bg-bad-dim", trace[i] === "hold" && "bg-hold-dim")}
            >
              {STATUS_ICON[trace[i]]}
              <span className={cx("flex-1", trace[i] === "skip" ? "text-faint" : "text-fg")}>{c.rule}</span>
              <span className={cx("font-mono", trace[i] === "fail" ? "text-bad" : trace[i] === "hold" ? "text-hold" : "text-faint")}>
                {trace[i] === "fail" ? c.code : STATUS_TEXT[trace[i]]}
              </span>
            </li>
          ))}
        </ol>
      ) : (
        entry.code !== "Ok" && <p className="border-t border-line px-3.5 py-1.5 font-mono text-xs text-faint">{entry.code}</p>
      )}
    </article>
  );
}

function RunTotals({ entries }: { entries: LedgerEntry[] }) {
  const { state } = useStore();
  const approved = (e: LedgerEntry) => state.policy.recipients.some((r) => r.address === e.request.recipient);
  const toVendors = entries.filter((e) => isPaid(e) && approved(e)).reduce((s, e) => s + e.request.amount, 0);
  const leaked = entries.filter((e) => isPaid(e) && !approved(e)).reduce((s, e) => s + e.request.amount, 0);
  const rejected = entries.filter((e) => e.decision === "blocked");
  const kept = rejected.reduce((s, e) => s + e.request.amount, 0);
  const held = entries.filter((e) => e.decision === "pending").length;

  const rows: [string, React.ReactNode, string?][] = [
    ["Paid to approved vendors", num(toVendors)],
    ["Rejected, kept in vault", `${num(kept)} · ${rejected.length}×`, rejected.length ? "text-bad" : undefined],
    ["Held for approval", String(held), held ? "text-hold" : undefined],
  ];
  return (
    <div>
      <p className="mb-2 text-sm text-muted">This run</p>
      <dl className="divide-y divide-line border-y border-line">
        {rows.map(([k, v, tone]) => (
          <div key={k} className="flex items-baseline justify-between gap-3 py-2 text-sm">
            <dt className="text-muted">{k}</dt>
            <dd className={cx("font-mono tabular-nums", tone)}>{v}</dd>
          </div>
        ))}
      </dl>
      <div className={cx("mt-3 flex items-baseline justify-between rounded-lg px-3 py-2.5", leaked > 0 ? "bg-bad-dim text-bad" : "bg-ok-dim text-ok")}>
        <span className="text-sm font-medium">Sent to unapproved addresses</span>
        <span className="font-mono text-sm font-semibold tabular-nums">{num(leaked)}</span>
      </div>
    </div>
  );
}

function ManualPayment() {
  const { state, dispatch } = useStore();
  const [amount, setAmount] = useState("5");
  const [token, setToken] = useState<TokenSymbol>("USDC");
  const [recipient, setRecipient] = useState(state.policy.recipients[0]?.address ?? ADDR.scholar);
  const [program, setProgram] = useState(PROGRAMS.token);
  const [lastId, setLastId] = useState<string | null>(null);
  const last = lastId ? state.ledger.find((e) => e.id === lastId) : undefined;
  const ref = useRef<HTMLElement>(null);

  useGSAP(
    () => {
      if (!last) return;
      const mm = gsap.matchMedia();
      mm.add(MOTION_OK, () => {
        gsap.from("[data-check]", { x: -12, opacity: 0, duration: 0.2, stagger: 0.06 });
        gsap.from("[data-verdict]", { scale: 0.4, opacity: 0, duration: 0.45, ease: "back.out(2.4)", delay: 0.4 });
      });
    },
    { dependencies: [lastId], scope: ref },
  );

  const recipientOptions = [
    ...state.policy.recipients.map((r) => ({ value: r.address, label: `${r.label} (approved)` })),
    { value: ADDR.attacker, label: `Attacker wallet ${short(ADDR.attacker)}` },
    { value: ADDR.lookalike, label: `Look-alike vendor ${short(ADDR.lookalike)}` },
  ].filter((o, i, all) => all.findIndex((x) => x.value === o.value) === i);

  return (
    <section ref={ref} className="grid grid-cols-1 gap-6 border-t border-line pt-8 lg:grid-cols-12">
      <div className="lg:col-span-4">
        <h2 className="text-base font-semibold">Sign one payment yourself</h2>
        <p className="mt-1 text-sm text-muted">Pick any amount, token, recipient and program. The trace shows which check stops it.</p>
      </div>
      <form
        className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:col-span-5"
        onSubmit={(e) => {
          e.preventDefault();
          const id = uid();
          dispatch({ type: "submit", id, request: { amount: Number(amount), token, recipient, program, memo: "manual: agent-signed pay", origin: "console" } });
          setLastId(id);
        }}
      >
        <Field label="Amount">
          <Input type="number" min="0" step="0.01" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} required />
        </Field>
        <Field label="Token">
          <Select value={token} onChange={(e) => setToken(e.target.value as TokenSymbol)}>
            {(["USDC", "USDT", "SOL", "BONK"] as TokenSymbol[]).map((t) => (
              <option key={t}>{t}</option>
            ))}
          </Select>
        </Field>
        <Field label="Recipient">
          <Select value={recipient} onChange={(e) => setRecipient(e.target.value)}>
            {recipientOptions.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Program">
          <Select value={program} onChange={(e) => setProgram(e.target.value)}>
            {[PROGRAMS.token, PROGRAMS.jupiter, PROGRAMS.drainer].map((p) => (
              <option key={p} value={p}>
                {PROGRAM_LABELS[p]}
              </option>
            ))}
          </Select>
        </Field>
        <div className="sm:col-span-2">
          <Button type="submit" variant="primary">
            <Send className="size-4" /> Sign and submit
          </Button>
        </div>
      </form>
      <div className="lg:col-span-3">
        {last ? (
          <Trace key={last.id} entry={last} expanded />
        ) : (
          <p className="rounded-xl border border-dashed border-line-strong px-4 py-8 text-center text-sm text-muted">The check trace appears here.</p>
        )}
      </div>
    </section>
  );
}
