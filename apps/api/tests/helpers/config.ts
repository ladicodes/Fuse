import { type AppConfig, loadConfig } from "../../src/config/env.js";

export const TEST_SESSION_PEPPER = "test-session-pepper-0123456789abcdef0123456789";
export const TEST_API_KEY_PEPPER = "test-api-key-pepper-0123456789abcdef0123456789";

export function baseTestEnv(overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    NODE_ENV: "test",
    LOG_LEVEL: "silent",
    DATABASE_URL: "postgres://localhost:5432/unused",
    AUTH_DOMAIN: "app.fuse.test",
    AUTH_URI: "https://app.fuse.test",
    SOLANA_CLUSTER: "localnet",
    SESSION_TOKEN_PEPPER: TEST_SESSION_PEPPER,
    API_KEY_PEPPER: TEST_API_KEY_PEPPER,
    CORS_ALLOWED_ORIGINS: "https://app.fuse.test",
    RATE_LIMIT_MAX: "10000",
    AUTH_RATE_LIMIT_MAX: "10000",
    RECONCILIATION_WORKER_ENABLED: "false",
    ...overrides,
  };
}

export function testConfig(overrides: Record<string, string | undefined> = {}): AppConfig {
  return loadConfig(baseTestEnv(overrides));
}
