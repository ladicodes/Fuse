import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig, PLACEHOLDER_SECRETS } from "../../src/config/env.js";
import { baseTestEnv, TEST_API_KEY_PEPPER, TEST_SESSION_PEPPER } from "../helpers/config.js";

function configError(env: Record<string, string | undefined>): ConfigError {
  try {
    loadConfig(env);
  } catch (error) {
    if (error instanceof ConfigError) return error;
    throw error;
  }
  throw new Error("expected ConfigError");
}

const productionEnv = (overrides: Record<string, string | undefined> = {}) =>
  baseTestEnv({
    NODE_ENV: "production",
    LOG_LEVEL: "info",
    SESSION_TOKEN_PEPPER: "Zb3k9QxLm2Vt7Rw1Pn8Hs4Jc6Yd0Fg5Ae_prod_sess",
    API_KEY_PEPPER: "Qw8Er5Ty2Ui9Op3As6Df1Gh4Jk7Lz0Xc_prod_apikey",
    ...overrides,
  });

describe("environment validation", () => {
  it("parses a valid environment and applies safe defaults", () => {
    const config = loadConfig(baseTestEnv({ CORS_ALLOWED_ORIGINS: "https://a.example, https://b.example" }));
    expect(config.env).toBe("test");
    expect(config.server).toMatchObject({ host: "127.0.0.1", port: 3000, trustProxy: false, bodyLimitBytes: 65_536 });
    expect(config.auth).toMatchObject({ domain: "app.fuse.test", chainId: "localnet", walletChallengeTtlSeconds: 300 });
    expect(config.cors.allowedOrigins).toEqual(["https://a.example", "https://b.example"]);
    expect(config.docs.enabled).toBe(true);
  });

  it("reports every missing required variable by name", () => {
    const error = configError({ NODE_ENV: "test" });
    const variables = error.issues.map((issue) => issue.variable);
    expect(variables).toEqual(
      expect.arrayContaining(["DATABASE_URL", "AUTH_DOMAIN", "AUTH_URI", "SESSION_TOKEN_PEPPER", "API_KEY_PEPPER"]),
    );
  });

  it.each([
    ["PORT", "70000"],
    ["PORT", "abc"],
    ["DATABASE_URL", "mysql://localhost/db"],
    ["AUTH_DOMAIN", "https://app.fuse.test"],
    ["AUTH_URI", "not a url"],
    ["SOLANA_CLUSTER", "mainnet-beta-typo"],
    ["SESSION_TOKEN_PEPPER", "short"],
    ["WALLET_CHALLENGE_TTL_SECONDS", "3600"],
    ["BODY_LIMIT_BYTES", "10"],
    ["CORS_ALLOWED_ORIGINS", "https://app.example/path"],
    ["TRUST_PROXY", "yes"],
    ["LOG_LEVEL", "verbose"],
  ])("rejects invalid %s=%s", (variable, value) => {
    const error = configError(baseTestEnv({ [variable]: value }));
    expect(error.issues.map((issue) => issue.variable)).toContain(variable);
  });

  it("requires independent peppers for sessions and API keys", () => {
    const error = configError(baseTestEnv({ API_KEY_PEPPER: TEST_SESSION_PEPPER }));
    expect(error.issues).toContainEqual(expect.objectContaining({ variable: "API_KEY_PEPPER" }));
  });

  it("never echoes secret values in validation errors", () => {
    const secretValue = "s3cr3t-value-that-must-not-leak";
    const error = configError(
      baseTestEnv({ SESSION_TOKEN_PEPPER: secretValue, API_KEY_PEPPER: secretValue, DATABASE_URL: `mysql://user:${secretValue}@h/db` }),
    );
    expect(error.message).not.toContain(secretValue);
    expect(JSON.stringify(error.issues)).not.toContain(secretValue);
  });

  it("accepts a hardened production configuration and disables docs by default", () => {
    const config = loadConfig(productionEnv());
    expect(config.isProduction).toBe(true);
    expect(config.docs.enabled).toBe(false);
  });

  it.each([
    ["placeholder session pepper", { SESSION_TOKEN_PEPPER: [...PLACEHOLDER_SECRETS][0] }, "SESSION_TOKEN_PEPPER"],
    ["dev-marked api key pepper", { API_KEY_PEPPER: `dev-only-${TEST_API_KEY_PEPPER}` }, "API_KEY_PEPPER"],
    ["http auth uri", { AUTH_URI: "http://app.fuse.test" }, "AUTH_URI"],
    ["wildcard cors", { CORS_ALLOWED_ORIGINS: "*" }, "CORS_ALLOWED_ORIGINS"],
    ["debug logging", { LOG_LEVEL: "debug" }, "LOG_LEVEL"],
  ])("rejects %s in production", (_label, overrides, variable) => {
    const error = configError(productionEnv(overrides));
    expect(error.issues.map((issue) => issue.variable)).toContain(variable);
  });

  it("allows wildcard CORS outside production only", () => {
    expect(loadConfig(baseTestEnv({ CORS_ALLOWED_ORIGINS: "*" })).cors.allowedOrigins).toEqual(["*"]);
  });
});
