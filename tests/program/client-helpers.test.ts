import { readFileSync } from "node:fs";
import { address } from "@solana/kit";
import { describe, expect, it } from "vitest";
import { derivePaymentId, describeProgramError, FUSE_PROGRAM_ERROR_NAMES, fuseErrorCode, PAYMENT_RECEIPT_DISCRIMINATOR } from "@fuse/program-client";

const idl = JSON.parse(readFileSync(new URL("../../packages/program-client/idl/fuse.json", import.meta.url), "utf8")) as {
  errors: { code: number; name: string }[];
  accounts: { name: string; discriminator: number[] }[];
};
const toPascal = (name: string) => name.charAt(0).toUpperCase() + name.slice(1);

describe("program client helpers", () => {
  it("keeps the error-name table identical to the IDL (codes are a stable contract)", () => {
    expect(idl.errors.map((e) => e.code)).toEqual(FUSE_PROGRAM_ERROR_NAMES.map((_, i) => 6000 + i));
    expect(idl.errors.map((e) => toPascal(e.name))).toEqual([...FUSE_PROGRAM_ERROR_NAMES]);
    expect(describeProgramError(6011)).toEqual({ code: 6011, source: "fuse", name: "ExceedsDailyLimit" });
    expect(describeProgramError(2006).source).toBe("anchor");
    expect(describeProgramError(42).source).toBe("unknown");
    expect(fuseErrorCode("PaymentAlreadyProcessed")).toBe(6027);
  });

  it("derives deterministic, domain-separated 32-byte payment ids", async () => {
    const vault = address("2D9rrDUKRz2wUQ6dCmQbvW4hVQ2Ye9c2XvU8QCJSg1n9");
    const otherVault = address("11111111111111111111111111111111");
    const base = { vault, agentId: "agent-1", idempotencyKey: "task-1" };
    const a = await derivePaymentId(base);
    expect(a).toHaveLength(32);
    expect(await derivePaymentId(base)).toEqual(a);
    for (const variant of [
      { ...base, idempotencyKey: "task-2" },
      { ...base, agentId: "agent-2" },
      { ...base, vault: otherVault },
      // Separator prevents ambiguity: ("agent-1t","ask-1") must differ from ("agent-1","task-1").
      { ...base, agentId: "agent-1t", idempotencyKey: "ask-1" },
    ]) {
      expect(await derivePaymentId(variant)).not.toEqual(a);
    }
    await expect(derivePaymentId({ ...base, idempotencyKey: "" })).rejects.toThrow();
  });

  it("uses Anchor's account discriminator scheme for the receipt (sha256('account:PaymentReceipt')[0..8])", async () => {
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("account:PaymentReceipt")));
    expect(PAYMENT_RECEIPT_DISCRIMINATOR).toEqual(digest.slice(0, 8));
    // Same scheme reproduces the IDL's discriminators for the declared accounts.
    for (const account of idl.accounts) {
      const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`account:${account.name}`)));
      expect([...d.slice(0, 8)]).toEqual(account.discriminator);
    }
  });
});
