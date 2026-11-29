import { useEffect, useMemo, useRef, useState } from "react";
import { Link, NavLink, Outlet, useLocation, useNavigate } from "react-router";
import { CornerDownLeft, Power, RotateCcw, Search } from "lucide-react";
import { Logo } from "../components/Logo";
import { DemoWalletProvider, WalletButton } from "../components/DemoWallet";
import { RevokeControl } from "../components/shared";
import { Address, StatusDot, ThemeToggle, cx } from "../components/ui";
import { MOTION_OK, gsap, useGSAP } from "../lib/gsap";
import { num } from "../lib/format";
import { useDerived, useStore } from "../state/store";

const NAV = [
  { to: "/console", label: "Overview", end: true },
  { to: "/console/demo", label: "Simulator" },
  { to: "/console/policy", label: "Policy" },
  { to: "/console/approvals", label: "Approvals", badge: true },
  { to: "/console/activity", label: "Activity" },
  { to: "/console/events", label: "Events" },
  { to: "/console/integrations", label: "Integrations" },
  { to: "/console/live", label: "Live" },
];

/** Tab strip with a sliding underline that follows the active route. */
function Tabs() {
  const { pending } = useDerived();
  const location = useLocation();
  const wrap = useRef<HTMLDivElement>(null);
  const bar = useRef<HTMLSpanElement>(null);

  useGSAP(
    () => {
      const place = (animate: boolean) => {
        const el = wrap.current?.querySelector<HTMLElement>('a[aria-current="page"]');
        if (!el || !bar.current) return;
        const vars = { x: el.offsetLeft, width: el.offsetWidth, opacity: 1 };
        if (animate) gsap.to(bar.current, { ...vars, duration: 0.55, ease: "expo.out" });
        else gsap.set(bar.current, vars);
        el.scrollIntoView({ block: "nearest", inline: "nearest" });
      };
      const mm = gsap.matchMedia();
      mm.add(MOTION_OK, () => place(true));
      mm.add("(prefers-reduced-motion: reduce)", () => place(false));
      const onResize = () => place(false);
      window.addEventListener("resize", onResize);
      return () => window.removeEventListener("resize", onResize);
    },
    { dependencies: [location.pathname] },
  );

  return (
    <nav aria-label="Console" className="order-last -mx-4 w-screen overflow-x-auto border-t border-line px-4 sm:-mx-6 sm:px-6 lg:order-none lg:mx-0 lg:w-auto lg:border-0 lg:px-0">
      <div ref={wrap} className="relative flex h-12 items-stretch gap-1 lg:h-14">
        {NAV.map((n) => (
          <NavLink
            key={n.to}
            to={n.to}
            end={n.end}
            className={({ isActive }) =>
              cx(
                "relative inline-flex shrink-0 items-center gap-2 px-3 text-sm transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-fuse-ink",
                isActive ? "font-medium text-fg" : "text-muted hover:text-fg",
              )
            }
          >
            {n.label}
            {n.badge && pending.length > 0 && <span className="rounded-full bg-hold-dim px-1.5 font-mono text-xs leading-5 text-hold">{pending.length}</span>}
          </NavLink>
        ))}
        <span ref={bar} aria-hidden="true" className="absolute bottom-0 left-0 h-0.5 w-0 bg-fg opacity-0" />
      </div>
    </nav>
  );
}

/** One line of vault telemetry under the header. */
function StatusRail() {
  const { state, dispatch } = useStore();
  const { vault } = useDerived();
  const { policy } = state;
  if (policy.revoked) {
    return (
      <div data-rail className="flex flex-wrap items-center gap-x-4 gap-y-2 bg-bad px-4 py-2.5 text-sm text-on-bad sm:px-6 lg:px-10">
        <Power className="size-4 shrink-0" />
        <span className="flex-1 font-medium">Agent revoked. The vault rejects every instruction signed by the agent key.</span>
        <button onClick={() => dispatch({ type: "restore" })} className="rounded-full border border-current px-3 py-1 text-xs font-medium hover:bg-on-bad/10">
          Restore agent
        </button>
      </div>
    );
  }
  const pct = Math.min(1, vault.spentInWindow / policy.dailyLimit);
  return (
    <div data-rail className="scroll-thin flex items-center gap-6 overflow-x-auto border-b border-line bg-surface px-4 py-2 text-xs whitespace-nowrap text-muted sm:px-6 lg:px-10">
      <span className="inline-flex items-center gap-2 text-fg">
        <StatusDot tone="ok" /> Agent active
      </span>
      <span className="inline-flex items-center gap-2">
        Vault <Address value={vault.address} />
      </span>
      <span className="inline-flex items-center gap-2">
        Agent key <Address value={vault.agent} />
      </span>
      <span>
        <span className="font-mono text-fg">{num(vault.balance)}</span> USDC held
      </span>
      <span className="inline-flex items-center gap-2">
        <span className="font-mono text-fg">{num(vault.spentInWindow)}</span> / {num(policy.dailyLimit, 0)} spent today
        <span className="relative h-1 w-16 overflow-hidden rounded-full bg-raised">
          <span className={cx("absolute inset-y-0 left-0 rounded-full", pct >= 1 ? "bg-bad" : "bg-fuse")} style={{ width: `${pct * 100}%` }} />
        </span>
      </span>
      <span className="ml-auto inline-flex items-center gap-2" title="Policy checks run in the browser with the same rules as the program.">
        <StatusDot tone="fuse" /> Demo mode, simulated
      </span>
    </div>
  );
}

export function ConsoleLayout() {
  const [palette, setPalette] = useState(false);
  const { state } = useStore();
  const location = useLocation();
  const mainRef = useRef<HTMLElement>(null);
  // The live console shows real chain data; hide the simulator's rail and controls there.
  const live = location.pathname.startsWith("/console/live");

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPalette((p) => !p);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Route transition: headings, then panels, then rows.
  useGSAP(
    () => {
      const mm = gsap.matchMedia();
      mm.add(MOTION_OK, () => {
        const root = mainRef.current!;
        gsap
          .timeline()
          .from(root.querySelectorAll("[data-head] > *"), { y: 24, opacity: 0, duration: 0.7, stagger: 0.06, ease: "expo.out" })
          .from(root.querySelectorAll("section, [data-panel]"), { y: 36, opacity: 0, duration: 0.8, stagger: 0.06, ease: "expo.out" }, 0.05)
          .from(root.querySelectorAll("[data-row]"), { x: -14, opacity: 0, duration: 0.45, stagger: 0.02 }, 0.3);
      });
    },
    { dependencies: [location.pathname], revertOnUpdate: true },
  );

  useGSAP(
    () => {
      gsap.from("[data-rail]", { yPercent: -100, opacity: 0, duration: 0.45, ease: "expo.out" });
    },
    { dependencies: [state.policy.revoked] },
  );

  return (
    <DemoWalletProvider>
    <div className="min-h-dvh">
      <header className="sticky top-0 z-40 bg-bg">
        <div className="flex flex-wrap items-center gap-x-6 border-b border-line px-4 sm:px-6 lg:flex-nowrap lg:px-10">
          <Link to="/" className="flex h-14 items-center">
            <Logo />
          </Link>
          <Tabs />
          <div className="ml-auto flex h-14 items-center gap-1.5">
            <button
              onClick={() => setPalette(true)}
              className="inline-flex h-9 items-center gap-2 rounded-full px-3 text-sm text-muted transition-colors hover:bg-raised hover:text-fg focus-visible:outline-2 focus-visible:outline-fuse-ink"
              aria-label="Open command line"
            >
              <Search className="size-4" />
              <kbd className="hidden font-mono text-xs xl:inline">Ctrl K</kbd>
            </button>
            <ThemeToggle />
            {!live && <RevokeControl compact />}
            {!live && <WalletButton />}
          </div>
        </div>
        {!live && <StatusRail />}
      </header>

      <main ref={mainRef} className="px-4 py-8 sm:px-6 lg:px-10 lg:py-10">
        <Outlet />
      </main>
      {palette && <CommandPalette onClose={() => setPalette(false)} />}
    </div>
    </DemoWalletProvider>
  );
}

function CommandPalette({ onClose }: { onClose: () => void }) {
  const navigate = useNavigate();
  const { state, dispatch } = useStore();
  const [q, setQ] = useState("");
  const [i, setI] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  useEffect(() => inputRef.current?.focus(), []);
  useGSAP(() => {
    gsap.from(boxRef.current, { y: -12, scale: 0.97, opacity: 0, duration: 0.35, ease: "back.out(1.6)" });
    gsap.from(boxRef.current!.querySelectorAll("li"), { y: 8, opacity: 0, duration: 0.3, stagger: 0.02, delay: 0.05 });
  });

  const items = useMemo(() => {
    const all = [
      ...NAV.map((n) => ({ id: n.to, label: n.label, hint: "Page", icon: CornerDownLeft, run: () => navigate(n.to) })),
      state.policy.revoked
        ? { id: "restore", label: "Restore agent authority", hint: "Action", icon: RotateCcw, run: () => dispatch({ type: "restore" }) }
        : { id: "revoke", label: "Emergency revoke agent", hint: "Action", icon: Power, run: () => dispatch({ type: "revoke" }) },
      { id: "reset", label: "Reset demo vault", hint: "Action", icon: RotateCcw, run: () => dispatch({ type: "resetActivity" }) },
      { id: "home", label: "Back to landing page", hint: "Page", icon: CornerDownLeft, run: () => navigate("/") },
    ];
    const s = q.trim().toLowerCase();
    return s ? all.filter((x) => x.label.toLowerCase().includes(s)) : all;
  }, [q, state.policy.revoked, navigate, dispatch]);

  const run = (idx: number) => {
    const item = items[idx];
    if (!item) return;
    item.run();
    onClose();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center px-4 pt-24" role="dialog" aria-modal="true" aria-label="Command palette">
      <button className="absolute inset-0 bg-fg/40" aria-label="Close" onClick={onClose} />
      <div ref={boxRef} className="relative w-full max-w-lg overflow-hidden rounded-card border border-line bg-surface shadow-card">
        <div className="flex items-center gap-3 border-b border-line px-4">
          <Search className="size-4 text-muted" />
          <input
            ref={inputRef}
            value={q}
            onChange={(e) => {
              setQ(e.target.value);
              setI(0);
            }}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setI((x) => Math.min(items.length - 1, x + 1));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setI((x) => Math.max(0, x - 1));
              } else if (e.key === "Enter") run(i);
              else if (e.key === "Escape") onClose();
            }}
            placeholder="Jump to a page or run an action"
            className="h-14 flex-1 bg-transparent text-sm text-fg placeholder:text-faint"
          />
          <kbd className="rounded-md border border-line-strong px-1.5 font-mono text-micro text-muted">Esc</kbd>
        </div>
        <ul className="scroll-thin max-h-80 overflow-y-auto p-2">
          {items.length === 0 && <li className="px-3 py-6 text-center text-sm text-faint">No matches</li>}
          {items.map((it, idx) => (
            <li key={it.id}>
              <button
                onMouseEnter={() => setI(idx)}
                onClick={() => run(idx)}
                className={cx("flex h-11 w-full items-center gap-3 rounded-xl px-3 text-left text-sm", idx === i ? "bg-raised text-fg" : "text-muted")}
              >
                <it.icon className={cx("size-4", it.id === "revoke" ? "text-bad" : idx === i ? "text-fuse-ink" : "")} />
                <span className="flex-1">{it.label}</span>
                <span className="text-xs text-faint">{it.hint}</span>
                {idx === i && <CornerDownLeft className="size-3.5 text-faint" />}
              </button>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

export function PageHeader({ title, body, action, eyebrow }: { title: string; body?: string; action?: React.ReactNode; eyebrow?: string }) {
  return (
    <div data-head className="mb-8 flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
      <div className="min-w-0">
        {eyebrow && <p className="mb-2 text-sm font-medium text-fuse-ink">{eyebrow}</p>}
        <h1 className="font-display text-title font-semibold tracking-display text-fg">{title}</h1>
        {body && <p className="mt-2 max-w-2xl text-sm text-muted">{body}</p>}
      </div>
      {action}
    </div>
  );
}

