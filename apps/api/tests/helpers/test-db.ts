import { randomBytes } from "node:crypto";
import postgres from "postgres";
import { inject } from "vitest";
import { createDatabase, type DatabaseHandle } from "../../src/db/client.js";
import { databaseUrl } from "./global-setup.js";

export interface TestDatabase {
  name: string;
  url: string;
  handle: DatabaseHandle;
  drop(): Promise<void>;
}

async function withAdmin<T>(fn: (admin: postgres.Sql) => Promise<T>): Promise<T> {
  const admin = postgres(inject("testDbAdminUrl"), { max: 1, onnotice: () => undefined });
  try {
    return await fn(admin);
  } finally {
    await admin.end();
  }
}

/**
 * A real, isolated PostgreSQL database for one test file, cloned from the migrated template.
 * `empty: true` creates an unmigrated database (for migration tests).
 */
export async function createTestDatabase(options: { empty?: boolean } = {}): Promise<TestDatabase> {
  const name = `fuse_test_${randomBytes(6).toString("hex")}`;
  const template = inject("testDbTemplate");
  await withAdmin(async (admin) => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await admin.unsafe(options.empty === true ? `CREATE DATABASE "${name}"` : `CREATE DATABASE "${name}" TEMPLATE "${template}"`);
        return;
      } catch (error) {
        // PostgreSQL rejects concurrent clones of one template ("source database is being
        // accessed by other users"); test files start in parallel, so back off and retry.
        if (attempt < 20 && String(error).includes("being accessed by other users")) {
          await new Promise((resolve) => setTimeout(resolve, 100 + Math.random() * 200));
          continue;
        }
        throw error;
      }
    }
  });
  const url = databaseUrl(inject("testDbAdminUrl"), name);
  const handle = createDatabase({ url, poolMax: 5 });
  return {
    name,
    url,
    handle,
    drop: async () => {
      await handle.close();
      await withAdmin(async (admin) => {
        await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      });
    },
  };
}
