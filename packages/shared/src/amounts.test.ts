import { describe, expect, it } from "vitest";
import { AmountError, checkedAddU64, checkedSubU64, formatBaseUnits, isBaseUnitString, parseBaseUnits, U64_MAX } from "./amounts.js";

describe("base-unit amounts", () => {
  it("round-trips canonical strings through bigint without precision loss", () => {
    for (const value of ["0", "1", "5000000", "9007199254740993", U64_MAX.toString()]) {
      expect(formatBaseUnits(parseBaseUnits(value))).toBe(value);
    }
    // 2^53 + 1 is not representable as a JS number; it must survive intact.
    expect(parseBaseUnits("9007199254740993")).toBe(9_007_199_254_740_993n);
  });

  it.each([
    ["number input", 5],
    ["bigint input", 5n],
    ["negative", "-1"],
    ["plus sign", "+1"],
    ["decimal", "1.5"],
    ["trailing dot", "1."],
    ["exponent", "1e6"],
    ["leading zero", "01"],
    ["whitespace", " 1"],
    ["hex", "0x10"],
    ["empty", ""],
    ["underscore", "1_000"],
  ])("rejects %s", (_label, value) => {
    expect(() => parseBaseUnits(value)).toThrow(AmountError);
    expect(isBaseUnitString(value)).toBe(false);
  });

  it("rejects values above u64::MAX", () => {
    const tooBig = (U64_MAX + 1n).toString();
    expect(() => parseBaseUnits(tooBig)).toThrow(expect.objectContaining({ code: "AMOUNT_OUT_OF_RANGE" }));
    expect(isBaseUnitString(tooBig)).toBe(false);
    expect(() => formatBaseUnits(-1n)).toThrow(AmountError);
  });

  it("checked arithmetic mirrors Rust checked_add / checked_sub", () => {
    expect(checkedAddU64(U64_MAX - 1n, 1n)).toBe(U64_MAX);
    expect(() => checkedAddU64(U64_MAX, 1n)).toThrow(expect.objectContaining({ code: "AMOUNT_OVERFLOW" }));
    expect(checkedSubU64(10n, 10n)).toBe(0n);
    expect(() => checkedSubU64(1n, 2n)).toThrow(expect.objectContaining({ code: "AMOUNT_UNDERFLOW" }));
    expect(() => checkedAddU64(-1n, 1n)).toThrow(expect.objectContaining({ code: "AMOUNT_OUT_OF_RANGE" }));
  });
});
