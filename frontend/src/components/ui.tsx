import type { ButtonHTMLAttributes, InputHTMLAttributes, ReactNode } from "react";
import { useState } from "react";
import { Check, Copy, Moon, Sun } from "lucide-react";
import type { Decision } from "../lib/types";
import { short } from "../lib/format";
import { useTheme } from "../lib/theme";

export function cx(...c: (string | false | null | undefined)[]) {
  return c.filter(Boolean).join(" ");
}

const focusRing = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-fuse-ink";

export function Card({ className, children }: { className?: string; children: ReactNode }) {
  return <section className={cx("rounded-card border border-line bg-surface shadow-card", className)}>{children}</section>;
}

export function CardHeader({ title, meta, action }: { title: ReactNode; meta?: ReactNode; action?: ReactNode }) {
  return (
    <header className="flex items-center justify-between gap-3 border-b border-line px-5 py-4">
      <div className="min-w-0">
        <h2 className="text-sm font-semibold text-fg">{title}</h2>
        {meta && <p className="mt-0.5 text-xs text-muted">{meta}</p>}
      </div>
      {action}
    </header>
  );
}

type Variant = "primary" | "secondary" | "ghost" | "danger";

export function Button({
  variant = "secondary",
  size = "md",
  className,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; size?: "sm" | "md" }) {
  return (
    <button
      {...rest}
      className={cx(
        "inline-flex shrink-0 items-center justify-center gap-2 rounded-full font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40",
        focusRing,
        size === "sm" ? "h-8 px-3.5 text-xs" : "h-11 px-5 text-sm",
        variant === "primary" && "bg-fg text-bg hover:bg-fg/85",
        variant === "secondary" && "border border-line-strong bg-surface text-fg hover:bg-raised",
        variant === "ghost" && "text-muted hover:bg-raised hover:text-fg",
        variant === "danger" && "bg-bad text-on-bad hover:bg-bad/90",
        className,
      )}
    />
  );
}

/** Round action with a caption, used on the vault slab. */
export function OrbAction({ icon, label, onClick, tone = "fuse" }: { icon: ReactNode; label: string; onClick?: () => void; tone?: "fuse" | "bad" | "ghost" }) {
  return (
    <button type="button" onClick={onClick} className={cx("group flex w-16 flex-col items-center gap-2 rounded-card sm:w-20", focusRing)}>
      <span
        data-orb
        className={cx(
          "grid size-12 place-items-center rounded-full transition-transform duration-200 group-hover:-translate-y-0.5 sm:size-14",
          tone === "fuse" && "bg-fuse text-on-fuse",
          tone === "bad" && "bg-bad text-on-bad",
          tone === "ghost" && "border border-line-strong bg-raised text-fg",
        )}
      >
        {icon}
      </span>
      <span className="text-center text-xs text-muted group-hover:text-fg">{label}</span>
    </button>
  );
}

const DECISION_STYLE: Record<Decision, string> = {
  authorized: "bg-ok-dim text-ok",
  approved: "bg-ok-dim text-ok",
  blocked: "bg-bad-dim text-bad",
  pending: "bg-hold-dim text-hold",
  rejected: "bg-raised text-muted",
};

const DECISION_LABEL: Record<Decision, string> = {
  authorized: "Authorized",
  approved: "Approved",
  blocked: "Blocked",
  pending: "Needs approval",
  rejected: "Rejected",
};

export function DecisionBadge({ decision }: { decision: Decision }) {
  return <span className={cx("inline-flex h-6 shrink-0 items-center rounded-full px-2.5 text-xs font-medium", DECISION_STYLE[decision])}>{DECISION_LABEL[decision]}</span>;
}

export function Chip({ children, className }: { children: ReactNode; className?: string }) {
  return <span className={cx("inline-flex h-7 items-center gap-1.5 rounded-full border border-line-strong px-3 text-xs text-muted", className)}>{children}</span>;
}

export function StatusDot({ tone = "ok" }: { tone?: "ok" | "bad" | "fuse" }) {
  return <span data-dot className={cx("inline-block size-2 rounded-full", tone === "ok" ? "bg-ok" : tone === "bad" ? "bg-bad" : "bg-fuse")} />;
}

export function Meter({ value, max, segments = 24 }: { value: number; max: number; segments?: number }) {
  const pct = max > 0 ? Math.min(1, value / max) : 0;
  const lit = Math.round(pct * segments);
  const color = pct >= 1 ? "bg-bad" : "bg-fuse";
  return (
    <div className="flex h-2 w-full gap-0.5" role="meter" aria-valuenow={value} aria-valuemin={0} aria-valuemax={max}>
      {Array.from({ length: segments }, (_, i) => (
        <span key={i} data-seg className={cx("h-full flex-1 rounded-sm transition-colors duration-300", i < lit ? color : "bg-tint/10")} />
      ))}
    </div>
  );
}

export function Ring({ value, max, size = 112, children }: { value: number; max: number; size?: number; children?: ReactNode }) {
  const r = 44;
  const c = 2 * Math.PI * r;
  const pct = max > 0 ? Math.min(1, value / max) : 0;
  return (
    <div className="relative shrink-0" style={{ width: size, height: size }}>
      <svg viewBox="0 0 100 100" className="size-full -rotate-90">
        <circle cx="50" cy="50" r={r} fill="none" className="stroke-raised" strokeWidth="7" />
        <circle data-ring cx="50" cy="50" r={r} fill="none" className="stroke-fuse" strokeWidth="7" strokeLinecap="round" strokeDasharray={`${c * pct} ${c}`} />
      </svg>
      <div className="absolute inset-0 grid place-items-center">{children}</div>
    </div>
  );
}

export function Toggle({ checked, onChange, label, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cx(
        "relative inline-flex h-6 w-10 shrink-0 items-center rounded-full border transition-colors disabled:opacity-40",
        focusRing,
        checked ? "border-fg bg-fg" : "border-line-strong bg-raised",
      )}
    >
      <span className={cx("inline-block size-4 rounded-full transition-transform", checked ? "translate-x-5 bg-bg" : "translate-x-1 bg-faint")} />
    </button>
  );
}

export function ThemeToggle() {
  const { theme, toggle } = useTheme();
  return (
    <button
      type="button"
      onClick={toggle}
      aria-label={theme === "light" ? "Switch to dark mode" : "Switch to light mode"}
      className={cx("grid size-9 place-items-center rounded-full text-muted transition-colors hover:bg-raised hover:text-fg", focusRing)}
    >
      {theme === "light" ? <Moon className="size-4" /> : <Sun className="size-4" />}
    </button>
  );
}

export function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <label className="block">
      <span className="text-xs font-medium text-muted">{label}</span>
      <div className="mt-1.5">{children}</div>
      {hint && <span className="mt-1.5 block text-xs text-faint">{hint}</span>}
    </label>
  );
}

const fieldCls =
  "h-11 w-full min-w-0 rounded-xl border border-line-strong bg-surface px-3.5 text-sm text-fg placeholder:text-faint transition-colors focus-visible:border-fg focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-fuse";

export function Input({ className, ...rest }: InputHTMLAttributes<HTMLInputElement>) {
  return <input {...rest} className={cx(fieldCls, className)} />;
}

export function Select({ className, children, ...rest }: React.SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select {...rest} className={cx(fieldCls, className)}>
      {children}
    </select>
  );
}

export function Address({ value, label, head = 4, tail = 4 }: { value: string; label?: string; head?: number; tail?: number }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      title={value}
      onClick={() => {
        navigator.clipboard?.writeText(value).then(
          () => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1200);
          },
          () => {},
        );
      }}
      className={cx("group inline-flex min-w-0 items-center gap-1.5 rounded font-mono text-xs text-muted hover:text-fg", focusRing)}
    >
      {label && <span className="truncate font-sans text-fg">{label}</span>}
      <span className="shrink-0">{short(value, head, tail)}</span>
      {copied ? <Check className="size-3 shrink-0 text-ok" /> : <Copy className="size-3 shrink-0 opacity-50 group-hover:opacity-100" />}
    </button>
  );
}

export function IconTile({ children, tone = "neutral" }: { children: ReactNode; tone?: "neutral" | "fuse" | "bad" | "ok" }) {
  return (
    <span
      className={cx(
        "grid size-10 shrink-0 place-items-center rounded-xl",
        tone === "neutral" && "bg-raised text-fg",
        tone === "fuse" && "bg-fuse text-on-fuse",
        tone === "bad" && "bg-bad-dim text-bad",
        tone === "ok" && "bg-ok-dim text-ok",
      )}
    >
      {children}
    </span>
  );
}

export function Empty({ icon, title, body }: { icon: ReactNode; title: string; body: string }) {
  return (
    <div className="flex flex-col items-center px-6 py-14 text-center">
      <IconTile>{icon}</IconTile>
      <p className="mt-4 text-sm font-medium text-fg">{title}</p>
      <p className="mt-1 max-w-sm text-sm text-muted">{body}</p>
    </div>
  );
}
