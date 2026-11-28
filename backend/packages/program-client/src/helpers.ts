import {
  type Address,
  type EncodedAccount,
  fixDecoderSize,
  getAddressDecoder,
  getAddressEncoder,
  getBytesDecoder,
  getI64Decoder,
  getStructDecoder,
  getU32Decoder,
  getU64Decoder,
  getU64Encoder,
  getU8Decoder,
  getUtf8Encoder,
  type ReadonlyUint8Array,
} from "@solana/kit";
import { FUSE_PROGRAM_ADDRESS, findPolicyPda, findReceiptPda, findVaultPda, findVaultTokenAccountPda } from "./generated/index.js";

// ------------------------------------------------------------------ PDAs

/** Vault PDA: ["vault", owner, vault_id u64 LE]. */
export async function findVaultAddress(owner: Address, vaultId: bigint, programAddress: Address = FUSE_PROGRAM_ADDRESS): Promise<Address> {
  const [address] = await findVaultPda({ owner, vaultId }, { programAddress });
  return address;
}

/** Vault token account PDA: ["vault_token", vault]. Its SPL authority is the vault PDA. */
export async function findVaultTokenAddress(vault: Address, programAddress: Address = FUSE_PROGRAM_ADDRESS): Promise<Address> {
  const [address] = await findVaultTokenAccountPda({ vault }, { programAddress });
  return address;
}

/** Policy PDA: ["policy", vault, agent_signer]. */
export async function findPolicyAddress(vault: Address, agent: Address, programAddress: Address = FUSE_PROGRAM_ADDRESS): Promise<Address> {
  const [address] = await findPolicyPda({ vault, agent }, { programAddress });
  return address;
}

/** Receipt PDA: ["receipt", vault, payment_id]. */
export async function findReceiptAddress(vault: Address, paymentId: ReadonlyUint8Array, programAddress: Address = FUSE_PROGRAM_ADDRESS): Promise<Address> {
  if (paymentId.length !== 32) {
    throw new Error("paymentId must be 32 bytes");
  }
  const [address] = await findReceiptPda({ vault, paymentId }, { programAddress });
  return address;
}

// ------------------------------------------------------------------ logical payment id

/** Domain separator of payment id derivation (versioned; see docs/PROTOCOL.md §5). */
export const PAYMENT_ID_DOMAIN = "fuse:payment:v1";

/**
 * Logical payment identifier, the replay-protection key of the receipt PDA:
 *
 *   payment_id = SHA-256( "fuse:payment:v1" ‖ 0x00 ‖ vault (32 bytes) ‖ agentId (UTF-8) ‖ 0x00 ‖ idempotencyKey (UTF-8) )
 *
 * `agentId` is the stable Fuse agent identifier (NOT the signer key), so the id survives key
 * rotation. The vault is part of the input and of the PDA seeds. Payment parameters are
 * deliberately NOT inputs: a retry of the same logical payment with different parameters maps to
 * the same receipt and therefore cannot settle a second time.
 */
export async function derivePaymentId(input: { vault: Address; agentId: string; idempotencyKey: string }): Promise<Uint8Array> {
  if (input.agentId.length === 0 || input.idempotencyKey.length === 0) {
    throw new Error("agentId and idempotencyKey are required");
  }
  const utf8 = getUtf8Encoder();
  const parts = [utf8.encode(PAYMENT_ID_DOMAIN), new Uint8Array([0]), getAddressEncoder().encode(input.vault), utf8.encode(input.agentId), new Uint8Array([0]), utf8.encode(input.idempotencyKey)];
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const buffer = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    buffer.set(part, offset);
    offset += part.length;
  }
  return new Uint8Array(await crypto.subtle.digest("SHA-256", buffer));
}

export function vaultIdBytes(vaultId: bigint): ReadonlyUint8Array {
  return getU64Encoder().encode(vaultId);
}

// ------------------------------------------------------------------ PaymentReceipt (not in the IDL)

/** sha256("account:PaymentReceipt")[0..8] — verified against real receipts in tests. */
export const PAYMENT_RECEIPT_DISCRIMINATOR = new Uint8Array([168, 198, 209, 4, 60, 235, 126, 109]);

export interface PaymentReceipt {
  version: number;
  bump: number;
  vault: Address;
  policy: Address;
  agent: Address;
  paymentId: ReadonlyUint8Array;
  mint: Address;
  amount: bigint;
  recipientTokenAccount: Address;
  recipientAuthority: Address;
  policyVersion: number;
  dayIndex: bigint;
  slot: bigint;
  unixTimestamp: bigint;
}

const receiptDecoder = getStructDecoder([
  ["discriminator", fixDecoderSize(getBytesDecoder(), 8)],
  ["version", getU8Decoder()],
  ["bump", getU8Decoder()],
  ["vault", getAddressDecoder()],
  ["policy", getAddressDecoder()],
  ["agent", getAddressDecoder()],
  ["paymentId", fixDecoderSize(getBytesDecoder(), 32)],
  ["mint", getAddressDecoder()],
  ["amount", getU64Decoder()],
  ["recipientTokenAccount", getAddressDecoder()],
  ["recipientAuthority", getAddressDecoder()],
  ["policyVersion", getU32Decoder()],
  ["dayIndex", getI64Decoder()],
  ["slot", getU64Decoder()],
  ["unixTimestamp", getI64Decoder()],
]);

/** Decodes a receipt, verifying program ownership and discriminator. Returns null otherwise. */
export function decodePaymentReceipt(
  account: Pick<EncodedAccount, "data" | "programAddress">,
  programAddress: Address = FUSE_PROGRAM_ADDRESS,
): PaymentReceipt | null {
  if (account.programAddress !== programAddress || account.data.length < 8) {
    return null;
  }
  for (let i = 0; i < 8; i += 1) {
    if (account.data[i] !== PAYMENT_RECEIPT_DISCRIMINATOR[i]) {
      return null;
    }
  }
  const { discriminator: _discriminator, ...receipt } = receiptDecoder.decode(account.data);
  return receipt;
}

// ------------------------------------------------------------------ program errors

/** Fuse program error names by code (6000 + declaration order). Kept in sync with the IDL by a test. */
export const FUSE_PROGRAM_ERROR_NAMES = [
  "UnsupportedAccountVersion",
  "NotVaultOwner",
  "VaultPaused",
  "VaultNotPaused",
  "AgentPaused",
  "AgentNotPaused",
  "AgentRevoked",
  "AuthorizationNotYetValid",
  "AuthorizationExpired",
  "ZeroAmount",
  "ExceedsPerPaymentLimit",
  "ExceedsDailyLimit",
  "ExceedsLifetimeLimit",
  "RecipientNotAllowed",
  "InvalidRecipientAccount",
  "InsufficientVaultBalance",
  "MintMismatch",
  "ArithmeticOverflow",
  "InvalidPolicyLimits",
  "InvalidValidityWindow",
  "AllowlistTooLong",
  "AllowlistDuplicate",
  "InvalidAllowlistEntry",
  "InvalidRecipientMode",
  "InvalidAgent",
  "UnsupportedOperation",
  "InvalidPaymentId",
  "PaymentAlreadyProcessed",
  "PolicyVaultMismatch",
  "PolicyAgentMismatch",
  "InvalidVaultTokenAccount",
  "InvalidSourceAccount",
  "PolicyVersionOverflow",
  "VaultAlreadyPaused",
  "AgentAlreadyPaused",
] as const;

export type FuseProgramErrorName = (typeof FUSE_PROGRAM_ERROR_NAMES)[number];

/** Anchor framework error codes observed as relevant for Fuse account validation. */
const ANCHOR_ERROR_NAMES: Record<number, string> = {
  101: "InstructionFallbackNotFound",
  102: "InstructionDidNotDeserialize",
  2000: "ConstraintMut",
  2001: "ConstraintHasOne",
  2002: "ConstraintSigner",
  2003: "ConstraintRaw",
  2004: "ConstraintOwner",
  2006: "ConstraintSeeds",
  2012: "ConstraintAddress",
  2014: "ConstraintTokenMint",
  2015: "ConstraintTokenOwner",
  3001: "AccountDiscriminatorNotFound",
  3002: "AccountDiscriminatorMismatch",
  3003: "AccountDidNotDeserialize",
  3005: "AccountNotEnoughKeys",
  3006: "AccountNotMutable",
  3007: "AccountOwnedByWrongProgram",
  3008: "InvalidProgramId",
  3010: "AccountNotSigner",
  3012: "AccountNotInitialized",
  2040: "ConstraintDuplicateMutableAccount",
};

export interface ProgramErrorInfo {
  code: number;
  source: "fuse" | "anchor" | "unknown";
  name: string;
}

/** Classifies a custom error code returned by the Fuse program instruction. */
export function describeProgramError(code: number): ProgramErrorInfo {
  const index = code - 6000;
  if (index >= 0 && index < FUSE_PROGRAM_ERROR_NAMES.length) {
    return { code, source: "fuse", name: FUSE_PROGRAM_ERROR_NAMES[index] ?? "Unknown" };
  }
  const anchor = ANCHOR_ERROR_NAMES[code];
  if (anchor !== undefined) {
    return { code, source: "anchor", name: anchor };
  }
  return { code, source: "unknown", name: `Custom(${String(code)})` };
}

export function fuseErrorCode(name: FuseProgramErrorName): number {
  return 6000 + FUSE_PROGRAM_ERROR_NAMES.indexOf(name);
}

/** Sentinel for "no expiry" in `validUntil` (i64::MAX). */
export const NO_EXPIRY = 9_223_372_036_854_775_807n;
