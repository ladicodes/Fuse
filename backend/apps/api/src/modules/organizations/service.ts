import { and, asc, eq, sql } from "drizzle-orm";
import type { Database, DbExecutor } from "../../db/client.js";
import {
  type Organization,
  type OrganizationRole,
  organizationMemberships,
  organizations,
  userWallets,
  users,
} from "../../db/schema.js";
import { AppError, forbidden, notFound, PG_UNIQUE_VIOLATION, pgCode } from "../../shared/errors.js";
import { recordAudit } from "../audit/service.js";
import type { UserPrincipal } from "../auth/principal.js";
import { type Permission, roleHasPermission } from "./permissions.js";

/**
 * Resolves the caller's role in an organization and checks a permission.
 *
 * Non-members receive NOT_FOUND (not FORBIDDEN) so organization and resource identifiers cannot
 * be probed across tenants. Members lacking the permission receive FORBIDDEN.
 *
 * With `lock: true` (inside a transaction) the membership row is locked FOR SHARE, so a
 * concurrent role change or removal cannot interleave with the authorized write.
 */
export async function requireOrganizationPermission(
  db: DbExecutor,
  userId: string,
  organizationId: string,
  permission: Permission,
  options: { lock?: boolean; resource?: string } = {},
): Promise<OrganizationRole> {
  const query = db
    .select({ role: organizationMemberships.role })
    .from(organizationMemberships)
    .where(and(eq(organizationMemberships.organizationId, organizationId), eq(organizationMemberships.userId, userId)));
  const rows = options.lock === true ? await query.for("share") : await query;
  const role = rows[0]?.role;
  if (role === undefined) {
    throw notFound(options.resource ?? "Organization");
  }
  if (!roleHasPermission(role, permission)) {
    throw forbidden(`Your role (${role}) does not permit ${permission}`);
  }
  return role;
}

export interface OrganizationView {
  organization: Organization;
  role: OrganizationRole;
}

export interface MemberView {
  userId: string;
  displayName: string | null;
  primaryWallet: string | null;
  role: OrganizationRole;
  createdAt: Date;
}

export class OrganizationService {
  public constructor(private readonly db: Database) {}

  public async create(actor: UserPrincipal, name: string, requestId: string): Promise<OrganizationView> {
    return this.db.transaction(async (tx) => {
      const [organization] = await tx
        .insert(organizations)
        .values({ name, createdByUserId: actor.userId })
        .returning();
      if (organization === undefined) {
        throw new Error("organization insert returned no row");
      }
      await tx.insert(organizationMemberships).values({
        organizationId: organization.id,
        userId: actor.userId,
        role: "owner",
        addedByUserId: actor.userId,
      });
      await recordAudit(tx, {
        organizationId: organization.id,
        actor: { type: "user", id: actor.userId },
        action: "organization.created",
        resourceType: "organization",
        resourceId: organization.id,
        requestId,
        metadata: { name },
      });
      return { organization, role: "owner" as const };
    });
  }

  public async listForUser(userId: string): Promise<OrganizationView[]> {
    const rows = await this.db
      .select({ organization: organizations, role: organizationMemberships.role })
      .from(organizationMemberships)
      .innerJoin(organizations, eq(organizations.id, organizationMemberships.organizationId))
      .where(eq(organizationMemberships.userId, userId))
      .orderBy(asc(organizations.createdAt), asc(organizations.id));
    return rows;
  }

  public async get(userId: string, organizationId: string): Promise<OrganizationView> {
    const role = await requireOrganizationPermission(this.db, userId, organizationId, "organization:read");
    const [organization] = await this.db.select().from(organizations).where(eq(organizations.id, organizationId));
    if (organization === undefined) {
      throw notFound("Organization");
    }
    return { organization, role };
  }

  public async update(actor: UserPrincipal, organizationId: string, name: string, requestId: string): Promise<OrganizationView> {
    return this.db.transaction(async (tx) => {
      const role = await requireOrganizationPermission(tx, actor.userId, organizationId, "organization:update", { lock: true });
      const [organization] = await tx
        .update(organizations)
        .set({ name })
        .where(eq(organizations.id, organizationId))
        .returning();
      if (organization === undefined) {
        throw notFound("Organization");
      }
      await recordAudit(tx, {
        organizationId,
        actor: { type: "user", id: actor.userId },
        action: "organization.updated",
        resourceType: "organization",
        resourceId: organizationId,
        requestId,
        metadata: { name },
      });
      return { organization, role };
    });
  }

  public async listMembers(userId: string, organizationId: string): Promise<MemberView[]> {
    await requireOrganizationPermission(this.db, userId, organizationId, "members:read");
    return this.db
      .select({
        userId: organizationMemberships.userId,
        displayName: users.displayName,
        primaryWallet: userWallets.address,
        role: organizationMemberships.role,
        createdAt: organizationMemberships.createdAt,
      })
      .from(organizationMemberships)
      .innerJoin(users, eq(users.id, organizationMemberships.userId))
      .leftJoin(userWallets, and(eq(userWallets.userId, users.id), eq(userWallets.isPrimary, true)))
      .where(eq(organizationMemberships.organizationId, organizationId))
      .orderBy(asc(organizationMemberships.createdAt), asc(organizationMemberships.userId));
  }

  /**
   * Adds an existing Fuse user (identified by any of their verified wallets) to the organization.
   * Invitations for users who have never signed in are deferred (IMPLEMENTATION_PLAN §Deferred).
   */
  public async addMember(
    actor: UserPrincipal,
    organizationId: string,
    input: { walletAddress: string; role: OrganizationRole },
    requestId: string,
  ): Promise<MemberView> {
    return this.db.transaction(async (tx) => {
      await this.lockOrganization(tx, organizationId);
      await requireOrganizationPermission(tx, actor.userId, organizationId, "members:manage", { lock: true });
      const [target] = await tx
        .select({ userId: userWallets.userId })
        .from(userWallets)
        .where(eq(userWallets.address, input.walletAddress));
      if (target === undefined) {
        throw new AppError("NOT_FOUND", "No Fuse user has verified this wallet; they must sign in once first");
      }
      try {
        await tx.insert(organizationMemberships).values({
          organizationId,
          userId: target.userId,
          role: input.role,
          addedByUserId: actor.userId,
        });
      } catch (error) {
        if (pgCode(error) === PG_UNIQUE_VIOLATION) {
          throw new AppError("MEMBER_ALREADY_EXISTS", "This user is already a member of the organization");
        }
        throw error;
      }
      await recordAudit(tx, {
        organizationId,
        actor: { type: "user", id: actor.userId },
        action: "membership.added",
        resourceType: "user",
        resourceId: target.userId,
        requestId,
        metadata: { role: input.role },
      });
      return this.memberOrThrow(tx, organizationId, target.userId);
    });
  }

  public async updateMemberRole(
    actor: UserPrincipal,
    organizationId: string,
    targetUserId: string,
    role: OrganizationRole,
    requestId: string,
  ): Promise<MemberView> {
    return this.db.transaction(async (tx) => {
      await this.lockOrganization(tx, organizationId);
      await requireOrganizationPermission(tx, actor.userId, organizationId, "members:manage", { lock: true });
      const current = await this.memberRole(tx, organizationId, targetUserId);
      if (current === undefined) {
        throw notFound("Member");
      }
      if (current === "owner" && role !== "owner") {
        await this.assertAnotherOwner(tx, organizationId, targetUserId);
      }
      if (current !== role) {
        await tx
          .update(organizationMemberships)
          .set({ role })
          .where(and(eq(organizationMemberships.organizationId, organizationId), eq(organizationMemberships.userId, targetUserId)));
        await recordAudit(tx, {
          organizationId,
          actor: { type: "user", id: actor.userId },
          action: "membership.role_changed",
          resourceType: "user",
          resourceId: targetUserId,
          requestId,
          metadata: { from: current, to: role },
        });
      }
      return this.memberOrThrow(tx, organizationId, targetUserId);
    });
  }

  public async removeMember(actor: UserPrincipal, organizationId: string, targetUserId: string, requestId: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      await this.lockOrganization(tx, organizationId);
      await requireOrganizationPermission(tx, actor.userId, organizationId, "members:manage", { lock: true });
      const current = await this.memberRole(tx, organizationId, targetUserId);
      if (current === undefined) {
        throw notFound("Member");
      }
      if (current === "owner") {
        await this.assertAnotherOwner(tx, organizationId, targetUserId);
      }
      await tx
        .delete(organizationMemberships)
        .where(and(eq(organizationMemberships.organizationId, organizationId), eq(organizationMemberships.userId, targetUserId)));
      await recordAudit(tx, {
        organizationId,
        actor: { type: "user", id: actor.userId },
        action: "membership.removed",
        resourceType: "user",
        resourceId: targetUserId,
        requestId,
        metadata: { role: current },
      });
    });
  }

  /** Serializes membership mutations per organization (prevents concurrent last-owner removal). */
  private async lockOrganization(tx: DbExecutor, organizationId: string): Promise<void> {
    const rows = await tx.select({ id: organizations.id }).from(organizations).where(eq(organizations.id, organizationId)).for("update");
    if (rows.length === 0) {
      throw notFound("Organization");
    }
  }

  private async memberRole(tx: DbExecutor, organizationId: string, userId: string): Promise<OrganizationRole | undefined> {
    const [row] = await tx
      .select({ role: organizationMemberships.role })
      .from(organizationMemberships)
      .where(and(eq(organizationMemberships.organizationId, organizationId), eq(organizationMemberships.userId, userId)));
    return row?.role;
  }

  private async assertAnotherOwner(tx: DbExecutor, organizationId: string, excludingUserId: string): Promise<void> {
    const [row] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(organizationMemberships)
      .where(
        and(
          eq(organizationMemberships.organizationId, organizationId),
          eq(organizationMemberships.role, "owner"),
          sql`${organizationMemberships.userId} <> ${excludingUserId}`,
        ),
      );
    if ((row?.count ?? 0) < 1) {
      throw new AppError("LAST_OWNER", "An organization must retain at least one owner");
    }
  }

  private async memberOrThrow(tx: DbExecutor, organizationId: string, userId: string): Promise<MemberView> {
    const [member] = await tx
      .select({
        userId: organizationMemberships.userId,
        displayName: users.displayName,
        primaryWallet: userWallets.address,
        role: organizationMemberships.role,
        createdAt: organizationMemberships.createdAt,
      })
      .from(organizationMemberships)
      .innerJoin(users, eq(users.id, organizationMemberships.userId))
      .leftJoin(userWallets, and(eq(userWallets.userId, users.id), eq(userWallets.isPrimary, true)))
      .where(and(eq(organizationMemberships.organizationId, organizationId), eq(organizationMemberships.userId, userId)));
    if (member === undefined) {
      throw notFound("Member");
    }
    return member;
  }
}
