export function FuseMark({ className = "size-6" }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" className={className} aria-hidden="true">
      <rect x="5" y="11" width="22" height="10" rx="2.5" fill="none" stroke="currentColor" strokeWidth="2" />
      <path d="M1.5 16h3.5M27 16h3.5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
      <path d="M9 16h4l2-3.5 2 7 2-3.5h4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function Logo() {
  return (
    <span className="inline-flex items-center gap-2 text-fg">
      <FuseMark className="size-6 text-fuse-ink" />
      <span className="text-base font-semibold tracking-tight">Fuse</span>
    </span>
  );
}
