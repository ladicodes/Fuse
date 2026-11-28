import { FUSE_PROGRAM_ADDRESS } from "@fuse/program-client";
import { isAddress } from "@solana/addresses";
import { SECURITY_MODES, type SecurityMode } from "@fuse/shared";
import { z } from "zod";

/**
 * Environment validation and typed configuration.
 *
 * Rules:
 * - All configuration comes from the environment (12-factor). Nothing is read lazily elsewhere.
 * - Validation errors list the offending variable names and reasons, never their values,
 *   so secrets cannot leak through startup logs.
 * - Production mode applies additional hardening checks (see `productionChecks`).
 */

const booleanString = z
  .enum(["true", "false", "1", "0"])
  .transform((value) => value === "true" || value === "1");

const positiveInt = (min: number, max: number) => z.coerce.number().int().min(min).max(max);

/** Placeholder values shipped in .env.example. They must never be accepted in production. */
export const PLACEHOLDER_SECRETS = new Set([
  "dev-only-session-pepper-change-me-0000000000",
  "dev-only-api-key-pepper-change-me-00000000000",
]);

const secret = z
  .string()
  .min(32, "must be at least 32 characters of high-entropy secret material");

const origin = z
  .url()
  .refine((value) => {
    const url = new URL(value);
    return url.origin === value.replace(/\/$/, "");
  }, "must be a bare origin such as https://app.example.com (no path, query or trailing data)");

const envSchema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    HOST: z.string().min(1).default("127.0.0.1"),
    PORT: positiveInt(1, 65535).default(3000),
    LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),

    DATABASE_URL: z
      .string()
      .min(1)
      .refine((value) => /^postgres(ql)?:\/\//.test(value), "must be a postgres:// connection URL"),
    DATABASE_POOL_MAX: positiveInt(1, 100).default(10),

    AUTH_DOMAIN: z
      .string()
      .min(1)
      .regex(
        /^[a-z0-9.-]+(:[0-9]{1,5})?$/i,
        "must be a host or host:port without scheme, e.g. app.fuse.example or localhost:5173",
      ),
    AUTH_URI: z.url(),
    SOLANA_CLUSTER: z.enum(["mainnet", "devnet", "testnet", "localnet"]).default("devnet"),
    SOLANA_RPC_URL: z.url().default("http://127.0.0.1:8899"),
    FUSE_PROGRAM_ID: z
      .string()
      .refine((value) => isAddress(value), "must be a base58 Solana address")
      .default(FUSE_PROGRAM_ADDRESS),
    /** Commitment at which Fuse reports an on-chain change as effective (D-027). */
    SOLANA_COMMITMENT: z.enum(["confirmed", "finalized"]).default("confirmed"),
    SOLANA_RPC_TIMEOUT_MS: positiveInt(500, 120_000).default(10_000),
    RECONCILIATION_WORKER_ENABLED: booleanString.default(true),
    RECONCILIATION_INTERVAL_MS: positiveInt(100, 600_000).default(2_000),

    // Part 4 — security engine. Provider credentials are optional; without them the AI analyzer
    // reports "not_configured" (advisory: recorded; required: fails closed).
    SECURITY_DEFAULT_MODE: z.enum(SECURITY_MODES).default("advisory"),
    AI_PROVIDER: z.enum(["none", "anthropic"]).default("none"),
    AI_MODEL: z.string().regex(/^[a-z0-9.-]{3,64}$/, "must be a model identifier").default("claude-opus-5-5"),
    AI_EFFORT: z.enum(["low", "medium", "high"]).default("low"),
    // Must stay well below client timeouts (SDK default 30 s) so a hung provider yields a fail-closed BLOCKED, not a client timeout.
    AI_TIMEOUT_MS: positiveInt(1_000, 60_000).default(10_000),
    AI_MAX_INPUT_CHARS: positiveInt(2_000, 100_000).default(24_000),
    ANTHROPIC_API_KEY: z.string().min(20).optional(),
    FIRECRAWL_API_KEY: z.string().min(8).optional(),
    FIRECRAWL_API_URL: z.url().refine((value) => value.startsWith("https://"), "must use https").default("https://api.firecrawl.dev"),
    RESEARCH_TIMEOUT_MS: positiveInt(1_000, 60_000).default(15_000),
    RESEARCH_MAX_CONTENT_CHARS: positiveInt(1_000, 50_000).default(20_000),
    /** Controlled demonstration fixtures (fixture:// URLs). Off by default in production. */
    RESEARCH_FIXTURES_ENABLED: booleanString.optional(),
    /** Bounded indexer of on-chain activity for Fuse vaults (runs inside the worker). */
    CHAIN_INDEXER_ENABLED: booleanString.default(true),
    CHAIN_INDEXER_PAGE_SIZE: positiveInt(5, 200).default(25),
    /** Previous peppers accepted during rotation (verification only; new secrets use the current one). */
    SESSION_TOKEN_PEPPER_PREVIOUS: secret.optional(),
    API_KEY_PEPPER_PREVIOUS: secret.optional(),

    SESSION_TOKEN_PEPPER: secret,
    API_KEY_PEPPER: secret,
    SESSION_TTL_SECONDS: positiveInt(300, 604_800).default(43_200),
    WALLET_CHALLENGE_TTL_SECONDS: positiveInt(30, 900).default(300),
    API_KEY_MAX_ACTIVE_PER_AGENT: positiveInt(1, 100).default(10),

    CORS_ALLOWED_ORIGINS: z
      .string()
      .default("")
      .transform((value) =>
        value
          .split(",")
          .map((entry) => entry.trim())
          .filter((entry) => entry.length > 0),
      )
      .pipe(z.array(z.union([z.literal("*"), origin]))),
    BODY_LIMIT_BYTES: positiveInt(1024, 1_048_576).default(65_536),
    RATE_LIMIT_MAX: positiveInt(1, 100_000).default(300),
    RATE_LIMIT_WINDOW_MS: positiveInt(1000, 3_600_000).default(60_000),
    AUTH_RATE_LIMIT_MAX: positiveInt(1, 10_000).default(20),
    TRUST_PROXY: booleanString.default(false),
    API_DOCS_ENABLED: booleanString.optional(),
  })
  .superRefine((env, ctx) => {
    if (env.SESSION_TOKEN_PEPPER === env.API_KEY_PEPPER) {
      ctx.addIssue({
        code: "custom",
        path: ["API_KEY_PEPPER"],
        message: "must differ from SESSION_TOKEN_PEPPER (independent keys per credential type)",
      });
    }
    if (env.SOLANA_CLUSTER === "mainnet") {
      // Mainnet use is not authorized for this project (no external audit). Refuse to start.
      ctx.addIssue({ code: "custom", path: ["SOLANA_CLUSTER"], message: "mainnet is not supported by this build" });
    }
    if (env.AI_PROVIDER === "anthropic" && env.ANTHROPIC_API_KEY === undefined) {
      ctx.addIssue({ code: "custom", path: ["ANTHROPIC_API_KEY"], message: "is required when AI_PROVIDER=anthropic" });
    }
    if (env.SESSION_TOKEN_PEPPER_PREVIOUS !== undefined && env.SESSION_TOKEN_PEPPER_PREVIOUS === env.SESSION_TOKEN_PEPPER) {
      ctx.addIssue({ code: "custom", path: ["SESSION_TOKEN_PEPPER_PREVIOUS"], message: "must differ from the current pepper" });
    }
    if (env.API_KEY_PEPPER_PREVIOUS !== undefined && env.API_KEY_PEPPER_PREVIOUS === env.API_KEY_PEPPER) {
      ctx.addIssue({ code: "custom", path: ["API_KEY_PEPPER_PREVIOUS"], message: "must differ from the current pepper" });
    }
    if (env.NODE_ENV === "production") {
      productionChecks(env, ctx);
    }
  });

type RawEnv = z.infer<typeof envSchema>;

function productionChecks(env: RawEnv, ctx: z.RefinementCtx): void {
  for (const key of ["SESSION_TOKEN_PEPPER", "API_KEY_PEPPER"] as const) {
    if (PLACEHOLDER_SECRETS.has(env[key]) || /change-me|dev-only/i.test(env[key])) {
      ctx.addIssue({ code: "custom", path: [key], message: "must not use a development placeholder in production" });
    }
  }
  if (!env.AUTH_URI.startsWith("https://")) {
    ctx.addIssue({ code: "custom", path: ["AUTH_URI"], message: "must use https in production" });
  }
  if (env.CORS_ALLOWED_ORIGINS.includes("*")) {
    ctx.addIssue({ code: "custom", path: ["CORS_ALLOWED_ORIGINS"], message: "wildcard origin is not allowed in production" });
  }
  if (env.LOG_LEVEL === "trace" || env.LOG_LEVEL === "debug") {
    ctx.addIssue({ code: "custom", path: ["LOG_LEVEL"], message: "debug/trace logging is not allowed in production" });
  }
}

export interface AppConfig {
  env: "development" | "test" | "production";
  isProduction: boolean;
  server: { host: string; port: number; trustProxy: boolean; bodyLimitBytes: number };
  log: { level: RawEnv["LOG_LEVEL"] };
  database: { url: string; poolMax: number };
  auth: {
    domain: string;
    uri: string;
    chainId: RawEnv["SOLANA_CLUSTER"];
    sessionTokenPepper: string;
    previousSessionTokenPepper: string | undefined;
    sessionTtlSeconds: number;
    walletChallengeTtlSeconds: number;
  };
  apiKeys: { pepper: string; previousPepper: string | undefined; maxActivePerAgent: number };
  solana: {
    cluster: RawEnv["SOLANA_CLUSTER"];
    rpcUrl: string;
    programId: string;
    commitment: RawEnv["SOLANA_COMMITMENT"];
    rpcTimeoutMs: number;
  };
  worker: { enabled: boolean; intervalMs: number };
  security: {
    defaultMode: SecurityMode;
    ai: { provider: "none" | "anthropic"; model: string; effort: "low" | "medium" | "high"; timeoutMs: number; maxInputChars: number; anthropicApiKey: string | undefined };
    research: { firecrawlApiKey: string | undefined; firecrawlApiUrl: string; timeoutMs: number; maxContentChars: number; fixturesEnabled: boolean };
  };
  indexer: { enabled: boolean; pageSize: number };
  cors: { allowedOrigins: string[] };
  rateLimit: { max: number; windowMs: number; authMax: number };
  docs: { enabled: boolean };
}

export class ConfigError extends Error {
  public readonly issues: { variable: string; message: string }[];

  public constructor(issues: { variable: string; message: string }[]) {
    super(
      `Invalid environment configuration:\n${issues.map((issue) => `  - ${issue.variable}: ${issue.message}`).join("\n")}`,
    );
    this.name = "ConfigError";
    this.issues = issues;
  }
}

/** Parses and validates configuration from an environment map. Throws ConfigError without echoing values. */
export function loadConfig(source: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env): AppConfig {
  const result = envSchema.safeParse(source);
  if (!result.success) {
    const issues = result.error.issues.map((issue) => {
      const [variable, ...rest] = issue.path.map(String);
      return {
        variable: variable ?? "(root)",
        // Zod messages for these schemas never include the input value; keep it that way.
        message: rest.length > 0 ? `entry ${rest.join(".")}: ${issue.message}` : issue.message,
      };
    });
    throw new ConfigError(issues);
  }
  const env = result.data;
  return {
    env: env.NODE_ENV,
    isProduction: env.NODE_ENV === "production",
    server: {
      host: env.HOST,
      port: env.PORT,
      trustProxy: env.TRUST_PROXY,
      bodyLimitBytes: env.BODY_LIMIT_BYTES,
    },
    log: { level: env.LOG_LEVEL },
    database: { url: env.DATABASE_URL, poolMax: env.DATABASE_POOL_MAX },
    auth: {
      domain: env.AUTH_DOMAIN,
      uri: env.AUTH_URI,
      chainId: env.SOLANA_CLUSTER,
      sessionTokenPepper: env.SESSION_TOKEN_PEPPER,
      previousSessionTokenPepper: env.SESSION_TOKEN_PEPPER_PREVIOUS,
      sessionTtlSeconds: env.SESSION_TTL_SECONDS,
      walletChallengeTtlSeconds: env.WALLET_CHALLENGE_TTL_SECONDS,
    },
    apiKeys: { pepper: env.API_KEY_PEPPER, previousPepper: env.API_KEY_PEPPER_PREVIOUS, maxActivePerAgent: env.API_KEY_MAX_ACTIVE_PER_AGENT },
    solana: {
      cluster: env.SOLANA_CLUSTER,
      rpcUrl: env.SOLANA_RPC_URL,
      programId: env.FUSE_PROGRAM_ID,
      commitment: env.SOLANA_COMMITMENT,
      rpcTimeoutMs: env.SOLANA_RPC_TIMEOUT_MS,
    },
    worker: { enabled: env.RECONCILIATION_WORKER_ENABLED, intervalMs: env.RECONCILIATION_INTERVAL_MS },
    security: {
      defaultMode: env.SECURITY_DEFAULT_MODE,
      ai: {
        provider: env.AI_PROVIDER,
        model: env.AI_MODEL,
        effort: env.AI_EFFORT,
        timeoutMs: env.AI_TIMEOUT_MS,
        maxInputChars: env.AI_MAX_INPUT_CHARS,
        anthropicApiKey: env.ANTHROPIC_API_KEY,
      },
      research: {
        firecrawlApiKey: env.FIRECRAWL_API_KEY,
        firecrawlApiUrl: env.FIRECRAWL_API_URL.replace(/\/$/, ""),
        timeoutMs: env.RESEARCH_TIMEOUT_MS,
        maxContentChars: env.RESEARCH_MAX_CONTENT_CHARS,
        fixturesEnabled: env.RESEARCH_FIXTURES_ENABLED ?? env.NODE_ENV !== "production",
      },
    },
    indexer: { enabled: env.CHAIN_INDEXER_ENABLED, pageSize: env.CHAIN_INDEXER_PAGE_SIZE },
    cors: { allowedOrigins: env.CORS_ALLOWED_ORIGINS },
    rateLimit: { max: env.RATE_LIMIT_MAX, windowMs: env.RATE_LIMIT_WINDOW_MS, authMax: env.AUTH_RATE_LIMIT_MAX },
    docs: { enabled: env.API_DOCS_ENABLED ?? env.NODE_ENV !== "production" },
  };
}
