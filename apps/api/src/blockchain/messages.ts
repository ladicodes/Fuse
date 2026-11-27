import { createHash } from "node:crypto";
import {
  type Address,
  appendTransactionMessageInstructions,
  type Base64EncodedWireTransaction,
  compileTransaction,
  createNoopSigner,
  createTransactionMessage,
  getBase58Decoder,
  getBase58Encoder,
  getBase64Decoder,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getTransactionDecoder,
  type Instruction,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  type SignatureBytes,
  type Transaction,
  type TransactionMessageBytes,
} from "@solana/kit";
import { getPublicKeyFromAddress } from "@solana/addresses";
import { verifySignature } from "@solana/keys";

/**
 * Transaction message handling for the two-phase signing protocol (D-026):
 *
 * 1. Fuse compiles the message (fee payer = the required signer) and stores its exact bytes.
 * 2. The signer signs those bytes (Ed25519 over the message = the Solana transaction signature).
 * 3. Fuse accepts either the bare signature or a signed wire transaction; in both cases the
 *    signature is verified against the STORED bytes, and a wire transaction whose message differs
 *    by a single byte is rejected. The client therefore cannot substitute amount, recipient, mint,
 *    program, accounts or instructions after validation.
 */

export interface PreparedMessage {
  messageBytes: Uint8Array;
  messageBase64: string;
  messageHash: string;
  /** Unsigned wire transaction (zeroed signature slots) for wallets that sign whole transactions. */
  unsignedTransactionBase64: string;
  blockhash: string;
  lastValidBlockHeight: bigint;
}

export function prepareMessage(input: {
  feePayer: Address;
  instructions: Instruction[];
  blockhash: string;
  lastValidBlockHeight: bigint;
}): PreparedMessage {
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(createNoopSigner(input.feePayer), m),
    (m) =>
      setTransactionMessageLifetimeUsingBlockhash(
        { blockhash: input.blockhash as never, lastValidBlockHeight: input.lastValidBlockHeight },
        m,
      ),
    (m) => appendTransactionMessageInstructions(input.instructions, m),
  );
  const compiled = compileTransaction(message);
  const messageBytes = new Uint8Array(compiled.messageBytes);
  return {
    messageBytes,
    messageBase64: getBase64Decoder().decode(messageBytes),
    messageHash: sha256Hex(messageBytes),
    unsignedTransactionBase64: getBase64EncodedWireTransaction(compiled),
    blockhash: input.blockhash,
    lastValidBlockHeight: input.lastValidBlockHeight,
  };
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function decodeBase64(value: string): Uint8Array {
  return new Uint8Array(getBase64Encoder().encode(value));
}

async function verifyEd25519(signer: Address, signature: Uint8Array, messageBytes: Uint8Array): Promise<boolean> {
  if (signature.length !== 64) return false;
  try {
    const key = await getPublicKeyFromAddress(signer);
    return await verifySignature(key, signature as SignatureBytes, messageBytes);
  } catch {
    return false;
  }
}

export type SignatureCheck =
  | { ok: true; signature: string; wireTransaction: Base64EncodedWireTransaction }
  | { ok: false; reason: "TRANSACTION_SIGNATURE_INVALID" | "TRANSACTION_MESSAGE_MISMATCH"; detail: string };

/**
 * Accepts a signature (base58) or a signed wire transaction (base64) for the stored message and
 * returns the wire transaction to broadcast. The transaction must have exactly one required
 * signer (Fuse-prepared transactions always do), equal to `signer`.
 */
export async function acceptSignature(input: {
  storedMessageBase64: string;
  signer: Address;
  signature?: string | undefined;
  signedTransactionBase64?: string | undefined;
}): Promise<SignatureCheck> {
  const stored = decodeBase64(input.storedMessageBase64);
  let signatureBytes: Uint8Array;
  if (input.signedTransactionBase64 !== undefined) {
    let decoded: Transaction;
    try {
      decoded = getTransactionDecoder().decode(decodeBase64(input.signedTransactionBase64));
    } catch {
      return { ok: false, reason: "TRANSACTION_MESSAGE_MISMATCH", detail: "signedTransaction is not a valid wire transaction" };
    }
    if (!bytesEqual(new Uint8Array(decoded.messageBytes), stored)) {
      return { ok: false, reason: "TRANSACTION_MESSAGE_MISMATCH", detail: "the signed message differs from the prepared message" };
    }
    const signers = Object.keys(decoded.signatures);
    const provided = decoded.signatures[input.signer];
    if (signers.length !== 1 || provided === undefined || provided === null) {
      return { ok: false, reason: "TRANSACTION_SIGNATURE_INVALID", detail: "expected exactly one signature by the required signer" };
    }
    signatureBytes = new Uint8Array(provided);
  } else if (input.signature !== undefined) {
    try {
      signatureBytes = new Uint8Array(getBase58Encoder().encode(input.signature));
    } catch {
      return { ok: false, reason: "TRANSACTION_SIGNATURE_INVALID", detail: "signature is not base58" };
    }
  } else {
    return { ok: false, reason: "TRANSACTION_SIGNATURE_INVALID", detail: "signature or signedTransaction is required" };
  }
  if (!(await verifyEd25519(input.signer, signatureBytes, stored))) {
    return { ok: false, reason: "TRANSACTION_SIGNATURE_INVALID", detail: "signature does not verify for the prepared message and signer" };
  }
  const transaction = {
    messageBytes: stored as unknown as TransactionMessageBytes,
    signatures: { [input.signer]: signatureBytes as SignatureBytes },
  } as unknown as Transaction;
  const wireTransaction = getBase64EncodedWireTransaction(transaction);
  return { ok: true, signature: getBase58Decoder().decode(signatureBytes), wireTransaction };
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}
