import { and, asc, count, desc, eq, gt, gte, inArray, lt, lte, or, sql } from "drizzle-orm";
import { type Address, address } from "@solana/kit";
import type { Database } from "../../db/client.js";
import { agents, auditEvents, chainActivity, PAYMENT_STATES, policies, securityIncidents, transactionRequests, vaults } from "../../db/schema.js";
import { computeAllowance } from "../../blockchain/allowance.js";
import { type FuseChain, type PolicyState, RpcUnavailableError, type VaultState } from "../../blockchain/chain.js";
import type { Clock } from "../../shared/clock.js";
import { AppError } from "../../shared/errors.js";
import { type Cursor, encodeCursor, paginate } from "../../shared/pagination.js";
import type { UserPrincipal } from "../auth/principal.js";
import { requireOrganizationPermission } from "../organizations/service.js";
import type { IncidentService } from "../security/incidents.js";
import type { SecuritySettingsService } from "../security/settings.js";
import { activityView, ACTIVITY_ACTIONS } from "./activity.js";

export interface DateRange {
  from?: Date | undefined;
  to?: Date | undefined;
}

const MAX_RANGE_DAYS = 366;
const ratioBps = (part: bigint, whole: bigint): number | null => (whole === 0n ? null : Number((part * 10_000n) / whole));

interface LiveChain {
  available: boolean;
  slot: string | null;
  vaults: Map<string, VaultState>;
  policies: Map<string, PolicyState>;
  balances: Map<string, { amount: bigint; mint: Address }>;
  clock: bigint | null;
}

/**
 * Dashboard read models (spec §4.6). Rules:
 * - Every number is computed from persisted, reconciled rows or live chain reads; nothing is
 *   hardcoded.
 * - Amounts are base-unit strings GROUPED BY MINT; amounts of different mints are never added,
 *   and no fiat/USD valuation is produced.
 * - Blocked amounts are "blocked requested payment volume" — what agents ASKED to pay and Fuse
 *   refused. They are not "losses prevented": a blocked request may have been harmless, and a
 *   repeated request is counted once in the `distinct` figure.
 * - Live chain reads are batched (getMultipleAccounts); if the RPC is down, live fields are null
 *   and `chain.available` is false — never stale numbers presented as live.
 */
export class DashboardService {
  public constructor(
    private readonly db: Database,
    private readonly chain: FuseChain,
    private readonly clock: Clock,
    private readonly incidents: IncidentService,
    private readonly settings: SecuritySettingsService,
  ) {}

  private async authorize(actor: UserPrincipal, organizationId: string) {
    await requireOrganizationPermission(this.db, actor.userId, organizationId, "dashboard:read");
  }

  private checkRange(range: DateRange) {
    if (range.from !== undefined && range.to !== undefined) {
      if (range.from > range.to) throw new AppError("VALIDATION_ERROR", "from must not be after to", [{ path: "querystring.from", message: "after to" }]);
      if (range.to.getTime() - range.from.getTime() > MAX_RANGE_DAYS * 86_400_000) throw new AppError("VALIDATION_ERROR", `Date range is limited to ${String(MAX_RANGE_DAYS)} days`, [{ path: "querystring.from", message: "range too large" }]);
    }
  }

  private async live(vaultRows: (typeof vaults.$inferSelect)[], policyRows: (typeof policies.$inferSelect)[]): Promise<LiveChain> {
    const empty: LiveChain = { available: false, slot: null, vaults: new Map(), policies: new Map(), balances: new Map(), clock: null };
    try {
      const [state, balances, slot, clock] = await Promise.all([
        this.chain.getVaultsAndPolicies(vaultRows.map((vault) => address(vault.address)), policyRows.map((policy) => address(policy.address))),
        this.chain.getTokenBalances(vaultRows.map((vault) => address(vault.tokenAccount))),
        this.chain.getSlot(),
        this.chain.getClockUnixTimestamp(),
      ]);
      return { available: true, slot: slot.toString(), vaults: state.vaults, policies: state.policies, balances, clock };
    } catch (error) {
      if (error instanceof RpcUnavailableError) return empty;
      throw error;
    }
  }

  private requestRange(organizationId: string, range: DateRange) {
    return and(
      eq(transactionRequests.organizationId, organizationId),
      range.from === undefined ? undefined : gte(transactionRequests.createdAt, range.from),
      range.to === undefined ? undefined : lte(transactionRequests.createdAt, range.to),
    );
  }

  // ------------------------------------------------------------------ overview

  public async overview(actor: UserPrincipal, organizationId: string, range: DateRange) {
    await this.authorize(actor, organizationId);
    this.checkRange(range);
    const [vaultRows, policyRows, agentCounts, byState, recent, incidents, settings] = await Promise.all([
      this.db.select().from(vaults).where(and(eq(vaults.organizationId, organizationId), eq(vaults.onchainState, "active"))).limit(500),
      this.db.select().from(policies).where(and(eq(policies.organizationId, organizationId), eq(policies.onchainState, "active"))).limit(2000),
      this.db.select({ status: agents.status, n: count() }).from(agents).where(eq(agents.organizationId, organizationId)).groupBy(agents.status),
      this.db
        .select({ state: transactionRequests.state, mint: transactionRequests.mint, n: count(), volume: sql<string>`coalesce(sum(${transactionRequests.amount}), 0)::text` })
        .from(transactionRequests)
        .where(this.requestRange(organizationId, range))
        .groupBy(transactionRequests.state, transactionRequests.mint),
      this.db.select().from(transactionRequests).where(eq(transactionRequests.organizationId, organizationId)).orderBy(desc(transactionRequests.createdAt), desc(transactionRequests.id)).limit(10),
      this.incidents.summary(organizationId, range),
      this.settings.effective(organizationId),
    ]);
    const live = await this.live(vaultRows, policyRows);

    // Balances grouped by mint (never summed across mints).
    const balances = new Map<string, { mint: string; vaults: number; available: bigint }>();
    for (const vault of vaultRows) {
      const entry = balances.get(vault.mint) ?? { mint: vault.mint, vaults: 0, available: 0n };
      entry.vaults += 1;
      entry.available += live.balances.get(vault.tokenAccount)?.amount ?? 0n;
      balances.set(vault.mint, entry);
    }
    // Policy-level authorized vs spent, per mint (on-chain counters are authoritative).
    const authority = new Map<string, { mint: string; activePolicies: number; pausedPolicies: number; revokedPolicies: number; dailyLimit: bigint; spentToday: bigint; remainingToday: bigint; lifetimeSpentOnChain: bigint }>();
    for (const policy of policyRows) {
      const state = live.policies.get(policy.address);
      const vault = vaultRows.find((row) => row.id === policy.vaultId);
      if (state === undefined || vault === undefined) continue;
      const entry = authority.get(state.mint) ?? { mint: state.mint, activePolicies: 0, pausedPolicies: 0, revokedPolicies: 0, dailyLimit: 0n, spentToday: 0n, remainingToday: 0n, lifetimeSpentOnChain: 0n };
      if (state.status === "active") entry.activePolicies += 1;
      else if (state.status === "paused") entry.pausedPolicies += 1;
      else entry.revokedPolicies += 1;
      entry.lifetimeSpentOnChain += state.lifetimeSpent;
      if (state.status === "active" && live.clock !== null) {
        const allowance = computeAllowance(state, live.vaults.get(vault.address)?.status ?? "active", live.clock);
        entry.dailyLimit += state.dailyLimit;
        entry.spentToday += allowance.spentToday;
        entry.remainingToday += allowance.blockedReason === null ? allowance.remainingDaily : 0n;
      }
      authority.set(state.mint, entry);
    }

    const statusDistribution = Object.fromEntries(PAYMENT_STATES.map((state) => [state, 0])) as Record<string, number>;
    const perMint = new Map<string, { mint: string; confirmedVolume: bigint; confirmedCount: number; blockedRequestedVolume: bigint; blockedCount: number; pendingVolume: bigint; failedCount: number }>();
    for (const row of byState) {
      statusDistribution[row.state] = (statusDistribution[row.state] ?? 0) + row.n;
      const entry = perMint.get(row.mint) ?? { mint: row.mint, confirmedVolume: 0n, confirmedCount: 0, blockedRequestedVolume: 0n, blockedCount: 0, pendingVolume: 0n, failedCount: 0 };
      const volume = BigInt(row.volume);
      if (row.state === "CONFIRMED") {
        entry.confirmedVolume += volume;
        entry.confirmedCount += row.n;
      } else if (row.state === "BLOCKED") {
        entry.blockedRequestedVolume += volume;
        entry.blockedCount += row.n;
      } else if (row.state === "FAILED" || row.state === "EXPIRED") {
        entry.failedCount += row.n;
      } else {
        entry.pendingVolume += volume;
      }
      perMint.set(row.mint, entry);
    }
    const agentStatus = Object.fromEntries(agentCounts.map((row) => [row.status, row.n]));
    const pausedVaults = vaultRows.filter((vault) => live.vaults.get(vault.address)?.status === "paused").length;

    return {
      organizationId,
      generatedAt: this.clock.now().toISOString(),
      range: { from: range.from?.toISOString() ?? null, to: range.to?.toISOString() ?? null },
      chain: { available: live.available, slot: live.slot },
      // Live sections read at most 500 vaults / 2000 delegations per call (F5-02): flagged, never silent.
      truncated: vaultRows.length >= 500 || policyRows.length >= 2000,
      securityMode: settings.mode,
      agents: {
        total: agentCounts.reduce((sum, row) => sum + row.n, 0),
        apiEnabled: agentStatus.active ?? 0,
        apiDisabled: agentStatus.disabled ?? 0,
        onchain: live.available
          ? {
              activePolicies: [...authority.values()].reduce((sum, entry) => sum + entry.activePolicies, 0),
              pausedPolicies: [...authority.values()].reduce((sum, entry) => sum + entry.pausedPolicies, 0),
              revokedPolicies: [...authority.values()].reduce((sum, entry) => sum + entry.revokedPolicies, 0),
            }
          : null,
      },
      vaults: { total: vaultRows.length, paused: live.available ? pausedVaults : null },
      balancesByMint: live.available ? [...balances.values()].map((entry) => ({ mint: entry.mint, vaults: entry.vaults, availableBaseUnits: entry.available.toString() })) : null,
      authorizationByMint: live.available
        ? [...authority.values()].map((entry) => ({
            mint: entry.mint,
            activePolicies: entry.activePolicies,
            dailyLimitBaseUnits: entry.dailyLimit.toString(),
            spentTodayBaseUnits: entry.spentToday.toString(),
            remainingTodayBaseUnits: entry.remainingToday.toString(),
            dailyUtilizationBps: ratioBps(entry.spentToday, entry.dailyLimit),
            lifetimeSpentOnChainBaseUnits: entry.lifetimeSpentOnChain.toString(),
          }))
        : null,
      paymentsByMint: [...perMint.values()].map((entry) => ({
        mint: entry.mint,
        confirmedCount: entry.confirmedCount,
        confirmedVolumeBaseUnits: entry.confirmedVolume.toString(),
        blockedCount: entry.blockedCount,
        blockedRequestedVolumeBaseUnits: entry.blockedRequestedVolume.toString(),
        pendingVolumeBaseUnits: entry.pendingVolume.toString(),
        failedOrExpiredCount: entry.failedCount,
      })),
      transactionStatusDistribution: statusDistribution,
      incidents: { total: incidents.total, unresolvedBySeverity: incidents.unresolvedBySeverity, bySeverity: incidents.bySeverity },
      recentTransactions: recent.map((row) => ({ id: row.id, state: row.state, agentId: row.agentId, vaultId: row.vaultId, mint: row.mint, amountBaseUnits: row.amount, recipient: row.recipient, reasonCode: row.reasonCode, createdAt: row.createdAt.toISOString() })),
      definitions: DEFINITIONS,
    };
  }

  // ------------------------------------------------------------------ spending

  public async spending(actor: UserPrincipal, organizationId: string, range: DateRange, filters: { vaultId?: string | undefined; agentId?: string | undefined }) {
    await this.authorize(actor, organizationId);
    this.checkRange(range);
    const scope = and(
      this.requestRange(organizationId, range),
      filters.vaultId === undefined ? undefined : eq(transactionRequests.vaultId, filters.vaultId),
      filters.agentId === undefined ? undefined : eq(transactionRequests.agentId, filters.agentId),
    );
    const day = sql<string>`to_char(date_trunc('day', ${transactionRequests.createdAt} AT TIME ZONE 'UTC'), 'YYYY-MM-DD')`;
    const [byState, daily, distinctBlocked, direct] = await Promise.all([
      this.db
        .select({ state: transactionRequests.state, mint: transactionRequests.mint, n: count(), volume: sql<string>`coalesce(sum(${transactionRequests.amount}), 0)::text` })
        .from(transactionRequests)
        .where(scope)
        .groupBy(transactionRequests.state, transactionRequests.mint),
      this.db
        .select({ day, mint: transactionRequests.mint, state: transactionRequests.state, n: count(), volume: sql<string>`coalesce(sum(${transactionRequests.amount}), 0)::text` })
        .from(transactionRequests)
        .where(and(scope, inArray(transactionRequests.state, ["CONFIRMED", "BLOCKED"])))
        .groupBy(day, transactionRequests.mint, transactionRequests.state)
        .orderBy(asc(day))
        .limit(2000),
      // A blocked request repeated with new idempotency keys counts once here.
      this.db.execute<{ mint: string; n: string; volume: string }>(sql`
        SELECT mint, count(*)::text AS n, coalesce(sum(amount), 0)::text AS volume FROM (
          SELECT DISTINCT agent_id, vault_id, recipient, mint, amount, purpose FROM ${transactionRequests}
          WHERE ${scope} AND ${transactionRequests.state} = 'BLOCKED'
        ) d GROUP BY mint`),
      this.db
        .select({ mint: chainActivity.mint, n: count(), volume: sql<string>`coalesce(sum(${chainActivity.amount}), 0)::text` })
        .from(chainActivity)
        .where(
          and(
            eq(chainActivity.organizationId, organizationId),
            eq(chainActivity.origin, "direct"),
            eq(chainActivity.succeeded, true),
            filters.vaultId === undefined ? undefined : eq(chainActivity.vaultId, filters.vaultId),
            range.from === undefined ? undefined : gte(chainActivity.observedAt, range.from),
            range.to === undefined ? undefined : lte(chainActivity.observedAt, range.to),
          ),
        )
        .groupBy(chainActivity.mint),
    ]);
    const mints = new Map<string, Record<string, string | number>>();
    const get = (mint: string) => {
      let entry = mints.get(mint);
      if (entry === undefined) {
        entry = { mint, confirmedViaFuseCount: 0, confirmedViaFuseBaseUnits: "0", blockedRequestCount: 0, blockedRequestedVolumeBaseUnits: "0", blockedDistinctRequestCount: 0, blockedDistinctRequestedVolumeBaseUnits: "0", pendingBaseUnits: "0", directObservedCount: 0, directObservedBaseUnits: "0" };
        mints.set(mint, entry);
      }
      return entry;
    };
    const add = (entry: Record<string, string | number>, key: string, value: string) => {
      entry[key] = (BigInt(entry[key] as string) + BigInt(value)).toString();
    };
    for (const row of byState) {
      const entry = get(row.mint);
      if (row.state === "CONFIRMED") {
        entry.confirmedViaFuseCount = (entry.confirmedViaFuseCount as number) + row.n;
        add(entry, "confirmedViaFuseBaseUnits", row.volume);
      } else if (row.state === "BLOCKED") {
        entry.blockedRequestCount = (entry.blockedRequestCount as number) + row.n;
        add(entry, "blockedRequestedVolumeBaseUnits", row.volume);
      } else if (row.state === "AWAITING_SIGNATURE" || row.state === "SUBMITTED" || row.state === "UNKNOWN" || row.state === "REQUESTED" || row.state === "VALIDATING") {
        add(entry, "pendingBaseUnits", row.volume);
      }
    }
    for (const row of distinctBlocked) {
      const entry = get(row.mint);
      entry.blockedDistinctRequestCount = Number(row.n);
      entry.blockedDistinctRequestedVolumeBaseUnits = row.volume;
    }
    for (const row of direct) {
      if (row.mint === null) continue;
      const entry = get(row.mint);
      entry.directObservedCount = row.n;
      entry.directObservedBaseUnits = row.volume;
    }
    return {
      organizationId,
      range: { from: range.from?.toISOString() ?? null, to: range.to?.toISOString() ?? null },
      byMint: [...mints.values()],
      daily: daily.map((row) => ({ day: row.day, mint: row.mint, kind: row.state === "CONFIRMED" ? "confirmed" : "blocked_requested", count: row.n, volumeBaseUnits: row.volume })),
      coverage:
        "Direct (non-Fuse) payments are included only once the bounded chain indexer has observed them; see GET /dashboard/security indexer coverage.",
      definitions: DEFINITIONS,
    };
  }

  // ------------------------------------------------------------------ security

  public async security(actor: UserPrincipal, organizationId: string, range: DateRange) {
    await this.authorize(actor, organizationId);
    this.checkRange(range);
    const scope = this.requestRange(organizationId, range);
    const [summary, byReason, aiAvailability, settings, recentIncidents, directFailures, indexer] = await Promise.all([
      this.incidents.summary(organizationId, range),
      this.db
        .select({ reason: transactionRequests.reasonCode, mint: transactionRequests.mint, n: count(), volume: sql<string>`coalesce(sum(${transactionRequests.amount}), 0)::text` })
        .from(transactionRequests)
        .where(and(scope, eq(transactionRequests.state, "BLOCKED")))
        .groupBy(transactionRequests.reasonCode, transactionRequests.mint)
        .limit(200),
      this.db
        .select({ availability: sql<string | null>`${transactionRequests.securityAnalysis} -> 'ai' ->> 'availability'`, n: count() })
        .from(transactionRequests)
        .where(scope)
        .groupBy(sql`${transactionRequests.securityAnalysis} -> 'ai' ->> 'availability'`),
      this.settings.effective(organizationId),
      this.db.select().from(securityIncidents).where(eq(securityIncidents.organizationId, organizationId)).orderBy(desc(securityIncidents.lastSeenAt)).limit(10),
      this.db
        .select({ n: count() })
        .from(chainActivity)
        .where(and(eq(chainActivity.organizationId, organizationId), eq(chainActivity.origin, "direct"), eq(chainActivity.succeeded, false))),
      this.db.execute<{ vaults: string; indexed: string; last_run: Date | null; errors: string }>(sql`
        SELECT count(v.id)::text AS vaults, count(c.vault_id)::text AS indexed, max(c.last_run_at) AS last_run, count(c.last_error)::text AS errors
        FROM ${vaults} v LEFT JOIN vault_index_cursors c ON c.vault_id = v.id
        WHERE v.organization_id = ${organizationId} AND v.onchain_state = 'active'`),
    ]);
    const guaranteed = new Set(["VAULT_PAUSED", "AGENT_PAUSED", "AGENT_REVOKED", "NOT_DELEGATED", "AUTHORIZATION_NOT_YET_VALID", "AUTHORIZATION_EXPIRED", "UNSUPPORTED_OPERATION", "ZERO_AMOUNT", "EXCEEDS_PER_PAYMENT_LIMIT", "EXCEEDS_DAILY_LIMIT", "EXCEEDS_LIFETIME_LIMIT", "RECIPIENT_NOT_ALLOWED", "INVALID_RECIPIENT_ACCOUNT", "MINT_MISMATCH", "INSUFFICIENT_VAULT_BALANCE", "DUPLICATE_PAYMENT", "ARITHMETIC_OVERFLOW", "RECIPIENT_TOKEN_ACCOUNT_MISSING"]);
    const indexerRow = indexer[0];
    return {
      organizationId,
      range: { from: range.from?.toISOString() ?? null, to: range.to?.toISOString() ?? null },
      securityMode: settings.mode,
      ai: { configured: aiAvailability.some((row) => row.availability === "available"), availability: Object.fromEntries(aiAvailability.map((row) => [row.availability ?? "not_recorded", row.n])) },
      incidents: summary,
      blockedRequests: byReason.map((row) => ({ reasonCode: row.reason, guaranteed: row.reason !== null && guaranteed.has(row.reason), mint: row.mint, count: row.n, blockedRequestedVolumeBaseUnits: row.volume })),
      directOnchainRejectionsObserved: directFailures[0]?.n ?? 0,
      recentIncidents: recentIncidents.map((incident) => ({ id: incident.id, type: incident.type, severity: incident.severity, status: incident.status, origin: incident.origin, title: incident.title, occurrenceCount: incident.occurrenceCount, lastSeenAt: incident.lastSeenAt.toISOString() })),
      indexerCoverage: {
        activeVaults: Number(indexerRow?.vaults ?? 0),
        vaultsIndexed: Number(indexerRow?.indexed ?? 0),
        lastRunAt: indexerRow?.last_run === null || indexerRow?.last_run === undefined ? null : new Date(indexerRow.last_run).toISOString(),
        vaultsWithErrors: Number(indexerRow?.errors ?? 0),
        note: "Observes LANDED top-level Fuse pay instructions for Fuse vaults (successful and failed). Transactions rejected before inclusion (e.g. preflight) are not observable by anyone.",
      },
      definitions: DEFINITIONS,
    };
  }

  // ------------------------------------------------------------------ agents & vaults

  public async agents(actor: UserPrincipal, organizationId: string, page: { limit: number; cursor?: Cursor | undefined }) {
    await this.authorize(actor, organizationId);
    const { cursor, limit } = page;
    const rows = await this.db
      .select()
      .from(agents)
      .where(and(eq(agents.organizationId, organizationId), cursor === undefined ? undefined : or(lt(agents.createdAt, cursor.createdAt), and(eq(agents.createdAt, cursor.createdAt), lt(agents.id, cursor.id)))))
      .orderBy(desc(agents.createdAt), desc(agents.id))
      .limit(limit + 1);
    const pageRows = paginate(rows, limit, (row) => ({ createdAt: row.createdAt, id: row.id }));
    const ids = pageRows.items.map((row) => row.id);
    if (ids.length === 0) return { items: [], nextCursor: pageRows.nextCursor, chain: { available: true, slot: null } };
    const [policyRows, requestStats, incidentStats] = await Promise.all([
      this.db.select({ policy: policies, vault: vaults }).from(policies).innerJoin(vaults, eq(vaults.id, policies.vaultId)).where(and(inArray(policies.agentId, ids), eq(policies.organizationId, organizationId))),
      this.db
        .select({ agentId: transactionRequests.agentId, state: transactionRequests.state, mint: transactionRequests.mint, n: count(), volume: sql<string>`coalesce(sum(${transactionRequests.amount}), 0)::text`, last: sql<Date | null>`max(${transactionRequests.createdAt})` })
        .from(transactionRequests)
        .where(inArray(transactionRequests.agentId, ids))
        .groupBy(transactionRequests.agentId, transactionRequests.state, transactionRequests.mint),
      this.db
        .select({ agentId: securityIncidents.agentId, severity: securityIncidents.severity, n: count() })
        .from(securityIncidents)
        .where(and(inArray(securityIncidents.agentId, ids), sql`${securityIncidents.status} <> 'resolved'`))
        .groupBy(securityIncidents.agentId, securityIncidents.severity),
    ]);
    const live = await this.live([...new Map(policyRows.map((row) => [row.vault.id, row.vault])).values()], policyRows.map((row) => row.policy));
    const items = pageRows.items.map((agent) => {
      const stats = requestStats.filter((row) => row.agentId === agent.id);
      const lastActivity = stats.reduce<Date | null>((latest, row) => (row.last !== null && (latest === null || new Date(row.last) > latest) ? new Date(row.last) : latest), null);
      return {
        id: agent.id,
        name: agent.name,
        apiStatus: agent.status,
        signerKey: agent.publicKey,
        createdAt: agent.createdAt.toISOString(),
        lastPaymentRequestAt: lastActivity?.toISOString() ?? null,
        requests: Object.fromEntries(PAYMENT_STATES.map((state) => [state, stats.filter((row) => row.state === state).reduce((sum, row) => sum + row.n, 0)])),
        confirmedByMint: stats.filter((row) => row.state === "CONFIRMED").map((row) => ({ mint: row.mint, count: row.n, volumeBaseUnits: row.volume })),
        blockedRequestedByMint: stats.filter((row) => row.state === "BLOCKED").map((row) => ({ mint: row.mint, count: row.n, volumeBaseUnits: row.volume })),
        openIncidents: Object.fromEntries(incidentStats.filter((row) => row.agentId === agent.id).map((row) => [row.severity, row.n])),
        delegations: policyRows
          .filter((row) => row.policy.agentId === agent.id)
          .map(({ policy, vault }) => {
            const state = live.policies.get(policy.address);
            const vaultState = live.vaults.get(vault.address);
            const allowance = state !== undefined && live.clock !== null ? computeAllowance(state, vaultState?.status ?? "active", live.clock) : null;
            return {
              policyId: policy.id,
              vaultId: vault.id,
              vaultLabel: vault.label,
              registration: policy.onchainState,
              onchainStatus: state?.status ?? null,
              mint: vault.mint,
              maxPerPaymentBaseUnits: state?.maxPerPayment.toString() ?? null,
              dailyLimitBaseUnits: state?.dailyLimit.toString() ?? null,
              spentTodayBaseUnits: allowance?.spentToday.toString() ?? null,
              remainingTodayBaseUnits: allowance?.remainingDaily.toString() ?? null,
              maxPayableNowBaseUnits: allowance?.maxPayableNow.toString() ?? null,
              lifetimeSpentBaseUnits: state?.lifetimeSpent.toString() ?? null,
              dailyUtilizationBps: state === undefined || allowance === null ? null : ratioBps(allowance.spentToday, state.dailyLimit),
              blockedReason: allowance?.blockedReason ?? null,
              allowlist: state?.recipientMode === "allowlist" ? state.allowlist : null,
            };
          }),
      };
    });
    return { items, nextCursor: pageRows.nextCursor, chain: { available: live.available, slot: live.slot } };
  }

  public async vaults(actor: UserPrincipal, organizationId: string, page: { limit: number; cursor?: Cursor | undefined }) {
    await this.authorize(actor, organizationId);
    const { cursor, limit } = page;
    const rows = await this.db
      .select()
      .from(vaults)
      .where(and(eq(vaults.organizationId, organizationId), cursor === undefined ? undefined : or(lt(vaults.createdAt, cursor.createdAt), and(eq(vaults.createdAt, cursor.createdAt), lt(vaults.id, cursor.id)))))
      .orderBy(desc(vaults.createdAt), desc(vaults.id))
      .limit(limit + 1);
    const pageRows = paginate(rows, limit, (row) => ({ createdAt: row.createdAt, id: row.id }));
    const ids = pageRows.items.map((row) => row.id);
    if (ids.length === 0) return { items: [], nextCursor: pageRows.nextCursor, chain: { available: true, slot: null } };
    const [policyRows, stats, directStats] = await Promise.all([
      this.db.select().from(policies).where(inArray(policies.vaultId, ids)),
      this.db
        .select({ vaultId: transactionRequests.vaultId, state: transactionRequests.state, n: count(), volume: sql<string>`coalesce(sum(${transactionRequests.amount}), 0)::text` })
        .from(transactionRequests)
        .where(inArray(transactionRequests.vaultId, ids))
        .groupBy(transactionRequests.vaultId, transactionRequests.state),
      this.db
        .select({ vaultId: chainActivity.vaultId, succeeded: chainActivity.succeeded, n: count(), volume: sql<string>`coalesce(sum(${chainActivity.amount}), 0)::text` })
        .from(chainActivity)
        .where(and(inArray(chainActivity.vaultId, ids), eq(chainActivity.origin, "direct")))
        .groupBy(chainActivity.vaultId, chainActivity.succeeded),
    ]);
    const active = pageRows.items.filter((vault) => vault.onchainState === "active");
    const live = await this.live(active, policyRows.filter((policy) => policy.onchainState === "active"));
    const items = pageRows.items.map((vault) => {
      const state = live.vaults.get(vault.address);
      const vaultPolicies = policyRows.filter((policy) => policy.vaultId === vault.id);
      const byState = (s: string) => stats.find((row) => row.vaultId === vault.id && row.state === s);
      return {
        id: vault.id,
        label: vault.label,
        address: vault.address,
        mint: vault.mint,
        ownerWallet: vault.ownerWallet,
        registration: vault.onchainState,
        onchainStatus: state?.status ?? null,
        balanceBaseUnits: live.balances.get(vault.tokenAccount)?.amount.toString() ?? null,
        delegations: {
          total: vaultPolicies.length,
          active: vaultPolicies.filter((policy) => live.policies.get(policy.address)?.status === "active").length,
          paused: vaultPolicies.filter((policy) => live.policies.get(policy.address)?.status === "paused").length,
          revoked: vaultPolicies.filter((policy) => live.policies.get(policy.address)?.status === "revoked").length,
        },
        confirmedViaFuse: { count: byState("CONFIRMED")?.n ?? 0, volumeBaseUnits: byState("CONFIRMED")?.volume ?? "0" },
        blockedRequested: { count: byState("BLOCKED")?.n ?? 0, volumeBaseUnits: byState("BLOCKED")?.volume ?? "0" },
        directObserved: {
          confirmedCount: directStats.find((row) => row.vaultId === vault.id && row.succeeded)?.n ?? 0,
          confirmedVolumeBaseUnits: directStats.find((row) => row.vaultId === vault.id && row.succeeded)?.volume ?? "0",
          rejectedCount: directStats.find((row) => row.vaultId === vault.id && !row.succeeded)?.n ?? 0,
        },
        createdAt: vault.createdAt.toISOString(),
      };
    });
    return { items, nextCursor: pageRows.nextCursor, chain: { available: live.available, slot: live.slot } };
  }

  // ------------------------------------------------------------------ activity feed

  /**
   * Chronological, tenant-scoped activity (polling). Events are audit events (stable ids).
   * Only events older than SETTLE_MS are returned, so a transaction that commits late cannot
   * slip behind a client's cursor; events are therefore delivered with a short delay.
   */
  public async activity(actor: UserPrincipal, organizationId: string, options: { after?: Cursor | undefined; limit: number }) {
    await this.authorize(actor, organizationId);
    const settledBefore = new Date(Date.now() - SETTLE_MS);
    const base = and(eq(auditEvents.organizationId, organizationId), inArray(auditEvents.action, [...ACTIVITY_ACTIONS]), lt(auditEvents.occurredAt, settledBefore));
    // Cursors carry millisecond timestamps while occurred_at has microseconds: order and compare
    // at millisecond precision so an event is never repeated or skipped across polls.
    const ms = sql`date_trunc('milliseconds', ${auditEvents.occurredAt})`;
    let rows;
    if (options.after === undefined) {
      rows = (await this.db.select().from(auditEvents).where(base).orderBy(desc(ms), desc(auditEvents.id)).limit(options.limit)).reverse();
    } else {
      const after = options.after;
      rows = await this.db
        .select()
        .from(auditEvents)
        .where(and(base, gte(auditEvents.occurredAt, after.createdAt), or(sql`${ms} > ${after.createdAt.toISOString()}::timestamptz`, and(sql`${ms} = ${after.createdAt.toISOString()}::timestamptz`, gt(auditEvents.id, after.id)))))
        .orderBy(asc(ms), asc(auditEvents.id))
        .limit(options.limit + 1);
    }
    const hasMore = options.after !== undefined && rows.length > options.limit;
    const items = rows.slice(0, options.limit);
    const last = items[items.length - 1];
    return {
      items: items.map((row) => activityView(row)),
      nextCursor: last === undefined ? (options.after === undefined ? null : encodeCursor(options.after)) : encodeCursor({ createdAt: last.occurredAt, id: last.id }),
      hasMore,
      settledBefore: settledBefore.toISOString(),
    };
  }
}

export const SETTLE_MS = 2_000;

export const DEFINITIONS = {
  availableBaseUnits: "Live token balance of the vault token accounts (on-chain read), per mint.",
  confirmedVolume: "Payments Fuse observed confirmed on-chain with a matching receipt (via the Fuse API).",
  directObserved: "Payments executed directly on-chain (not via the Fuse API) observed by the bounded indexer.",
  blockedRequestedVolume: "Sum of amounts in payment REQUESTS that Fuse refused. Not funds lost or saved; repeated requests are counted again unless using the distinct figure.",
  lifetimeSpentOnChain: "Authoritative on-chain policy counter (includes direct payments).",
  units: "All amounts are integer base units of the given mint, as strings. No fiat valuation is provided.",
} as const;
