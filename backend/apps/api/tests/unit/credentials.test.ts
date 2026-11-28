import { describe, expect, it } from "vitest";
import {
  API_KEY_DIGEST_DOMAIN,
  apiKeyHint,
  generateApiKey,
  generateSessionToken,
  isWellFormedSessionToken,
  parseApiKey,
  SESSION_DIGEST_DOMAIN,
} from "../../src/shared/credentials.js";
import { digestsEqual, keyedDigest, randomLowerAlnum } from "../../src/shared/crypto.js";

describe("credential formats", () => {
  it("generates identifiable, parseable agent API keys", () => {
    const { prefix, token } = generateApiKey();
    expect(token).toMatch(/^fuse_ak_[a-z0-9]{12}_[1-9A-HJ-NP-Za-km-z]{32,44}$/);
    expect(parseApiKey(token)).toEqual({ prefix });
    expect(apiKeyHint(prefix)).toBe(`fuse_ak_${prefix}_…`);
  });

  it("produces unique keys and prefixes (CSPRNG sanity check)", () => {
    const keys = Array.from({ length: 2000 }, () => generateApiKey());
    expect(new Set(keys.map((key) => key.token)).size).toBe(keys.length);
    expect(new Set(keys.map((key) => key.prefix)).size).toBe(keys.length);
  });

  it.each([
    "",
    "fuse_ak_short_abc",
    "fuse_ak_ABCDEFGHIJKL_11111111111111111111111111111111",
    "fuse_sess_11111111111111111111111111111111",
    "sk_live_whatever",
    `fuse_ak_abcdefghijkl_${"0".repeat(40)}`,
  ])("rejects malformed API key %j", (token) => {
    expect(parseApiKey(token)).toBeNull();
  });

  it("generates well-formed session tokens distinct from API keys", () => {
    const token = generateSessionToken();
    expect(isWellFormedSessionToken(token)).toBe(true);
    expect(parseApiKey(token)).toBeNull();
    expect(isWellFormedSessionToken(generateApiKey().token)).toBe(false);
  });

  it("keyed digests depend on pepper and domain and never equal the secret", () => {
    const { token } = generateApiKey();
    const digest = keyedDigest("pepper-one-0123456789abcdef0123456789", token, API_KEY_DIGEST_DOMAIN);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(digest).not.toContain(token);
    expect(keyedDigest("pepper-two-0123456789abcdef0123456789", token, API_KEY_DIGEST_DOMAIN)).not.toBe(digest);
    expect(keyedDigest("pepper-one-0123456789abcdef0123456789", token, SESSION_DIGEST_DOMAIN)).not.toBe(digest);
  });

  it("compares digests in constant time and rejects malformed input", () => {
    const a = keyedDigest("p".repeat(32), "x", "d");
    expect(digestsEqual(a, a)).toBe(true);
    expect(digestsEqual(a, keyedDigest("p".repeat(32), "y", "d"))).toBe(false);
    expect(digestsEqual(a, a.slice(0, 32))).toBe(false);
    expect(digestsEqual("", "")).toBe(false);
  });

  it("random prefixes use only [a-z0-9]", () => {
    expect(randomLowerAlnum(500)).toMatch(/^[a-z0-9]{500}$/);
  });
});
