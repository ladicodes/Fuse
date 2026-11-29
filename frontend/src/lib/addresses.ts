const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** Deterministic, base58-shaped placeholder address for demo data. */
export function demoAddress(seed: string, prefix = ""): string {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  let out = prefix;
  while (out.length < 44) {
    h ^= h << 13;
    h ^= h >>> 17;
    h ^= h << 5;
    out += ALPHABET[(h >>> 0) % 58];
  }
  return out;
}

export function randomSignature(): string {
  let s = "";
  const buf = new Uint32Array(88);
  crypto.getRandomValues(buf);
  for (const n of buf) s += ALPHABET[n % 58];
  return s;
}

export const PROGRAMS = {
  fuse: "Fuse1111111111111111111111111111111111111111",
  token: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  drainer: demoAddress("unknown-drainer-program", "Drn"),
  jupiter: "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4",
};

export const PROGRAM_LABELS: Record<string, string> = {
  [PROGRAMS.fuse]: "Fuse vault",
  [PROGRAMS.token]: "SPL Token",
  [PROGRAMS.drainer]: "Unverified program",
  [PROGRAMS.jupiter]: "Jupiter aggregator",
};

export const ADDR = {
  owner: demoAddress("org-treasury-owner"),
  agent: demoAddress("research-agent-key"),
  vault: demoAddress("fuse-vault-pda"),
  scholar: demoAddress("scholar-search-api"),
  enrich: demoAddress("data-enrich-api"),
  chain: demoAddress("chain-metrics-api"),
  attacker: demoAddress("attacker-wallet", "7xK"),
  lookalike: demoAddress("lookalike-wallet"),
};
