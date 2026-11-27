import { randomBase58, randomLowerAlnum } from "./crypto.js";

/**
 * Bearer credential formats (docs/DECISIONS.md D-005).
 *
 *   Agent API key:  fuse_ak_<prefix:12 [a-z0-9]>_<secret: base58(32 random bytes)>
 *   User session:   fuse_sess_<secret: base58(32 random bytes)>
 *
 * The distinctive prefixes make credentials easy to recognise for secret scanners and for the
 * log redactor, and let the API reject the wrong credential type before any database lookup.
 * The API-key prefix is a public lookup identifier; the secret part carries 256 bits of entropy.
 */
export const API_KEY_TOKEN_PREFIX = "fuse_ak_";
export const SESSION_TOKEN_PREFIX = "fuse_sess_";

const API_KEY_PATTERN = /^fuse_ak_([a-z0-9]{12})_([1-9A-HJ-NP-Za-km-z]{32,44})$/;
const SESSION_TOKEN_PATTERN = /^fuse_sess_([1-9A-HJ-NP-Za-km-z]{32,44})$/;

export const API_KEY_DIGEST_DOMAIN = "fuse:agent-api-key:v1";
export const SESSION_DIGEST_DOMAIN = "fuse:user-session:v1";

export interface GeneratedApiKey {
  prefix: string;
  token: string;
}

export function generateApiKey(): GeneratedApiKey {
  const prefix = randomLowerAlnum(12);
  return { prefix, token: `${API_KEY_TOKEN_PREFIX}${prefix}_${randomBase58(32)}` };
}

export function parseApiKey(token: string): { prefix: string } | null {
  const match = API_KEY_PATTERN.exec(token);
  return match?.[1] === undefined ? null : { prefix: match[1] };
}

export function generateSessionToken(): string {
  return `${SESSION_TOKEN_PREFIX}${randomBase58(32)}`;
}

export function isWellFormedSessionToken(token: string): boolean {
  return SESSION_TOKEN_PATTERN.test(token);
}

/** Non-secret display form of an API key, e.g. `fuse_ak_ab12cd34ef56_…`. */
export function apiKeyHint(prefix: string): string {
  return `${API_KEY_TOKEN_PREFIX}${prefix}_…`;
}
