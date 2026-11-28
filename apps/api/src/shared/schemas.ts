import { isBaseUnitString } from "@fuse/shared";
import { isAddress, isOffCurveAddress } from "@solana/addresses";
import { z } from "zod";

/** Any syntactically valid Solana address (32-byte base58). */
export const solanaAddress = z
  .string()
  .trim()
  .refine((value) => isAddress(value), "must be a valid base58-encoded Solana address");

/**
 * An address that can sign: an on-curve Ed25519 public key. Program-derived addresses are
 * rejected because they have no private key and cannot prove ownership.
 */
export const signerAddress = z
  .string()
  .trim()
  .superRefine((value, ctx) => {
    if (!isAddress(value)) {
      ctx.addIssue({ code: "custom", message: "must be a valid base58-encoded Solana address" });
    } else if (isOffCurveAddress(value)) {
      ctx.addIssue({
        code: "custom",
        message: "must be an on-curve Ed25519 public key (program-derived addresses cannot sign)",
      });
    }
  });

/** Base58 Ed25519 signature (64 bytes encodes to 64–88 base58 characters). */
export const base58Signature = z
  .string()
  .trim()
  .regex(/^[1-9A-HJ-NP-Za-km-z]{64,88}$/, "must be a base58-encoded 64-byte Ed25519 signature");

export const uuid = z.uuid();

/**
 * Financial amount in integer base units: a canonical decimal STRING (never a JSON number),
 * 1 ≤ x ≤ u64::MAX. Parsed to bigint; serialized back with formatBaseUnits.
 */
export const positiveBaseUnits = z
  .string()
  .refine((value) => isBaseUnitString(value) && value !== "0", "must be a canonical integer string of base units between 1 and 18446744073709551615")
  .transform((value) => BigInt(value));

export const unixSeconds = z
  .string()
  .regex(/^-?(0|[1-9][0-9]{0,18})$/, "must be an integer string of unix seconds")
  .transform((value) => BigInt(value))
  .refine((value) => value >= -(2n ** 63n) && value < 2n ** 63n, "out of i64 range");

export const idParams = z.object({ id: uuid });

/** Timestamps cross the API as ISO-8601 UTC strings (`...Z`). */
export const isoTimestamp = z.iso.datetime();
export const toIso = (value: Date): string => value.toISOString();
export const toIsoOrNull = (value: Date | null): string | null => (value === null ? null : value.toISOString());

export const displayName = z.string().trim().min(1).max(100);

/**
 * Agent metadata: a small flat map of scalar values for integrator bookkeeping.
 * Bounded so it cannot be used as unbounded storage; never interpreted by security logic.
 */
export const metadataSchema = z
  .record(
    z.string().min(1).max(64).regex(/^[A-Za-z0-9_.-]+$/, "metadata keys must be [A-Za-z0-9_.-]"),
    z.union([z.string().max(256), z.number(), z.boolean(), z.null()]),
  )
  .refine((value) => Object.keys(value).length <= 32, "metadata may contain at most 32 keys");

export type Metadata = z.infer<typeof metadataSchema>;

/** Wraps a payload schema in the standard `{ data }` envelope. */
export const envelope = <T extends z.ZodType>(schema: T) => z.object({ data: schema });

export const pageEnvelope = <T extends z.ZodType>(schema: T) =>
  z.object({
    data: z.array(schema),
    meta: z.object({ nextCursor: z.string().nullable(), limit: z.number().int() }),
  });

export const errorEnvelope = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    requestId: z.string(),
    details: z.array(z.object({ path: z.string(), message: z.string() })).optional(),
  }),
});

/** Standard error responses documented on every route. */
export const standardErrors = {
  400: errorEnvelope,
  401: errorEnvelope,
  403: errorEnvelope,
  404: errorEnvelope,
  409: errorEnvelope,
  413: errorEnvelope,
  422: errorEnvelope,
  429: errorEnvelope,
  500: errorEnvelope,
  503: errorEnvelope,
} as const;
