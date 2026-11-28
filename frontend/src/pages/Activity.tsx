import { useState } from "react";
import { Activity as ActivityIcon } from "lucide-react";
import { PageHeader } from "../layouts/ConsoleLayout";
import { recipientLabel } from "../components/shared";
import { Address, Card, DecisionBadge, Empty, cx } from "../components/ui";
import { PROGRAM_LABELS } from "../lib/addresses";
import { num, short, time } from "../lib/format";
import type { Decision } from "../lib/types";
import { useStore } from "../state/store";

const FILTERS: { id: "all" | Decision; label: string }[] = [
  { id: "all", label: "All" },
  { id: "authorized", label: "Authorized" },
  { id: "blocked", label: "Blocked" },
  { id: "pending", label: "Pending" },
  { id: "approved", label: "Approved" },
  { id: "rejected", label: "Rejected" },
];

export function Activity() {
  const { state } = useStore();
  const [filter, setFilter] = useState<"all" | Decision>("all");
  const rows = filter === "all" ? state.ledger : state.ledger.filter((e) => e.decision === filter);

  return (
    <>
      <PageHeader title="Activity" body="Every instruction the agent key submitted to the vault, with the program's decision." />
      <div className="mb-3 flex gap-1 overflow-x-auto pb-1" role="tablist">
        {FILTERS.map((f) => {
          const count = f.id === "all" ? state.ledger.length : state.ledger.filter((e) => e.decision === f.id).length;
          return (
            <button
              key={f.id}
              role="tab"
              aria-selected={filter === f.id}
              onClick={() => setFilter(f.id)}
              className={cx(
                "h-8 shrink-0 rounded-full px-3.5 text-sm transition-colors",
                filter === f.id ? "bg-raised text-fg" : "text-muted hover:text-fg",
              )}
            >
              {f.label} <span className="font-mono text-xs text-faint">{count}</span>
            </button>
          );
        })}
      </div>
      <Card className="overflow-hidden">
        {rows.length === 0 ? (
          <Empty icon={<ActivityIcon className="size-6" />} title="No matching activity" body="Run a scenario in the attack simulator to generate traffic." />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-3xl text-left text-sm">
              <thead className="border-b border-line text-xs text-muted">
                <tr>
                  <th className="px-4 py-2.5 font-medium">Time</th>
                  <th className="px-4 py-2.5 font-medium">Memo</th>
                  <th className="px-4 py-2.5 font-medium">Recipient</th>
                  <th className="px-4 py-2.5 font-medium">Program</th>
                  <th className="px-4 py-2.5 text-right font-medium">Amount</th>
                  <th className="px-4 py-2.5 font-medium">Result</th>
                  <th className="px-4 py-2.5 font-medium">Signature</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {rows.map((e) => (
                  <tr key={e.id} className="align-top">
                    <td className="whitespace-nowrap px-4 py-3 font-mono text-xs text-muted">{time(e.ts)}</td>
                    <td className="max-w-64 px-4 py-3">
                      <p className="truncate">{e.request.memo}</p>
                      {e.request.origin && <p className="truncate text-xs text-faint">{e.request.origin}</p>}
                    </td>
                    <td className="px-4 py-3">
                      <Address value={e.request.recipient} label={recipientLabel(state.policy, e.request.recipient)} />
                    </td>
                    <td className="whitespace-nowrap px-4 py-3 text-xs text-muted">{PROGRAM_LABELS[e.request.program] ?? short(e.request.program)}</td>
                    <td className={cx("whitespace-nowrap px-4 py-3 text-right font-mono tabular-nums", e.decision === "blocked" && "text-bad")}>
                      {num(e.request.amount)} {e.request.token}
                    </td>
                    <td className="px-4 py-3">
                      <DecisionBadge decision={e.decision} />
                      {e.code !== "Ok" && <p className="mt-1 font-mono text-xs text-faint">{e.code}</p>}
                    </td>
                    <td className="px-4 py-3 font-mono text-xs text-faint">{e.signature ? short(e.signature, 6, 6) : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </>
  );
}
