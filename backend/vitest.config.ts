import { defineConfig } from "vitest/config";

/**
 * Two projects, run separately so results are reported honestly (docs/TEST_STRATEGY.md):
 *
 * - unit: pure logic and in-process HTTP tests that need NO database. Where a test exercises
 *         behaviour with the database unreachable, the outage is real (unroutable URL), not mocked.
 * - db:   real PostgreSQL integration tests. Each test file gets its own database cloned from a
 *         migrated template (CREATE DATABASE … TEMPLATE), so files are isolated and parallel-safe.
 */
export default defineConfig({
  resolve: { conditions: ["source"] },
  ssr: { resolve: { conditions: ["source"] } },
  test: {
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          include: ["packages/shared/src/**/*.test.ts", "apps/api/tests/unit/**/*.test.ts"],
          environment: "node",
        },
      },
      {
        extends: true,
        test: {
          name: "program",
          include: ["tests/program/**/*.test.ts"],
          environment: "node",
          testTimeout: 60_000,
        },
      },
      {
        extends: true,
        test: {
          name: "chain",
          include: ["tests/chain/**/*.test.ts"],
          environment: "node",
          globalSetup: ["tests/chain/global-setup.ts"],
          testTimeout: 120_000,
          hookTimeout: 120_000,
          fileParallelism: false,
        },
      },
      {
        extends: true,
        test: {
          name: "e2e",
          include: ["tests/e2e/**/*.e2e.test.ts"],
          environment: "node",
          globalSetup: ["apps/api/tests/helpers/global-setup.ts", "tests/e2e/global-setup.ts"],
          testTimeout: 180_000,
          hookTimeout: 240_000,
          fileParallelism: false,
        },
      },
      {
        extends: true,
        test: {
          name: "db",
          include: ["apps/api/tests/integration/**/*.test.ts"],
          environment: "node",
          globalSetup: ["apps/api/tests/helpers/global-setup.ts"],
          testTimeout: 20_000,
          hookTimeout: 30_000,
        },
      },
    ],
  },
});
