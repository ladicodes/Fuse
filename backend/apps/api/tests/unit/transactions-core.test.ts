import { getTransferSolInstruction } from "@solana-program/system";
import {
  createNoopSigner,
  generateKeyPairSigner,
  getBase58Decoder,
  getBase64Decoder,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  signBytes,
} from "@solana/kit";
import { describe, expect, it } from "vitest";
import { intentHash } from "../../src/modules/transactions/intent.js";
import { acceptSignature, prepareMessage } from "../../src/blockchain/messages.js";
import { canTransition, PAYMENT_TRANSITIONS, TERMINAL_STATES, toPaymentStatus } from "../../src/modules/transactions/state-machine.js";
import { PAYMENT_STATES } from "../../src/db/schema.js";

const BLOCKHASH = "4sGjMW1sUnHzSxGspuhpqLDx6wiyjNtZAMdL4VZHirAn";

async function prepared() {
  const signer = await generateKeyPairSigner();
  const other = await generateKeyPairSigner();
  const message = prepareMessage({
    feePayer: signer.address,
    instructions: [getTransferSolInstruction({ source: createNoopSigner(signer.address), destination: other.address, amount: 1n })],
    blockhash: BLOCKHASH,
    lastValidBlockHeight: 100n,
  });
  return { signer, other, message };
}

describe("payment state machine", () => {
  it("defines transitions for every state and keeps terminal states terminal", () => {
    expect(Object.keys(PAYMENT_TRANSITIONS).sort()).toEqual([...PAYMENT_STATES].sort());
    for (const state of TERMINAL_STATES) expect(PAYMENT_TRANSITIONS[state]).toEqual([]);
  });

  it("never allows submission to be skipped or confirmation to be undone", () => {
    expect(canTransition("REQUESTED", "CONFIRMED")).toBe(false);
    expect(canTransition("AWAITING_SIGNATURE", "SUBMITTED")).toBe(true);
    expect(canTransition("SUBMITTED", "CONFIRMED")).toBe(true);
    expect(canTransition("CONFIRMED", "FAILED")).toBe(false);
    expect(canTransition("FAILED", "SUBMITTED")).toBe(false);
    expect(canTransition("BLOCKED", "AWAITING_SIGNATURE")).toBe(false);
    // UNKNOWN only resolves through observation, and never directly to a new signature.
    expect(canTransition("UNKNOWN", "AWAITING_SIGNATURE")).toBe(false);
    expect(canTransition("EXPIRED", "AWAITING_SIGNATURE")).toBe(true);
  });

  it("maps states to the coarse client status", () => {
    expect(toPaymentStatus("AWAITING_SIGNATURE")).toBe("pending");
    expect(toPaymentStatus("SUBMITTED")).toBe("pending");
    expect(toPaymentStatus("UNKNOWN")).toBe("unknown");
    expect(toPaymentStatus("BLOCKED")).toBe("blocked");
    expect(toPaymentStatus("CONFIRMED")).toBe("confirmed");
  });
});

describe("intent hashing", () => {
  it("changes when any payment parameter changes", () => {
    const base = { programId: "p", vault: "v", policy: "q", agentSigner: "a", mint: "m", recipient: "r", recipientTokenAccount: "t", amount: 5n, paymentId: "00", purpose: "x" };
    const h = intentHash(base);
    for (const change of [{ amount: 6n }, { recipient: "r2" }, { mint: "m2" }, { recipientTokenAccount: "t2" }, { purpose: "y" }, { vault: "v2" }]) {
      expect(intentHash({ ...base, ...change })).not.toBe(h);
    }
    expect(intentHash({ ...base })).toBe(h);
  });
});

describe("two-phase signature acceptance", () => {
  it("accepts a genuine signature over the stored message", async () => {
    const { signer, message } = await prepared();
    const signature = getBase58Decoder().decode(await signBytes(signer.keyPair.privateKey, message.messageBytes));
    const check = await acceptSignature({ storedMessageBase64: message.messageBase64, signer: signer.address, signature });
    expect(check.ok).toBe(true);
    if (check.ok) expect(check.signature).toBe(signature);
  });

  it("rejects a signature over a substituted message (e.g. changed amount or recipient)", async () => {
    const { signer, message } = await prepared();
    const tampered = new Uint8Array(message.messageBytes);
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 1; // last byte = instruction data
    const signature = getBase58Decoder().decode(await signBytes(signer.keyPair.privateKey, tampered));
    const check = await acceptSignature({ storedMessageBase64: message.messageBase64, signer: signer.address, signature });
    expect(check).toMatchObject({ ok: false, reason: "TRANSACTION_SIGNATURE_INVALID" });
  });

  it("rejects a signature by a different key", async () => {
    const { other, signer, message } = await prepared();
    const signature = getBase58Decoder().decode(await signBytes(other.keyPair.privateKey, message.messageBytes));
    expect((await acceptSignature({ storedMessageBase64: message.messageBase64, signer: signer.address, signature })).ok).toBe(false);
  });

  it("rejects a signed wire transaction whose message differs from the prepared one", async () => {
    const { signer, message } = await prepared();
    const otherMessage = prepareMessage({
      feePayer: signer.address,
      instructions: [getTransferSolInstruction({ source: createNoopSigner(signer.address), destination: signer.address, amount: 999n })],
      blockhash: BLOCKHASH,
      lastValidBlockHeight: 100n,
    });
    const sig = await signBytes(signer.keyPair.privateKey, otherMessage.messageBytes);
    const wire = getBase64EncodedWireTransaction({ messageBytes: otherMessage.messageBytes, signatures: { [signer.address]: sig } } as never);
    const check = await acceptSignature({ storedMessageBase64: message.messageBase64, signer: signer.address, signedTransactionBase64: wire });
    expect(check).toMatchObject({ ok: false, reason: "TRANSACTION_MESSAGE_MISMATCH" });
  });

  it("accepts a correctly signed wire transaction and rejects garbage", async () => {
    const { signer, message } = await prepared();
    const sig = await signBytes(signer.keyPair.privateKey, message.messageBytes);
    const wire = getBase64EncodedWireTransaction({ messageBytes: message.messageBytes, signatures: { [signer.address]: sig } } as never);
    expect((await acceptSignature({ storedMessageBase64: message.messageBase64, signer: signer.address, signedTransactionBase64: wire })).ok).toBe(true);
    const garbage = getBase64Decoder().decode(new Uint8Array([1, 2, 3]));
    expect((await acceptSignature({ storedMessageBase64: message.messageBase64, signer: signer.address, signedTransactionBase64: garbage })).ok).toBe(false);
    expect((await acceptSignature({ storedMessageBase64: message.messageBase64, signer: signer.address, signature: "0OIl" })).ok).toBe(false);
    expect(getBase64Encoder().encode(message.messageBase64).length).toBe(message.messageBytes.length);
  });
});
