import { useState } from "react";
import { Power, RotateCcw } from "lucide-react";
import { PROGRAM_LABELS } from "../lib/addresses";
import { ago, short, usdc } from "../lib/format";
import type { LedgerEntry, Policy } from "../lib/types";
import { useStore } from "../state/store";
import { Button, cx } from "./ui";

export function recipientLabel(policy: Policy, address: string) {
  return policy.recipients.find((r) => r.address === address)?.label;
}

const STATUS_TEXT: Record<LedgerEntry["decision"], [string, string]> = {
  authorized: ["Paid", "text-ok"],
  approved: ["Paid", "text-ok"],
  blocked: ["Rejected", "text-bad"],
  pending: ["Held", "text-hold"],
  rejected: ["Declined", "text-muted"],
};

/** One line of the payment log: time, outcome, what, who, how much. */
export function ActivityRow({ entry, policy, now }: { entry: LedgerEntry; policy: Policy; now: number }) {
  const label = recipientLabel(policy, entry.request.recipient);
  const program = PROGRAM_LABELS[entry.request.program] ?? short(entry.request.program);
  const [status, tone] = STATUS_TEXT[entry.decision];
  const blocked = entry.decision === "blocked";
  return (
    <li data-row className="grid grid-cols-[4.5rem_1fr_auto] items-baseline gap-x-4 gap-y-0.5 px-5 py-3 sm:grid-cols-[4.5rem_5rem_1fr_auto]">
      <span className="font-mono text-xs text-faint" title={new Date(entry.ts).toLocaleString()}>
        {ago(entry.ts, now)}
      </span>
      <span className={cx("hidden text-sm font-medium sm:block", tone)}>{status}</span>
      <span className="min-w-0">
        <span className="block truncate text-sm text-fg">{entry.request.memo}</span>
        <span className="block truncate text-xs text-muted">
          <span className={cx("sm:hidden", tone)}>{status} · </span>
          {label ?? <span className="font-mono">{short(entry.request.recipient)}</span>} · {program}
          {entry.code !== "Ok" && entry.code !== "OwnerApproved" && <span className={cx("font-mono", tone)}> · {entry.code}</span>}
        </span>
      </span>
      <span className={cx("text-right font-mono text-sm tabular-nums", blocked ? "text-bad line-through" : "text-fg")}>
        {entry.request.amount.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
        <span className="ml-1 text-xs text-faint no-underline">{entry.request.token}</span>
      </span>
    </li>
  );
}

export function RevokeControl({ compact = false }: { compact?: boolean }) {
  const { state, dispatch } = useStore();
  const [confirming, setConfirming] = useState(false);
  const size = compact ? "sm" : "md";
  if (state.policy.revoked) {
    return (
      <Button size={size} onClick={() => dispatch({ type: "restore" })}>
        <RotateCcw className="size-4" /> Restore agent
      </Button>
    );
  }
  if (confirming) {
    return (
      <div className="flex items-center gap-2">
        <Button size={size} variant="ghost" onClick={() => setConfirming(false)}>
          Cancel
        </Button>
        <Button
          size={size}
          variant="danger"
          onClick={() => {
            dispatch({ type: "revoke" });
            setConfirming(false);
          }}
        >
          <Power className="size-4" /> Confirm revoke
        </Button>
      </div>
    );
  }
  return (
    <Button size={size} variant="danger" onClick={() => setConfirming(true)}>
      <Power className="size-4" /> {compact ? "Revoke" : "Revoke agent"}
    </Button>
  );
}

export function PolicyTable({ policy }: { policy: Policy }) {
  const rows: [string, string, string?][] = [
    ["Daily spending allowance", usdc(policy.dailyLimit, 0)],
    ["Maximum per transaction", usdc(policy.perTxLimit, 0)],
    ["Approved payment tokens", policy.approvedTokens.join(", ") || "None"],
    ["Approved recipients", `${policy.recipients.length} addresses`],
    ["Unapproved recipients", policy.unapprovedRecipientMode === "block" ? "Blocked" : "Require approval", policy.unapprovedRecipientMode === "block" ? "bad" : "hold"],
    ["Unknown program interactions", "Blocked", "bad"],
    ["Agent authority", policy.revoked ? "Revoked" : "Active", policy.revoked ? "bad" : "ok"],
  ];
  return (
    <dl className="divide-y divide-line">
      {rows.map(([k, v, tone]) => (
        <div key={k} data-row className="flex items-center justify-between gap-4 px-5 py-3">
          <dt className="text-sm text-muted">{k}</dt>
          <dd className={cx("text-right font-mono text-sm", tone === "bad" && "text-bad", tone === "hold" && "text-hold", tone === "ok" && "text-ok", !tone && "text-fg")}>{v}</dd>
        </div>
      ))}
    </dl>
  );
}
