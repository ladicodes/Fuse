import { createDatabase } from "./client.js";
import { getMigrationStatus, runMigrations } from "./migrate.js";

/**
 * `npm run db:migrate` — applies pending migrations. Only DATABASE_URL is required, so this can
 * run in CI or deployment pipelines without application secrets.
 */
async function main(): Promise<void> {
  const url = process.env["DATABASE_URL"];
  if (url === undefined || url.length === 0) {
    throw new Error("DATABASE_URL is required");
  }
  const handle = createDatabase({ url, poolMax: 1 });
  try {
    const before = await getMigrationStatus(handle);
    await runMigrations(handle);
    const after = await getMigrationStatus(handle);
    process.stdout.write(
      `Migrations: ${String(before.applied)} previously applied, ${String(after.applied - before.applied)} applied now, ` +
        `${String(after.expected)} total. Up to date: ${String(after.upToDate)}\n`,
    );
  } finally {
    await handle.close();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`Migration failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
