import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getMigrationStatus, runMigrations } from "../../src/db/migrate.js";
import { call, createHarness, type Harness } from "../helpers/harness.js";
import { createTestDatabase, type TestDatabase } from "../helpers/test-db.js";

const EXPECTED_TABLES = [
  "admin_transactions",
  "agent_api_keys",
  "agents",
  "audit_events",
  "chain_activity",
  "organization_memberships",
  "organizations",
  "policies",
  "policy_snapshots",
  "research_documents",
  "security_incidents",
  "security_settings",
  "transaction_attempts",
  "transaction_confirmations",
  "transaction_requests",
  "user_sessions",
  "user_wallets",
  "users",
  "vault_index_cursors",
  "vaults",
  "wallet_challenges",
];

describe("migrations (real PostgreSQL)", () => {
  let db: TestDatabase;
  let harness: Harness;

  beforeAll(async () => {
    db = await createTestDatabase({ empty: true });
    harness = await createHarness(db);
  });
  afterAll(async () => {
    await harness.close();
    await db.drop();
  });

  it("an unmigrated database is reported as not ready", async () => {
    const status = await getMigrationStatus(db.handle);
    expect(status.upToDate).toBe(false);
    expect(status.applied).toBe(0);
    const ready = await call(harness.app, "GET", "/ready");
    expect(ready.status).toBe(503);
    expect(ready.body.data.checks).toEqual({ database: "ok", migrations: "pending" });
  });

  it("applies all migrations to an empty database", async () => {
    await runMigrations(db.handle);
    const status = await getMigrationStatus(db.handle);
    expect(status).toMatchObject({ upToDate: true, pending: [] });
    expect(status.applied).toBe(status.expected);
    const tables = await db.handle.sql<{ table_name: string }[]>`
      SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name
    `;
    expect(tables.map((row) => row.table_name)).toEqual(EXPECTED_TABLES);
    const ready = await call(harness.app, "GET", "/ready");
    expect(ready.status).toBe(200);
    expect(ready.body.data.status).toBe("ready");
  });

  it("is idempotent when re-run", async () => {
    await runMigrations(db.handle);
    const status = await getMigrationStatus(db.handle);
    expect(status.applied).toBe(status.expected);
  });

  it("uses timestamptz for every timestamp column and no floating-point columns", async () => {
    const columns = await db.handle.sql<{ table_name: string; column_name: string; data_type: string }[]>`
      SELECT table_name, column_name, data_type FROM information_schema.columns WHERE table_schema = 'public'
    `;
    const timestampColumns = columns.filter((column) => column.data_type.startsWith("timestamp"));
    expect(timestampColumns.length).toBeGreaterThan(10);
    for (const column of timestampColumns) {
      expect(column.data_type, `${column.table_name}.${column.column_name}`).toBe("timestamp with time zone");
    }
    const floats = columns.filter((column) => ["real", "double precision", "money"].includes(column.data_type));
    expect(floats).toEqual([]);
  });

  it("installs the append-only (audit, policy snapshots) and updated_at triggers", async () => {
    const triggers = await db.handle.sql<{ tgname: string }[]>`
      SELECT tgname FROM pg_trigger WHERE NOT tgisinternal ORDER BY tgname
    `;
    expect(triggers.map((row) => row.tgname)).toEqual([
      "admin_transactions_set_updated_at",
      "agents_set_updated_at",
      "audit_events_append_only",
      "chain_activity_append_only",
      "organization_memberships_set_updated_at",
      "organizations_set_updated_at",
      "policies_set_updated_at",
      "policy_snapshots_append_only",
      "research_documents_append_only",
      "security_incidents_no_delete",
      "security_incidents_set_updated_at",
      "security_settings_set_updated_at",
      "transaction_attempts_set_updated_at",
      "transaction_confirmations_append_only",
      "transaction_requests_set_updated_at",
      "users_set_updated_at",
      "vault_index_cursors_set_updated_at",
      "vaults_set_updated_at",
    ]);
  });
});
