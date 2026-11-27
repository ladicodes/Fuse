/**
 * Financial amount representation for Fuse.
 *
 * Invariants (see docs/DECISIONS.md, D-007):
 * - Amounts are always integer base units of an SPL token (e.g. 1 USDC = 1_000_000 base units).
 * - In memory they are `bigint`. They are never JavaScript `number`s.
 * - Across JSON boundaries (API, SDK, webhooks) they are canonical decimal strings:
 *   no sign, no leading zeros (except "0"), no exponent, no decimal point, no whitespace.
 * - They are bounded by the SPL token amount type, an unsigned 64-bit integer.
 * - In PostgreSQL they are stored as NUMERIC(20,0) with a range CHECK constraint.
 */

/** Largest value representable by an SPL token amount (u64). */
export const U64_MAX = 18_446_744_073_709_551_615n;

/** A canonical, JSON-safe decimal string of integer base units. */
export type BaseUnitString = string & { readonly __brand: "BaseUnitString" };

const CANONICAL_BASE_UNITS = /^(0|[1-9][0-9]{0,19})$/;

export class AmountError extends Error {
  public readonly code: "INVALID_AMOUNT" | "AMOUNT_OUT_OF_RANGE" | "AMOUNT_OVERFLOW" | "AMOUNT_UNDERFLOW";

  public constructor(code: AmountError["code"], message: string) {
    super(message);
    this.name = "AmountError";
    this.code = code;
  }
}

/** True if `value` is a canonical base-unit string within the u64 range. */
export function isBaseUnitString(value: unknown): value is BaseUnitString {
  if (typeof value !== "string" || !CANONICAL_BASE_UNITS.test(value)) {
    return false;
  }
  return BigInt(value) <= U64_MAX;
}

/**
 * Parses a canonical base-unit string into a bigint.
 * Rejects numbers, floats, exponents, signs, whitespace, leading zeros and values above u64::MAX.
 */
export function parseBaseUnits(value: unknown): bigint {
  if (typeof value !== "string") {
    throw new AmountError("INVALID_AMOUNT", "Amount must be a decimal string of integer base units");
  }
  if (!CANONICAL_BASE_UNITS.test(value)) {
    throw new AmountError(
      "INVALID_AMOUNT",
      "Amount must be a canonical non-negative integer string without sign, decimals, exponent or leading zeros",
    );
  }
  const parsed = BigInt(value);
  if (parsed > U64_MAX) {
    throw new AmountError("AMOUNT_OUT_OF_RANGE", "Amount exceeds the maximum SPL token amount (u64)");
  }
  return parsed;
}

/** Serializes a bigint amount into its canonical base-unit string, enforcing the u64 range. */
export function formatBaseUnits(value: bigint): BaseUnitString {
  assertU64(value);
  return value.toString(10) as BaseUnitString;
}

export function assertU64(value: bigint): void {
  if (value < 0n || value > U64_MAX) {
    throw new AmountError("AMOUNT_OUT_OF_RANGE", "Amount is outside the u64 range");
  }
}

/** u64 addition that throws instead of wrapping or exceeding the range. Mirrors Rust `checked_add`. */
export function checkedAddU64(a: bigint, b: bigint): bigint {
  assertU64(a);
  assertU64(b);
  const sum = a + b;
  if (sum > U64_MAX) {
    throw new AmountError("AMOUNT_OVERFLOW", "u64 addition overflow");
  }
  return sum;
}

/** u64 subtraction that throws on underflow. Mirrors Rust `checked_sub`. */
export function checkedSubU64(a: bigint, b: bigint): bigint {
  assertU64(a);
  assertU64(b);
  if (b > a) {
    throw new AmountError("AMOUNT_UNDERFLOW", "u64 subtraction underflow");
  }
  return a - b;
}
