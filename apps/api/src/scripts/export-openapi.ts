import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { buildApp } from "../app.js";
import { loadConfig } from "../config/env.js";

/**
 * `npm run openapi:export -w @fuse/api` — writes docs/openapi.json from the live route schemas.
 * Uses throwaway configuration: no database connection is made (postgres-js connects lazily).
 */
async function main(): Promise<void> {
  const app = await buildApp({
    config: loadConfig({
      NODE_ENV: "development",
      LOG_LEVEL: "silent",
      DATABASE_URL: "postgres://127.0.0.1:1/openapi_export",
      AUTH_DOMAIN: "localhost:5173",
      AUTH_URI: "http://localhost:5173",
      SESSION_TOKEN_PEPPER: "openapi-export-session-pepper-not-a-secret-0000",
      API_KEY_PEPPER: "openapi-export-api-key-pepper-not-a-secret-0000",
      API_DOCS_ENABLED: "false",
    }),
  });
  try {
    const target = fileURLToPath(new URL("../../../../docs/openapi.json", import.meta.url));
    await writeFile(target, `${JSON.stringify(app.swagger(), null, 2)}\n`, "utf8");
    process.stdout.write(`Wrote ${target}\n`);
  } finally {
    await app.close();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`OpenAPI export failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
