import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

/**
 * SSRF guard for URLs that Fuse asks a provider to fetch. Firecrawl fetches from its own
 * infrastructure, but Fuse still refuses unsafe destinations so the feature can never be
 * turned against internal networks, cloud metadata services or non-web schemes, and so the
 * policy stays correct if the fetcher is ever swapped for a local one.
 */
export type UrlCheck = { ok: true; url: URL } | { ok: false; reason: string };

const BLOCKED_HOSTNAMES = new Set(["localhost", "metadata.google.internal", "metadata", "instance-data", "kubernetes.default", "kubernetes.default.svc"]);
const BLOCKED_SUFFIXES = [".localhost", ".local", ".internal", ".lan", ".home", ".corp", ".intranet", ".private", ".svc", ".cluster.local"];

function ipv4ToInt(ip: string): number {
  return ip.split(".").reduce((acc, octet) => (acc << 8) + Number(octet), 0) >>> 0;
}

const V4_BLOCKS: [string, number][] = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];

export function isPrivateIp(ip: string): boolean {
  const version = isIP(ip);
  if (version === 4) {
    const value = ipv4ToInt(ip);
    return V4_BLOCKS.some(([base, bits]) => {
      const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
      return (value & mask) === (ipv4ToInt(base) & mask);
    });
  }
  if (version === 6) {
    const normalized = ip.toLowerCase();
    if (normalized === "::" || normalized === "::1") return true;
    const mapped = /^::(?:ffff:)?(\d+\.\d+\.\d+\.\d+)$/.exec(normalized);
    if (mapped?.[1] !== undefined) return isPrivateIp(mapped[1]);
    const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(normalized);
    if (mappedHex?.[1] !== undefined && mappedHex[2] !== undefined) {
      const high = parseInt(mappedHex[1], 16);
      const low = parseInt(mappedHex[2], 16);
      return isPrivateIp([high >> 8, high & 255, low >> 8, low & 255].join("."));
    }
    // Unique local fc00::/7, link-local fe80::/10, multicast ff00::/8, documentation 2001:db8::/32,
    // NAT64 64:ff9b::/96 (could reach IPv4 internals), deprecated site-local fec0::/10.
    return /^(f[cd]|fe[89ab]|ff|fe[cdef])/.test(normalized) || normalized.startsWith("2001:db8") || normalized.startsWith("64:ff9b");
  }
  return true; // not an IP literal we understand: refuse
}

export function checkUrlSyntax(raw: string): UrlCheck {
  if (raw.length > 2048) return { ok: false, reason: "URL is too long" };
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "URL is malformed" };
  }
  if (url.protocol !== "https:") return { ok: false, reason: "only https URLs are allowed" };
  if (url.username !== "" || url.password !== "") return { ok: false, reason: "URLs with credentials are not allowed" };
  if (url.port !== "" && url.port !== "443") return { ok: false, reason: "non-standard ports are not allowed" };
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (host.length === 0) return { ok: false, reason: "URL has no host" };
  if (isIP(host) !== 0) return { ok: false, reason: "IP-literal hosts are not allowed" };
  // Integer / hex / octal IPv4 forms that some resolvers accept (e.g. 2130706433, 0x7f.1).
  if (/^(0x[0-9a-f]+|\d+)(\.(0x[0-9a-f]+|\d+)){0,3}$/i.test(host)) return { ok: false, reason: "numeric hosts are not allowed" };
  if (!host.includes(".")) return { ok: false, reason: "single-label hosts are not allowed" };
  if (BLOCKED_HOSTNAMES.has(host) || BLOCKED_SUFFIXES.some((suffix) => host.endsWith(suffix))) return { ok: false, reason: "internal hostnames are not allowed" };
  return { ok: true, url };
}

export type Resolver = (host: string) => Promise<string[]>;

export const systemResolver: Resolver = async (host) => (await lookup(host, { all: true, order: "verbatim" })).map((entry) => entry.address);

/** Syntax checks plus DNS resolution: every resolved address must be public. */
export async function checkUrl(raw: string, resolve: Resolver = systemResolver): Promise<UrlCheck> {
  const syntax = checkUrlSyntax(raw);
  if (!syntax.ok) return syntax;
  let addresses: string[];
  try {
    addresses = await resolve(syntax.url.hostname);
  } catch {
    return { ok: false, reason: "host does not resolve" };
  }
  if (addresses.length === 0) return { ok: false, reason: "host does not resolve" };
  if (addresses.some((address) => isPrivateIp(address))) return { ok: false, reason: "host resolves to a private, loopback, link-local or reserved address" };
  return syntax;
}
