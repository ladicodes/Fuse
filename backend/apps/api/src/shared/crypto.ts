import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { getBase58Decoder } from "@solana/codecs-strings";

const base58 = getBase58Decoder();

/** Base58-encodes cryptographically secure random bytes. */
export function randomBase58(byteLength: number): string {
  return base58.decode(randomBytes(byteLength));
}

const LOWER_ALNUM = "abcdefghijklmnopqrstuvwxyz0123456789";

/** Unbiased random string over [a-z0-9] using rejection sampling via crypto.randomInt. */
export function randomLowerAlnum(length: number): string {
  let output = "";
  for (let i = 0; i < length; i += 1) {
    output += LOWER_ALNUM.charAt(randomInt(LOWER_ALNUM.length));
  }
  return output;
}

/**
 * Keyed digest for high-entropy bearer secrets (API keys, session tokens).
 *
 * The secrets are 256-bit random values, so a slow password hash adds no security; a keyed
 * HMAC-SHA256 means a database leak alone does not permit offline verification of guesses
 * and digests cannot be precomputed without the pepper. See docs/DECISIONS.md D-005.
 */
export function keyedDigest(pepper: string, secretValue: string, domain: string): string {
  return createHmac("sha256", pepper).update(domain).update("\u0000").update(secretValue).digest("hex");
}

/** Constant-time comparison of two hex digests of equal expected length. */
export function digestsEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "hex");
  const right = Buffer.from(b, "hex");
  if (left.length !== right.length || left.length === 0) {
    return false;
  }
  return timingSafeEqual(left, right);
}

/** SHA-256 hex digest of UTF-8 text (content fingerprints; not a secret derivation). */
export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}
