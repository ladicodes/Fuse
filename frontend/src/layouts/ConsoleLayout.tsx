import { useEffect, useMemo, useRef, useState } from "react";
import { Link, NavLink, Outlet, useLocation, useNavigate } from "react-router";
import { CornerDownLeft, ExternalLink, LogOut, Search } from "lucide-react";
import { Logo } from "../components/Logo";
import { ThemeToggle, cx } from "../components/ui";
import { MOTION_OK, gsap, useGSAP } from "../lib/gsap";
import { CLUSTER, explorerAddress } from "../live/api";
import { useLive } from "../live/session";

const PROGRAM_ID = "2D9rrDUKRz2wUQ6dCmQbvW4hVQ2Ye9c2XvU8QCJSg1n9";

const NAV = [
  { to: "/console", label: "Console", end: true },
  { to: "/console/integrations", label: "Integrations" },
];

/** Tab strip with a sliding underline that follows the active route. */
function Tabs() {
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
    <nav aria-label="Console" className="flex">
      <div ref={wrap} className="relative flex h-14 items-stretch gap-1">
        {NAV.map((n) => (
          <NavLink
            key={n.to}
            to={n.to}
            end={n.end}
            className={({ isActive }) =>
              cx(
                "relative inline-flex shrink-0 items-center px-3 text-sm transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-fuse-ink",
                isActive ? "font-medium text-fg" : "text-muted hover:text-fg",
              )
            }
          >
            {n.label}
          </NavLink>
        ))}
        <span ref={bar} aria-hidden="true" className="absolute bottom-0 left-0 h-0.5 w-0 bg-fg opacity-0" />
      </div>
    </nav>
  );
}

export function ConsoleLayout() {
  const [palette, setPalette] = useState(false);
  const location = useLocation();
  const mainRef = useRef<HTMLElement>(null);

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

  // Route transition: headings, then panels.
  useGSAP(
    () => {
      const mm = gsap.matchMedia();
      mm.add(MOTION_OK, () => {
        const root = mainRef.current!;
        gsap
          .timeline()
          .from(root.querySelectorAll("[data-head] > *"), { y: 24, opacity: 0, duration: 0.7, stagger: 0.06, ease: "expo.out" })
          .from(root.querySelectorAll("[data-panel]"), { y: 36, opacity: 0, duration: 0.8, stagger: 0.06, ease: "expo.out" }, 0.05);
      });
    },
    { dependencies: [location.pathname], revertOnUpdate: true },
  );

  return (
    <div className="min-h-dvh">
      <header className="sticky top-0 z-40 bg-bg">
        <div className="flex items-center gap-x-4 border-b border-line px-4 sm:gap-x-6 sm:px-6 lg:px-10">
          <Link to="/" className="flex h-14 items-center">
            <Logo />
          </Link>
          <Tabs />
          <div className="ml-auto flex h-14 items-center gap-1.5">
            <a
              href={explorerAddress(PROGRAM_ID)}
              target="_blank"
              rel="noreferrer"
              className="hidden items-center gap-1.5 rounded-full px-3 py-1.5 font-mono text-xs text-muted hover:bg-raised hover:text-fg md:inline-flex"
              title="Fuse program on Solana Explorer"
            >
              <span className="size-1.5 rounded-full bg-ok" /> {CLUSTER} <ExternalLink className="size-3" />
            </a>
            <button
              onClick={() => setPalette(true)}
              className="inline-flex h-9 items-center gap-2 rounded-full px-3 text-sm text-muted transition-colors hover:bg-raised hover:text-fg focus-visible:outline-2 focus-visible:outline-fuse-ink"
              aria-label="Open command line"
            >
              <Search className="size-4" />
              <kbd className="hidden font-mono text-xs xl:inline">Ctrl K</kbd>
            </button>
            <ThemeToggle />
          </div>
        </div>
      </header>

      <main ref={mainRef} className="px-4 py-8 sm:px-6 lg:px-10 lg:py-10">
        <Outlet />
      </main>
      {palette && <CommandPalette onClose={() => setPalette(false)} />}
    </div>
  );
}

function CommandPalette({ onClose }: { onClose: () => void }) {
  const navigate = useNavigate();
  const { signedIn, signOut } = useLive();
  const [q, setQ] = useState("");
  const [i, setI] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  useEffect(() => inputRef.current?.focus(), []);
  useGSAP(() => {
    gsap.from(boxRef.current, { y: -12, scale: 0.97, opacity: 0, duration: 0.35, ease: "back.out(1.6)" });
  });

  const items = useMemo(() => {
    const all = [
      ...NAV.map((n) => ({ id: n.to, label: n.label, hint: "Page", icon: CornerDownLeft, run: () => navigate(n.to) })),
      { id: "explorer", label: "Open the Fuse program on Explorer", hint: "Link", icon: ExternalLink, run: () => window.open(explorerAddress(PROGRAM_ID), "_blank", "noopener") },
      ...(signedIn ? [{ id: "signout", label: "Sign out", hint: "Action", icon: LogOut, run: () => void signOut() }] : []),
      { id: "home", label: "Back to landing page", hint: "Page", icon: CornerDownLeft, run: () => navigate("/") },
    ];
    const s = q.trim().toLowerCase();
    return s ? all.filter((x) => x.label.toLowerCase().includes(s)) : all;
  }, [q, navigate, signedIn, signOut]);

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
                <it.icon className={cx("size-4", idx === i ? "text-fuse-ink" : "")} />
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
