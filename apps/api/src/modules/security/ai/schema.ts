import { AI_SIGNAL_CODES, RISK_LEVELS, riskLevelForScore } from "@fuse/shared";
import { z } from "zod";

/**
 * Strict schema for the AI analyzer's output. Anything else — extra fields, out-of-range or
 * non-integer scores, a level that disagrees with the score band, unknown signal codes,
 * oversized text — is INVALID and treated exactly like an unavailable analyzer.
 *
 * riskScore is an ordinal 0–100 severity estimate, NOT a calibrated probability.
 */
export const aiOutputSchema = z
  .object({
    riskLevel: z.enum(RISK_LEVELS),
    riskScore: z.number().int().min(0).max(100),
    signals: z
      .array(z.object({ code: z.enum(AI_SIGNAL_CODES), description: z.string().min(1).max(300) }).strict())
      .max(10),
    recommendation: z.enum(["ALLOW", "REVIEW", "BLOCK"]),
    explanation: z.string().min(1).max(1000),
  })
  .strict()
  .refine((value) => riskLevelForScore(value.riskScore) === value.riskLevel, { error: "riskLevel does not match the riskScore band", path: ["riskLevel"] });
export type AiOutput = z.infer<typeof aiOutputSchema>;

/**
 * JSON Schema given to providers that support constrained decoding (validated again locally).
 * Anthropic structured outputs reject numeric bounds (`minimum`/`maximum`) and array bounds
 * (`maxItems`), so those limits are stated in the prompt and enforced by `aiOutputSchema` above:
 * an out-of-range score or more than 10 signals is still a schema violation.
 */
export const AI_OUTPUT_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["riskLevel", "riskScore", "signals", "recommendation", "explanation"],
  properties: {
    riskLevel: { type: "string", enum: [...RISK_LEVELS] },
    riskScore: { type: "integer" },
    signals: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["code", "description"],
        properties: { code: { type: "string", enum: [...AI_SIGNAL_CODES] }, description: { type: "string", maxLength: 300 } },
      },
    },
    recommendation: { type: "string", enum: ["ALLOW", "REVIEW", "BLOCK"] },
    explanation: { type: "string", maxLength: 1000 },
  },
} as const;

export type ParseResult = { ok: true; value: AiOutput } | { ok: false; reason: "invalid_json" | "schema_violation"; issues: string[] };

const MAX_RAW_CHARS = 20_000;

/** Parses provider text into a validated AiOutput. Never throws. */
export function parseAiOutput(raw: string): ParseResult {
  if (raw.length > MAX_RAW_CHARS) return { ok: false, reason: "schema_violation", issues: ["response exceeds size limit"] };
  let json: unknown;
  try {
    json = JSON.parse(raw.trim());
  } catch {
    return { ok: false, reason: "invalid_json", issues: ["response is not valid JSON"] };
  }
  const result = aiOutputSchema.safeParse(json);
  if (!result.success) {
    return { ok: false, reason: "schema_violation", issues: result.error.issues.slice(0, 5).map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`) };
  }
  return { ok: true, value: result.data };
}
