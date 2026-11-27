import { defineConfig } from "drizzle-kit";

// Used only for `drizzle-kit generate` (schema diff -> SQL). Migrations are applied by
// src/db/migrate.ts, never by `drizzle-kit push`, so every schema change is a reviewed SQL file.
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/schema.ts",
  out: "../../database/migrations",
  strict: true,
  verbose: true,
});
