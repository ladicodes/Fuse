import type { OrganizationRole } from "../../db/schema.js";

/**
 * Role-based permissions within an organization (docs/ARCHITECTURE.md §6.3).
 *
 * Design principle: actions that REDUCE capability (disabling an agent, revoking an API key)
 * are available to operators so incidents can be contained quickly. Actions that GRANT or
 * RESTORE capability (issuing keys, re-enabling agents, binding a delegated signer key,
 * managing members) are owner-only — mirroring the on-chain rule that a guardian may pause
 * but never resume.
 *
 * None of these permissions confer on-chain authority. On-chain authority belongs solely to
 * the vault owner's wallet (Part 2).
 */
export const PERMISSIONS = {
  "organization:read": ["owner", "operator"],
  "organization:update": ["owner"],
  "members:read": ["owner", "operator"],
  "members:manage": ["owner"],
  "agents:read": ["owner", "operator"],
  "agents:create": ["owner", "operator"],
  "agents:update": ["owner", "operator"],
  "agents:disable": ["owner", "operator"],
  "agents:enable": ["owner"],
  "agents:bind_signer_key": ["owner"],
  "api_keys:read": ["owner", "operator"],
  "api_keys:issue": ["owner"],
  "api_keys:revoke": ["owner", "operator"],
  "audit:read": ["owner", "operator"],
  // Part 3 — vaults and payments. Preparing a transaction grants nothing: the vault OWNER WALLET
  // must still sign it. Containment (pause/revoke) may be prepared by operators.
  "vaults:read": ["owner", "operator"],
  "vaults:create": ["owner"],
  "vaults:manage": ["owner"],
  "vaults:contain": ["owner", "operator"],
  "transactions:read": ["owner", "operator"],
  // Part 4 — security engine. Operators triage incidents; only owners change the security mode
  // (a mode downgrade weakens protection, so it is a "grant" action).
  "security:read": ["owner", "operator"],
  "security:triage": ["owner", "operator"],
  "security:configure": ["owner"],
  "dashboard:read": ["owner", "operator"],
} as const satisfies Record<string, readonly OrganizationRole[]>;

export type Permission = keyof typeof PERMISSIONS;

export function roleHasPermission(role: OrganizationRole, permission: Permission): boolean {
  return (PERMISSIONS[permission] as readonly OrganizationRole[]).includes(role);
}
