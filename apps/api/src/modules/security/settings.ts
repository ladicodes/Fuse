import { eq } from "drizzle-orm";
import { SECURITY_MODES, type SecurityMode } from "@fuse/shared";
import { z } from "zod";
import type { AppConfig } from "../../config/env.js";
import type { Database } from "../../db/client.js";
import { HEURISTIC_BLOCK_SEVERITIES, securitySettings } from "../../db/schema.js";
import type { Clock } from "../../shared/clock.js";
import { recordAudit } from "../audit/service.js";
import type { UserPrincipal } from "../auth/principal.js";
import { requireOrganizationPermission } from "../organizations/service.js";

/**
 * Configurable heuristic thresholds. These are engineering defaults chosen for a demonstration,
 * NOT statistically validated detection parameters (docs/SECURITY_ENGINE.md §4).
 */
export const thresholdsSchema = z
  .object({
    rapidWindowSeconds: z.number().int().min(10).max(3600).default(60),
    rapidMaxRequests: z.number().int().min(2).max(1000).default(6),
    repeatedBlockWindowSeconds: z.number().int().min(60).max(86_400).default(3600),
    repeatedBlockCount: z.number().int().min(2).max(100).default(3),
    /** Basis points of max_per_payment at or above which a payment counts as "large". */
    largePaymentBps: z.number().int().min(1000).max(10_000).default(8000),
    deviationMultiplier: z.number().int().min(2).max(1000).default(5),
    deviationMinHistory: z.number().int().min(1).max(100).default(3),
    duplicateWindowSeconds: z.number().int().min(10).max(86_400).default(600),
    historyWindowDays: z.number().int().min(1).max(90).default(30),
  })
  .strict();
export type Thresholds = z.infer<typeof thresholdsSchema>;

export const HEURISTIC_BLOCK_VALUES = HEURISTIC_BLOCK_SEVERITIES;
export type HeuristicBlockSeverity = (typeof HEURISTIC_BLOCK_SEVERITIES)[number];

export interface EffectiveSettings {
  organizationId: string;
  mode: SecurityMode;
  heuristicBlockSeverity: HeuristicBlockSeverity;
  aiBlockScore: number;
  thresholds: Thresholds;
  /** true when no explicit row exists (configuration defaults apply). */
  isDefault: boolean;
  updatedAt: Date | null;
}

export const settingsUpdateSchema = z
  .object({
    mode: z.enum(SECURITY_MODES).optional(),
    heuristicBlockSeverity: z.enum(HEURISTIC_BLOCK_SEVERITIES).optional(),
    aiBlockScore: z.number().int().min(1).max(100).optional(),
    thresholds: thresholdsSchema.partial().optional(),
  })
  .strict();
export type SettingsUpdate = z.infer<typeof settingsUpdateSchema>;

/**
 * Security mode is ORGANIZATION configuration, changeable only by an owner through an
 * authenticated user session. Agents cannot read-modify it, and no payment-request field can
 * select or downgrade it (payment bodies are strict; unknown fields are rejected).
 */
export class SecuritySettingsService {
  public constructor(
    private readonly db: Database,
    private readonly config: AppConfig,
    private readonly clock: Clock,
  ) {}

  /** Internal read used by the engine (no principal check: the caller already scoped the org). */
  public async effective(organizationId: string): Promise<EffectiveSettings> {
    const [row] = await this.db.select().from(securitySettings).where(eq(securitySettings.organizationId, organizationId));
    if (row === undefined) {
      return {
        organizationId,
        mode: this.config.security.defaultMode,
        heuristicBlockSeverity: "high",
        aiBlockScore: 70,
        thresholds: thresholdsSchema.parse({}),
        isDefault: true,
        updatedAt: null,
      };
    }
    // Stored thresholds were validated on write; re-validate defensively (fall back to defaults).
    const parsed = thresholdsSchema.safeParse(row.thresholds);
    return {
      organizationId,
      mode: row.mode,
      heuristicBlockSeverity: row.heuristicBlockSeverity,
      aiBlockScore: row.aiBlockScore,
      thresholds: parsed.success ? parsed.data : thresholdsSchema.parse({}),
      isDefault: false,
      updatedAt: row.updatedAt,
    };
  }

  public async get(actor: UserPrincipal, organizationId: string): Promise<EffectiveSettings> {
    await requireOrganizationPermission(this.db, actor.userId, organizationId, "security:read");
    return this.effective(organizationId);
  }

  public async update(actor: UserPrincipal, organizationId: string, input: SettingsUpdate, requestId: string): Promise<EffectiveSettings> {
    await requireOrganizationPermission(this.db, actor.userId, organizationId, "security:configure");
    const current = await this.effective(organizationId);
    const thresholds = thresholdsSchema.parse({ ...current.thresholds, ...(input.thresholds ?? {}) });
    const next = {
      mode: input.mode ?? current.mode,
      heuristicBlockSeverity: input.heuristicBlockSeverity ?? current.heuristicBlockSeverity,
      aiBlockScore: input.aiBlockScore ?? current.aiBlockScore,
      thresholds,
    };
    await this.db.transaction(async (tx) => {
      await tx
        .insert(securitySettings)
        .values({ organizationId, ...next, updatedByUserId: actor.userId, createdAt: this.clock.now() })
        .onConflictDoUpdate({ target: securitySettings.organizationId, set: { ...next, updatedByUserId: actor.userId } });
      await recordAudit(tx, {
        organizationId,
        actor: { type: "user", id: actor.userId },
        action: "security.settings_updated",
        outcome: "success",
        resourceType: "security_settings",
        resourceId: organizationId,
        requestId,
        metadata: { from: { mode: current.mode, heuristicBlockSeverity: current.heuristicBlockSeverity, aiBlockScore: current.aiBlockScore }, to: { mode: next.mode, heuristicBlockSeverity: next.heuristicBlockSeverity, aiBlockScore: next.aiBlockScore } },
      });
    });
    return this.effective(organizationId);
  }
}
