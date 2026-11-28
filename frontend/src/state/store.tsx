import { createContext, useContext, useEffect, useMemo, useReducer, type ReactNode } from "react";
import { ADDR, PROGRAMS, randomSignature } from "../lib/addresses";
import { evaluate, rollWindow } from "../lib/engine";
import { uid, usdc } from "../lib/format";
import type { LedgerEntry, PaymentRequest, Policy, ReasonCode, SecurityEvent, Severity, Vault } from "../lib/types";

export interface State {
  policy: Policy;
  vault: Vault;
  ledger: LedgerEntry[];
  events: SecurityEvent[];
}

export type Action =
  | { type: "submit"; request: PaymentRequest; id?: string }
  | { type: "approve"; id: string; addToAllowlist: boolean }
  | { type: "reject"; id: string }
  | { type: "revoke" }
  | { type: "restore" }
  | { type: "updatePolicy"; policy: Policy }
  | { type: "deposit"; amount: number }
  | { type: "resetActivity" }
  | { type: "resetAll" };

const STORAGE_KEY = "fuse.console.v1";

export const DEFAULT_POLICY: Policy = {
  dailyLimit: 100,
  perTxLimit: 10,
  approvedTokens: ["USDC"],
  recipients: [
    { address: ADDR.scholar, label: "ScholarSearch API" },
    { address: ADDR.enrich, label: "DataEnrich API" },
    { address: ADDR.chain, label: "ChainMetrics API" },
  ],
  unapprovedRecipientMode: "require_approval",
  allowedPrograms: [PROGRAMS.token],
  revoked: false,
};

function seedState(): State {
  const now = Date.now();
  const hour = 3_600_000;
  const history: [number, number, string, string][] = [
    [5.6, 0.25, ADDR.scholar, "x402: scholarsearch /v1/search"],
    [5.1, 0.5, ADDR.enrich, "x402: dataenrich /v2/entities"],
    [3.4, 1.2, ADDR.chain, "x402: chainmetrics votes"],
    [2.2, 0.25, ADDR.scholar, "x402: scholarsearch /v1/search"],
    [1.3, 0.5, ADDR.enrich, "x402: dataenrich /v2/entities"],
  ];
  const ledger: LedgerEntry[] = history
    .map(([h, amount, recipient, memo]) => ({
      id: uid(),
      ts: now - h * hour,
      request: { amount, token: "USDC" as const, recipient, program: PROGRAMS.token, memo, origin: "x402 challenge" },
      decision: "authorized" as const,
      code: "Ok" as const,
      message: "All policy checks passed.",
      signature: randomSignature(),
    }))
    .reverse();
  const spent = history.reduce((s, [, a]) => s + a, 0);
  return {
    policy: DEFAULT_POLICY,
    vault: {
      address: ADDR.vault,
      owner: ADDR.owner,
      agent: ADDR.agent,
      token: "USDC",
      balance: 10_000 - spent,
      spentInWindow: spent,
      windowStart: now - 6 * hour,
    },
    ledger,
    events: [
      { id: uid(), ts: now - 6 * hour, severity: "info", kind: "vault.initialized", message: "Vault initialized with 10,000.00 USDC. Agent key delegated." },
      { id: uid(), ts: now - 6 * hour + 1000, severity: "info", kind: "policy.updated", message: "Policy set: 100 USDC/day, 10 USDC/tx, USDC only, 3 approved recipients." },
    ],
  };
}

const CRITICAL: ReasonCode[] = ["VaultRevoked", "UnknownProgram", "TokenNotApproved", "PerTxLimitExceeded"];

function ev(severity: Severity, kind: string, message: string, entryId?: string): SecurityEvent {
  return { id: uid(), ts: Date.now(), severity, kind, message, entryId };
}

function reducer(state: State, action: Action): State {
  const now = Date.now();
  switch (action.type) {
    case "submit": {
      const vault = rollWindow(state.vault, now);
      const result = evaluate(state.policy, vault, action.request);
      const entry: LedgerEntry = {
        id: action.id ?? uid(),
        ts: now,
        request: action.request,
        decision: result.decision,
        code: result.code,
        message: result.message,
        signature: result.decision === "authorized" ? randomSignature() : undefined,
      };
      const events: SecurityEvent[] = [];
      const amt = usdc(action.request.amount);
      if (result.decision === "authorized") {
        events.push(ev("info", "payment.authorized", `${amt} paid. ${action.request.memo}`, entry.id));
      } else if (result.decision === "pending") {
        events.push(ev("warn", "payment.held", `${amt} to an unapproved recipient is waiting for owner approval.`, entry.id));
      } else {
        const sev: Severity = CRITICAL.includes(result.code) ? "critical" : "warn";
        events.push(ev(sev, "payment.blocked", `${amt} blocked: ${result.code}. ${result.message}`, entry.id));
      }
      const recentBlocked = [entry, ...state.ledger].filter((e) => e.decision === "blocked" && now - e.ts < 60_000).length;
      const lastAnomaly = state.events.find((e) => e.kind === "agent.anomaly");
      if (result.decision === "blocked" && recentBlocked >= 3 && (!lastAnomaly || now - lastAnomaly.ts > 60_000)) {
        events.push(ev("critical", "agent.anomaly", `${recentBlocked} blocked attempts in 60s. The agent may be compromised. Consider emergency revocation.`));
      }
      return {
        ...state,
        vault:
          result.decision === "authorized"
            ? { ...vault, balance: vault.balance - action.request.amount, spentInWindow: vault.spentInWindow + action.request.amount }
            : vault,
        ledger: [entry, ...state.ledger].slice(0, 500),
        events: [...events.reverse(), ...state.events].slice(0, 500),
      };
    }
    case "approve": {
      const entry = state.ledger.find((e) => e.id === action.id);
      if (!entry || entry.decision !== "pending") return state;
      const vault = rollWindow(state.vault, now);
      const amount = entry.request.amount;
      let code: ReasonCode = "OwnerApproved";
      if (vault.spentInWindow + amount > state.policy.dailyLimit) code = "DailyLimitExceeded";
      else if (amount > vault.balance) code = "InsufficientVaultBalance";
      const ok = code === "OwnerApproved";
      const updated: LedgerEntry = {
        ...entry,
        decision: ok ? "approved" : "blocked",
        code,
        message: ok ? "Owner co-signed the release." : "Approval failed a policy check at execution time.",
        signature: ok ? randomSignature() : undefined,
        resolvedAt: now,
      };
      const recipients =
        ok && action.addToAllowlist && !state.policy.recipients.some((r) => r.address === entry.request.recipient)
          ? [...state.policy.recipients, { address: entry.request.recipient, label: "Approved recipient" }]
          : state.policy.recipients;
      return {
        ...state,
        policy: { ...state.policy, recipients },
        vault: ok ? { ...vault, balance: vault.balance - amount, spentInWindow: vault.spentInWindow + amount } : vault,
        ledger: state.ledger.map((e) => (e.id === entry.id ? updated : e)),
        events: [
          ev(ok ? "info" : "warn", ok ? "approval.granted" : "approval.failed", ok ? `Owner approved ${usdc(amount)}.${action.addToAllowlist ? " Recipient added to allowlist." : ""}` : `Approval of ${usdc(amount)} failed: ${code}.`, entry.id),
          ...state.events,
        ],
      };
    }
    case "reject": {
      const entry = state.ledger.find((e) => e.id === action.id);
      if (!entry || entry.decision !== "pending") return state;
      return {
        ...state,
        ledger: state.ledger.map((e) =>
          e.id === entry.id ? { ...e, decision: "rejected", code: "OwnerRejected", message: "Owner rejected the request.", resolvedAt: now } : e,
        ),
        events: [ev("info", "approval.rejected", `Owner rejected ${usdc(entry.request.amount)} to an unapproved recipient.`, entry.id), ...state.events],
      };
    }
    case "revoke":
      if (state.policy.revoked) return state;
      return {
        ...state,
        policy: { ...state.policy, revoked: true },
        events: [ev("critical", "vault.revoked", "Emergency revocation. The agent key can no longer move funds."), ...state.events],
      };
    case "restore":
      if (!state.policy.revoked) return state;
      return {
        ...state,
        policy: { ...state.policy, revoked: false },
        events: [ev("warn", "vault.restored", "Owner restored agent authority."), ...state.events],
      };
    case "updatePolicy":
      return {
        ...state,
        policy: action.policy,
        events: [ev("info", "policy.updated", describeChange(state.policy, action.policy)), ...state.events],
      };
    case "deposit":
      return {
        ...state,
        vault: { ...state.vault, balance: state.vault.balance + action.amount },
        events: [ev("info", "vault.deposit", `${usdc(action.amount)} deposited.`), ...state.events],
      };
    case "resetActivity": {
      const fresh = seedState();
      return { ...fresh, policy: state.policy, ledger: [], events: [ev("info", "vault.reset", "Demo vault reset to 10,000.00 USDC.")], vault: { ...fresh.vault, balance: 10_000, spentInWindow: 0, windowStart: now } };
    }
    case "resetAll":
      return seedState();
  }
}

function describeChange(a: Policy, b: Policy): string {
  const parts: string[] = [];
  if (a.dailyLimit !== b.dailyLimit) parts.push(`daily ${a.dailyLimit} to ${b.dailyLimit} USDC`);
  if (a.perTxLimit !== b.perTxLimit) parts.push(`per-tx ${a.perTxLimit} to ${b.perTxLimit} USDC`);
  if (a.approvedTokens.join() !== b.approvedTokens.join()) parts.push(`tokens: ${b.approvedTokens.join(", ") || "none"}`);
  if (a.recipients.length !== b.recipients.length) parts.push(`${b.recipients.length} approved recipients`);
  if (a.unapprovedRecipientMode !== b.unapprovedRecipientMode)
    parts.push(`unapproved recipients: ${b.unapprovedRecipientMode === "block" ? "block" : "require approval"}`);
  if (a.allowedPrograms.join() !== b.allowedPrograms.join()) parts.push(`${b.allowedPrograms.length} allowed programs`);
  return parts.length ? `Policy updated: ${parts.join("; ")}.` : "Policy saved with no changes.";
}

function load(): State {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as State;
      if (parsed?.policy && parsed?.vault && Array.isArray(parsed.ledger)) return parsed;
    }
  } catch {
    /* storage unavailable */
  }
  return seedState();
}

interface Ctx {
  state: State;
  dispatch: React.Dispatch<Action>;
}

const StoreContext = createContext<Ctx | null>(null);

export function StoreProvider({ children }: { children: ReactNode }) {
  const [state, dispatch] = useReducer(reducer, undefined, load);
  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch {
      /* storage unavailable */
    }
  }, [state]);
  const value = useMemo(() => ({ state, dispatch }), [state]);
  return <StoreContext.Provider value={value}>{children}</StoreContext.Provider>;
}

export function useStore() {
  const ctx = useContext(StoreContext);
  if (!ctx) throw new Error("useStore must be used inside StoreProvider");
  return ctx;
}

export function useDerived() {
  const { state } = useStore();
  const { ledger, policy, vault } = state;
  const now = Date.now();
  const v = rollWindow(vault, now);
  const today = ledger.filter((e) => now - e.ts < 86_400_000);
  return {
    vault: v,
    remaining: Math.max(0, policy.dailyLimit - v.spentInWindow),
    pending: ledger.filter((e) => e.decision === "pending"),
    blockedToday: today.filter((e) => e.decision === "blocked"),
    authorizedToday: today.filter((e) => e.decision === "authorized" || e.decision === "approved"),
    blockedValueToday: today.filter((e) => e.decision === "blocked").reduce((s, e) => s + e.request.amount, 0),
  };
}
