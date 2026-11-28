import { useState } from "react";
import { Bell, Download } from "lucide-react";
import { PageHeader } from "../layouts/ConsoleLayout";
import { Button, Card, Empty, cx } from "../components/ui";
import { ago, time } from "../lib/format";
import { useNow } from "../lib/useNow";
import type { Severity } from "../lib/types";
import { useStore } from "../state/store";

const SEV_STYLE: Record<Severity, string> = {
  info: "bg-raised text-muted",
  warn: "bg-hold-dim text-hold",
  critical: "bg-bad-dim text-bad",
};

export function Events() {
  const { state } = useStore();
  const now = useNow();
  const [sev, setSev] = useState<"all" | Severity>("all");
  const rows = sev === "all" ? state.events : state.events.filter((e) => e.severity === sev);

  function exportJson() {
    const blob = new Blob([JSON.stringify(state.events, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `fuse-security-events-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <>
      <PageHeader
        title="Security events"
        body="Program logs decoded into an audit trail. In production these stream to Supabase so your security team can alert on them."
        action={
          <Button onClick={exportJson} disabled={state.events.length === 0}>
            <Download className="size-4" /> Export JSON
          </Button>
        }
      />
      <div className="mb-3 flex gap-1 overflow-x-auto pb-1">
        {(["all", "critical", "warn", "info"] as const).map((s) => (
          <button
            key={s}
            onClick={() => setSev(s)}
            className={cx("h-8 shrink-0 rounded-full px-3.5 text-sm capitalize transition-colors", sev === s ? "bg-raised text-fg" : "text-muted hover:text-fg")}
          >
            {s} <span className="font-mono text-xs text-faint">{s === "all" ? state.events.length : state.events.filter((e) => e.severity === s).length}</span>
          </button>
        ))}
      </div>
      <Card>
        {rows.length === 0 ? (
          <Empty icon={<Bell className="size-6" />} title="No events" body="Policy decisions, approvals, and revocations are logged here." />
        ) : (
          <ol className="divide-y divide-line">
            {rows.map((e) => (
              <li key={e.id} className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 px-4 py-3 sm:grid-cols-[5.5rem_6rem_1fr_auto] sm:items-center">
                <span className={cx("inline-flex h-6 w-fit items-center rounded px-2 text-xs font-medium capitalize", SEV_STYLE[e.severity])}>{e.severity}</span>
                <span className="font-mono text-xs text-muted sm:order-none">{time(e.ts)}</span>
                <div className="col-span-2 min-w-0 sm:col-span-1">
                  <p className="font-mono text-xs text-faint">{e.kind}</p>
                  <p className="text-sm text-fg">{e.message}</p>
                </div>
                <span className="col-span-2 text-xs text-faint sm:col-span-1 sm:text-right">{ago(e.ts, now)}</span>
              </li>
            ))}
          </ol>
        )}
      </Card>
    </>
  );
}
