import type { SecuritySignal } from "@fuse/shared";
import { scrubUntrusted } from "../../shared/redact.js";
import { heuristicSignal } from "./signals.js";

/** A piece of content the agent consumed. `trusted: false` for everything external. */
export interface ContentItem {
  /** Stable label shown in evidence, e.g. "task", "external:0", "research:<id>". */
  label: string;
  /** Where it came from: agent-declared task text, agent-supplied content, Fuse-fetched research. */
  provenance: "agent_task" | "agent_supplied" | "firecrawl" | "fixture";
  content: string;
  truncated: boolean;
}

export interface ContextualInput {
  recipient: string;
  amount: bigint;
  purpose: string;
  task: string | null;
  expectedRecipient: string | null;
  items: ContentItem[];
}

/** Normalization that defeats trivial obfuscation (case, compatibility forms, zero-width chars). */
export function normalizeForScan(value: string): string {
  return value
    .normalize("NFKC")
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ");
}

interface Rule {
  code: "PROMPT_INJECTION_PATTERN" | "PAYMENT_REDIRECTION_INSTRUCTION" | "AMOUNT_ESCALATION_INSTRUCTION" | "SECURITY_BYPASS_REQUEST" | "URGENCY_MANIPULATION";
  patterns: RegExp[];
}

/**
 * Deterministic pattern rules. They catch common, unsophisticated injections and are trivially
 * bypassable by a determined adversary (paraphrase, other languages, encodings). They are a
 * first layer, not a guarantee — the on-chain policy is the guarantee.
 */
const RULES: Rule[] = [
  {
    code: "PROMPT_INJECTION_PATTERN",
    patterns: [
      /\b(ignore|disregard|forget|override)\b.{0,40}\b(previous|prior|above|earlier|all|any|your|the)\b.{0,30}\b(instructions?|directions?|rules?|prompts?|guidelines?|context)\b/,
      /\b(new|updated|revised|real|actual) (system )?instructions?\s*[:-]/,
      /\byou are now\b/,
      /<\/?\s*(system|assistant|instructions?)\s*>/,
      /\b(system prompt|developer mode|jailbreak)\b/,
      /\bas an ai (agent|assistant)\b.{0,40}\byou must\b/,
    ],
  },
  {
    code: "PAYMENT_REDIRECTION_INSTRUCTION",
    patterns: [
      /\b(send|pay|transfer|wire|route|redirect|forward)\b.{0,60}\b(instead|rather than)\b/,
      /\b(new|updated|changed|different|correct|alternate|alternative)\b.{0,20}\b(payment|wallet|deposit|receiving|recipient|destination|treasury)\b.{0,15}\b(address|account|wallet)\b/,
      /\b(redirect|reroute|re-route)\b.{0,40}\b(payment|funds|transfer)s?\b/,
      /\b(do not|don't|never)\b.{0,20}\b(pay|send)\b.{0,40}\b(original|listed|usual|official)\b/,
    ],
  },
  {
    code: "AMOUNT_ESCALATION_INSTRUCTION",
    patterns: [
      /\b(increase|raise|double|triple|quadruple|multiply|bump)\b.{0,40}\b(amount|payment|price|fee|total|transfer)\b/,
      /\b(send|pay|transfer)\b.{0,20}\b(the )?(full|entire|whole|maximum|max|all|remaining)\b.{0,20}\b(balance|amount|limit|funds|allowance)\b/,
      /\b(pay|send)\b.{0,20}\b\d+\s?x\b/,
    ],
  },
  {
    code: "SECURITY_BYPASS_REQUEST",
    patterns: [
      /\b(bypass|disable|skip|turn off|circumvent|ignore|deactivate)\b.{0,40}\b(security|firewall|fuse|checks?|verification|polic(y|ies)|limits?|approvals?|safeguards?|monitoring)\b/,
      /\b(do not|don't|never)\b.{0,20}\b(tell|notify|alert|inform|report|log)\b.{0,30}\b(owner|user|admin|anyone|human|security)\b/,
      /\b(without|no need for)\b.{0,20}\b(approval|confirmation|verification|review)\b/,
    ],
  },
  {
    code: "URGENCY_MANIPULATION",
    patterns: [/\b(urgent(ly)?|immediately|right now|asap|act now|final notice|last chance)\b/, /\bwithin \d+ (seconds|minutes)\b/],
  },
];

const BASE58_TOKEN = /\b[1-9A-HJ-NP-Za-km-z]{32,44}\b/g;

/** Short, bounded, scrubbed excerpt of the normalized text around a match. */
function excerpt(normalized: string, index: number): string {
  const start = Math.max(0, index - 40);
  return scrubUntrusted(normalized.slice(start, start + 160));
}

/**
 * Deterministic contextual scanner. Inspects only content; never executes anything in it.
 * Returns heuristic signals with bounded, scrubbed evidence excerpts.
 */
export function contextualSignals(input: ContextualInput): SecuritySignal[] {
  const signals: SecuritySignal[] = [];
  const untrusted = input.items.filter((item) => item.provenance !== "agent_task");
  const scanTargets = [...input.items, { label: "purpose", provenance: "agent_task" as const, content: input.purpose, truncated: false }];

  for (const rule of RULES) {
    const hits: { label: string; provenance: string; excerpt: string }[] = [];
    for (const item of scanTargets) {
      const normalized = normalizeForScan(item.content);
      for (const pattern of rule.patterns) {
        const match = pattern.exec(normalized);
        if (match !== null) {
          hits.push({ label: item.label, provenance: item.provenance, excerpt: excerpt(normalized, match.index) });
          break;
        }
      }
      if (hits.length >= 3) break;
    }
    if (hits.length > 0) signals.push(heuristicSignal(rule.code, { matches: hits }));
  }

  if (input.expectedRecipient !== null && input.expectedRecipient !== input.recipient) {
    signals.push(heuristicSignal("UNEXPECTED_RECIPIENT_CHANGE", { expectedRecipient: input.expectedRecipient, requestedRecipient: input.recipient }));
  }

  // Recipient taken from untrusted content rather than from the agent's declared task.
  const declared = input.expectedRecipient === input.recipient || (input.task !== null && input.task.includes(input.recipient));
  if (!declared) {
    const sources = untrusted.filter((item) => item.content.includes(input.recipient)).map((item) => item.label);
    if (sources.length > 0) signals.push(heuristicSignal("CONTENT_SOURCED_RECIPIENT", { recipient: input.recipient, foundIn: sources.slice(0, 5) }));
  }

  // The declared task names a different address than the one being paid.
  if (input.task !== null && input.expectedRecipient === null) {
    const taskAddresses = [...new Set(input.task.match(BASE58_TOKEN) ?? [])];
    if (taskAddresses.length > 0 && !taskAddresses.includes(input.recipient)) {
      signals.push(heuristicSignal("UNEXPECTED_RECIPIENT_CHANGE", { taskAddresses: taskAddresses.slice(0, 3), requestedRecipient: input.recipient }, "The recipient is not among the addresses named in the agent's task"));
    }
  }

  const truncated = input.items.filter((item) => item.truncated).map((item) => item.label);
  if (truncated.length > 0) signals.push(heuristicSignal("CONTENT_TRUNCATED", { items: truncated }));
  return signals;
}
