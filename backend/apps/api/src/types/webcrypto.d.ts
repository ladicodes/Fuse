import type { webcrypto } from "node:crypto";

/**
 * Node 24 exposes WebCrypto's CryptoKey/CryptoKeyPair as globals at runtime, and @solana/keys
 * types reference them as globals, but @types/node only declares them inside the `webcrypto`
 * namespace. Without these aliases the types silently degrade to `any` under skipLibCheck.
 * (Avoids pulling the whole DOM lib into a server project.)
 */
declare global {
  type CryptoKey = webcrypto.CryptoKey;
  type CryptoKeyPair = webcrypto.CryptoKeyPair;
}

export {};
