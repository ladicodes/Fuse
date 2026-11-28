import { describe, expect, it } from "vitest";
import { PERMISSIONS, type Permission, roleHasPermission } from "../../src/modules/organizations/permissions.js";

describe("role permission matrix", () => {
  it("grants owners every permission", () => {
    for (const permission of Object.keys(PERMISSIONS) as Permission[]) {
      expect(roleHasPermission("owner", permission)).toBe(true);
    }
  });

  it("lets operators read and contain, but never grant or restore capability", () => {
    const operatorAllowed: Permission[] = [
      "organization:read",
      "members:read",
      "agents:read",
      "agents:create",
      "agents:update",
      "agents:disable",
      "api_keys:read",
      "api_keys:revoke",
      "audit:read",
      "vaults:read",
      "vaults:contain",
      "transactions:read",
      "security:read",
      "security:triage",
      "dashboard:read",
    ];
    const operatorDenied: Permission[] = [
      "organization:update",
      "members:manage",
      "agents:enable",
      "agents:bind_signer_key",
      "api_keys:issue",
      "vaults:create",
      "vaults:manage",
      // Changing the security mode can weaken protection (e.g. required -> advisory): owner only.
      "security:configure",
    ];
    for (const permission of operatorAllowed) expect(roleHasPermission("operator", permission)).toBe(true);
    for (const permission of operatorDenied) expect(roleHasPermission("operator", permission)).toBe(false);
    // The matrix is exhaustive: every permission is classified above.
    expect([...operatorAllowed, ...operatorDenied].sort()).toEqual(Object.keys(PERMISSIONS).sort());
  });
});
