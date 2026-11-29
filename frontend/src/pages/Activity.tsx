import { useState } from "react";
import { Activity as ActivityIcon, ExternalLink } from "lucide-react";
import { PageHeader } from "../layouts/ConsoleLayout";
import { Address, Card, Empty, cx } from "../components/ui";
import { explorerTx, formatUnits, type Payment } from "../live/api";
import { useLiveData } from "../live/data";
import { RequireSignIn } from "./Live";

type Filter = "all" | "confirmed" | "blocked" | "pending" | "failed";

const FILTERS: { id: Filter; label: string; match: (p: Payment) => boolean }[] = [
  { id: "all", label: "All", match: () => true },
  { id: "confirmed", label: "Paid", match: (p) => p.status === "confirmed" },
  { id: "blocked", label: "Rejected", match: (p) => p.status === "blocked" },
  { id: "pending", label: "Pending", match: (p) => p.status === "pending" || p.status === "unknown" },
  { id: "failed", label: "Failed on-chain", match: (p) => p.status === "failed" || p.status === "expired" },
];

const BADGE: Record<string, [string, string]> = {
  confirmed: ["Paid", "bg-ok-dim text-ok"],
  blocked: ["Rejected", "bg-bad-dim text-bad"],
  failed: ["Failed", "bg-bad-dim text-bad"],
  pending: ["Pending", "bg-hold-dim text-hold"],
  unknown: ["Checking chain", "bg-hold-dim text-hold"],
  expired: ["Expired", "bg-raised text-muted"],
};

export function Activity() {
  return (
    <RequireSignIn>
      <ActivityInner />
    </RequireSignIn>
  );
}

function ActivityInner() {
  const { data } = useLiveData();
  const [filter, setFilter] = useState<Filter>("all");
  const f = FILTERS.find((x) => x.id === filter)!;
  const rows = data.payments.filter(f.match);
  const allowed = new Set(data.policies.flatMap((p) => p.onChain?.allowlist ?? []));
  const agentName = (id: string) => data.agents.find((a) => a.id === id)?.name ?? "agent";

  return (
    <>
      <PageHeader title="Activity" body="Every payment an agent asked Fuse for, with the decision. A payment is paid only once it is confirmed on-chain." />
      <div className="mb-3 flex gap-1 overflow-x-auto pb-1" role="tablist">
        {FILTERS.map((x) => (
          <button
            key={x.id}
            role="tab"
            aria-selected={filter === x.id}
            onClick={() => setFilter(x.id)}
            className={cx("h-8 shrink-0 rounded-full px-3.5 text-sm transition-colors", filter === x.id ? "bg-raised text-fg" : "text-muted hover:text-fg")}
          >
            {x.label} <span className="font-mono text-xs text-faint">{data.payments.filter(x.match).length}</span>
          </button>
        ))}
      </div>
      <Card className="overflow-hidden">
        {rows.length === 0 ? (
          <Empty icon={<ActivityIcon className="size-6" />} title="No matching payments" body="Payments the agent requests through the Fuse API appear here." />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-3xl text-left text-sm">
              <thead className="border-b border-line text-xs text-muted">
                <tr>
                  <th className="px-4 py-2.5 font-medium">Time</th>
                  <th className="px-4 py-2.5 font-medium">Purpose</th>
                  <th className="px-4 py-2.5 font-medium">Recipient</th>
                  <th className="px-4 py-2.5 font-medium">Agent</th>
                  <th className="px-4 py-2.5 text-right font-medium">Amount</th>
                  <th className="px-4 py-2.5 font-medium">Result</th>
                  <th className="px-4 py-2.5 font-medium">Transaction</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {rows.map((p) => {
                  const [label, cls] = BADGE[p.status] ?? [p.status, "bg-raised text-muted"];
                  return (
                    <tr key={p.id} className="align-top">
                      <td className="whitespace-nowrap px-4 py-3 font-mono text-xs text-muted">{new Date(p.createdAt).toLocaleTimeString()}</td>
                      <td className="max-w-64 px-4 py-3">
                        <p className="truncate">{p.purpose}</p>
                      </td>
                      <td className="px-4 py-3">
                        <Address value={p.recipient} label={allowed.has(p.recipient) ? "Approved" : undefined} />
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 text-xs text-muted">{agentName(p.agentId)}</td>
                      <td className={cx("whitespace-nowrap px-4 py-3 text-right font-mono tabular-nums", (p.status === "blocked" || p.status === "failed") && "text-bad")}>{formatUnits(p.amount)}</td>
                      <td className="px-4 py-3">
                        <span className={cx("inline-flex h-6 shrink-0 items-center rounded-full px-2.5 text-xs font-medium", cls)}>{label}</span>
                        {p.reason && (
                          <p className="mt-1 font-mono text-xs text-faint">
                            {p.reason.code}
                            <span className={p.reason.guaranteed ? "text-bad" : "text-hold"}> · {p.reason.guaranteed ? "on-chain rule" : "Fuse backend"}</span>
                          </p>
                        )}
                      </td>
                      <td className="px-4 py-3 font-mono text-xs">
                        {p.confirmedSignature ? (
                          <a className="inline-flex items-center gap-1 underline" href={explorerTx(p.confirmedSignature)} target="_blank" rel="noreferrer">
                            {p.confirmedSignature.slice(0, 6)}…{p.confirmedSignature.slice(-6)} <ExternalLink className="size-3" />
                          </a>
                        ) : (
                          <span className="text-faint">—</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </>
  );
}
