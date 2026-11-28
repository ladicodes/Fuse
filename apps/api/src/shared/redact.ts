/**
 * Secret redaction for logs, audit metadata and error messages.
 *
 * Two independent layers:
 * 1. Value scanning: any string containing a Fuse bearer credential (fuse_ak_… / fuse_sess_…)
 *    has the credential replaced, wherever it appears (URLs, messages, nested objects).
 * 2. Key-name scanning: object properties whose names indicate secret material are replaced
 *    wholesale, regardless of value format.
 */

export const REDACTED = "[REDACTED]";

const CREDENTIAL_PATTERN = /fuse_(ak|sess)_[A-Za-z0-9_-]+/g;
const BEARER_PATTERN = /(bearer\s+)[A-Za-z0-9._~+/=-]+/gi;
/** Third-party provider credentials (Anthropic, Firecrawl) — never logged even if echoed back. */
const PROVIDER_KEY_PATTERN = /\b(sk-ant-[A-Za-z0-9_-]{8,}|fc-[A-Za-z0-9]{16,})/g;

const SENSITIVE_KEY = /(authorization|cookie|password|passphrase|secret|token|api[-_]?key|private[-_]?key|pepper|seed|mnemonic|signature_secret)/i;

export function redactString(value: string): string {
  return value
    .replace(CREDENTIAL_PATTERN, (_match, kind: string) => `fuse_${kind}_${REDACTED}`)
    .replace(BEARER_PATTERN, (_match, prefix: string) => `${prefix}${REDACTED}`)
    .replace(PROVIDER_KEY_PATTERN, REDACTED);
}

/**
 * Stricter scrubbing for UNTRUSTED content that Fuse stores as evidence or forwards to an AI
 * provider: also removes material shaped like Solana secret keys (64-byte base58 strings and
 * 64-number JSON keypair arrays). Public signatures share the 64-byte base58 shape and are
 * removed too — acceptable for evidence excerpts, which never need them.
 */
const BASE58_64_BYTES = /\b[1-9A-HJ-NP-Za-km-z]{85,90}\b/g;
const KEYPAIR_ARRAY = /\[\s*(\d{1,3}\s*,\s*){63}\d{1,3}\s*\]/g;
export function scrubUntrusted(value: string): string {
  return redactString(value).replace(KEYPAIR_ARRAY, "[REDACTED_KEY_MATERIAL]").replace(BASE58_64_BYTES, "[REDACTED_KEY_MATERIAL]");
}

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY.test(key);
}

/** Deep-copies `value`, redacting sensitive keys and credential-shaped strings. Handles cycles. */
export function redactValue(value: unknown, seen: WeakSet<object> = new WeakSet()): unknown {
  if (typeof value === "string") {
    return redactString(value);
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((entry) => redactValue(entry, seen));
  }
  if (value instanceof Date) {
    return value;
  }
  if (value instanceof Error) {
    return {
      type: value.name,
      message: redactString(value.message),
      stack: value.stack === undefined ? undefined : redactString(value.stack),
    };
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    // Class instances (e.g. Fastify Request/Reply) are left intact: copying them would drop
    // prototype getters. Logging handles them with dedicated serializers (logger.ts).
    return value;
  }
  const output: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    output[key] = isSensitiveKey(key) ? REDACTED : redactValue(entry, seen);
  }
  return output;
}
