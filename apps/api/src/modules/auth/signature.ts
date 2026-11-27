import { getPublicKeyFromAddress, isAddress, isOffCurveAddress } from "@solana/addresses";
import { getBase58Encoder } from "@solana/codecs-strings";
import { type SignatureBytes, verifySignature } from "@solana/keys";

const base58 = getBase58Encoder();

/**
 * Verifies an Ed25519 signature (base58) by `address` over the exact UTF-8 bytes of `message`.
 * Uses the platform WebCrypto Ed25519 implementation via @solana/keys.
 *
 * Returns false (never throws) for malformed addresses, malformed signatures, off-curve
 * addresses and signatures that do not verify, so callers have a single failure path.
 */
export async function verifyWalletSignature(address: string, message: string, signatureBase58: string): Promise<boolean> {
  if (!isAddress(address) || isOffCurveAddress(address)) {
    return false;
  }
  let signatureBytes: Uint8Array;
  try {
    signatureBytes = new Uint8Array(base58.encode(signatureBase58));
  } catch {
    return false;
  }
  if (signatureBytes.length !== 64) {
    return false;
  }
  try {
    const publicKey = await getPublicKeyFromAddress(address);
    return await verifySignature(publicKey, signatureBytes as SignatureBytes, new TextEncoder().encode(message));
  } catch {
    return false;
  }
}
