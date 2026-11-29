import { useState } from "react";
import { Bell, Download } from "lucide-react";
import { PageHeader } from "../layouts/ConsoleLayout";
import { Button, Card, Empty, cx } from "../components/ui";
import { ago } from "../lib/format";
import { useNow } from "../lib/useNow";
import type { Incident } from "../live/api";
import { useLiveData } from "../live/data";
import { useLive } from "../live/session";
import { ActivityFeed, RequireSignIn } from "./Live";

type Sev = Incident["severity"];

const SEV_STYLE: Record<Sev, string> = {
  info: "bg-raised text-muted",
  low: "bg-raised text-muted",
  medium: "bg-hold-dim text-hold",
  high: "bg-bad-dim text-bad",
  critical: "bg-bad-dim text-bad",
};

const ORIGIN_LABEL: Record<string, string> = {
  simulated_demonstration: "Demo content",
  onchain_failure: "Observed on-chain",
  backend_blocked: "Blocked by Fuse (backend)",
  deterministic_violation: "Policy violation (on-chain rule)",
  ai_flagged: "Flagged, not blocked",
};

export function Events() {
  return (
    <RequireSignIn>
      <EventsInner />
    </RequireSignIn>
  );
}

function EventsInner() {
  const { data, refresh } = useLiveData();
  const { api, orgId } = useLive();
  const now = useNow();
  const [sev, setSev] = useState<"all" | Sev>("all");
  const rows = sev === "all" ? data.incidents : data.incidents.filter((e) => e.severity === sev);

  function exportJson() {
    const blob = new Blob([JSON.stringify(data.incidents, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `fuse-security-incidents-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <>
      <PageHeader
        title="Security events"
        body="Incidents Fuse opened for blocked, suspicious or failed payments, stored in the Fuse database for your audit trail."
        action={
          <Button onClick={exportJson} disabled={data.incidents.length === 0}>
            <Download className="size-4" /> Export JSON
          </Button>
        }
      />
      <div className="mb-3 flex gap-1 overflow-x-auto pb-1">
        {(["all", "critical", "high", "medium", "low", "info"] as const).map((s) => (
          <button
            key={s}
            onClick={() => setSev(s)}
            className={cx("h-8 shrink-0 rounded-full px-3.5 text-sm capitalize transition-colors", sev === s ? "bg-raised text-fg" : "text-muted hover:text-fg")}
          >
            {s} <span className="font-mono text-xs text-faint">{s === "all" ? data.incidents.length : data.incidents.filter((e) => e.severity === s).length}</span>
          </button>
        ))}
      </div>
      <Card>
        {rows.length === 0 ? (
          <Empty icon={<Bell className="size-6" />} title="No incidents" body="Blocked or suspicious payment requests open an incident here." />
        ) : (
          <ol className="divide-y divide-line">
            {rows.map((e) => (
              <li key={e.id} className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 px-4 py-3 sm:grid-cols-[5.5rem_1fr_auto] sm:items-center">
                <span className={cx("inline-flex h-6 w-fit items-center rounded px-2 text-xs font-medium capitalize", SEV_STYLE[e.severity])}>{e.severity}</span>
                <div className="min-w-0">
                  <p className="font-mono text-xs text-faint">
                    {e.type} · {ORIGIN_LABEL[e.origin] ?? e.origin} · {e.occurrenceCount}×
                  </p>
                  <p className="text-sm break-words text-fg">{e.title}</p>
                </div>
                <div className="col-span-2 flex flex-wrap items-center gap-2 sm:col-span-1 sm:justify-end">
                  <span className="text-xs text-faint">
                    {e.status} · {ago(Date.parse(e.lastSeenAt), now)}
                  </span>
                  {e.status === "open" && (
                    <Button size="sm" variant="ghost" onClick={async () => { await api.acknowledgeIncident(e.id).catch(() => undefined); await refresh(); }}>
                      Acknowledge
                    </Button>
                  )}
                  {e.status !== "resolved" && (
                    <Button size="sm" variant="ghost" onClick={async () => { await api.resolveIncident(e.id).catch(() => undefined); await refresh(); }}>
                      Resolve
                    </Button>
                  )}
                </div>
              </li>
            ))}
          </ol>
        )}
      </Card>
      {orgId && (
        <div className="mt-8">
          <ActivityFeed orgId={orgId} />
        </div>
      )}
    </>
  );
}
