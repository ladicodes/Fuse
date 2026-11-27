/**
 * Shared example setup. Credentials come from the environment and a keypair FILE path — no keys
 * are embedded in examples. The keypair file uses the Solana CLI format (JSON array of 64 bytes);
 * in production use a wallet/KMS-backed FuseSigner instead.
 *
 *   FUSE_API_URL            e.g. http://127.0.0.1:3000
 *   FUSE_API_KEY            the agent's API key (fuse_ak_…)
 *   FUSE_AGENT_KEYPAIR_FILE path to the agent's delegated signer keypair
 *   FUSE_VAULT_ID, FUSE_MINT, FUSE_RECIPIENT
 */
import { readFileSync } from "node:fs";
import { createKeyPairFromBytes } from "@solana/kit";
import { FuseClient, type Payment, signerFromCryptoKeyPair } from "@fuse/sdk";

export function env(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.length === 0) throw new Error(`${name} is required`);
  return value;
}

export async function clientFromEnv(): Promise<FuseClient> {
  const bytes = new Uint8Array(JSON.parse(readFileSync(env("FUSE_AGENT_KEYPAIR_FILE"), "utf8")) as number[]);
  const keyPair = await createKeyPairFromBytes(bytes);
  return new FuseClient({ apiKey: env("FUSE_API_KEY"), baseUrl: env("FUSE_API_URL"), signer: await signerFromCryptoKeyPair(keyPair) });
}

export function describePayment(payment: Payment): string {
  const reason = payment.reason === null ? "" : ` reason=${payment.reason.code} (${payment.reason.guaranteed ? "enforced on-chain" : "Fuse check"})`;
  const sig = payment.confirmedSignature ?? payment.signature;
  return `payment ${payment.id} status=${payment.status} state=${payment.state} amount=${payment.amount}${reason}${sig === null ? "" : ` signature=${sig}`}`;
}

export const isMain = (url: string) => process.argv[1] !== undefined && url.endsWith(process.argv[1].split("/").pop() ?? "");
