import postgres from "postgres";
import type { TestProject } from "vitest/node";
import { createDatabase } from "../../src/db/client.js";
import { runMigrations } from "../../src/db/migrate.js";

declare module "vitest" {
  export interface ProvidedContext {
    testDbAdminUrl: string;
    testDbTemplate: string;
  }
}

export const ADMIN_URL = process.env["TEST_DATABASE_ADMIN_URL"] ?? "postgres://localhost:5432/postgres";

export function databaseUrl(adminUrl: string, name: string): string {
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  return url.toString();
}

/**
 * Creates a freshly migrated template database once per `db` test run. Each test file then
 * clones it (see test-db.ts). Fails loudly if PostgreSQL is unavailable: database tests are
 * never silently skipped.
 */
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const template = `fuse_test_tpl_${String(process.pid)}`;
  const admin = postgres(ADMIN_URL, { max: 1, onnotice: () => undefined });
  try {
    await admin.unsafe(`DROP DATABASE IF EXISTS "${template}" WITH (FORCE)`);
    await admin.unsafe(`CREATE DATABASE "${template}"`);
  } catch (error) {
    await admin.end();
    throw new Error(
      `Database integration tests require PostgreSQL at ${ADMIN_URL} (set TEST_DATABASE_ADMIN_URL). ` +
        `Underlying error: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  const handle = createDatabase({ url: databaseUrl(ADMIN_URL, template), poolMax: 1 });
  await runMigrations(handle);
  await handle.close();

  project.provide("testDbAdminUrl", ADMIN_URL);
  project.provide("testDbTemplate", template);

  return async () => {
    await admin.unsafe(`DROP DATABASE IF EXISTS "${template}" WITH (FORCE)`);
    await admin.end();
  };
}
