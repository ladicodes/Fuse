import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ZodApp } from "../../src/app-types.js";
import { buildApp } from "../../src/app.js";
import { toErrorResponse } from "../../src/plugins/error-handler.js";
import { AppError } from "../../src/shared/errors.js";
import { testConfig } from "../helpers/config.js";
import { call, LogCapture } from "../helpers/harness.js";
import { createTestWallet } from "../helpers/wallet.js";

/**
 * In-process HTTP tests of the Fastify foundation. No database is available to this app: the
 * DATABASE_URL points at a closed port, so database-dependent paths exercise a REAL outage.
 */
const UNREACHABLE_DB = "postgres://127.0.0.1:1/fuse_unreachable";

describe("HTTP foundation (no database)", () => {
  let app: ZodApp;
  const logs = new LogCapture();

  beforeAll(async () => {
    app = await buildApp({
      config: testConfig({ DATABASE_URL: UNREACHABLE_DB, LOG_LEVEL: "info", BODY_LIMIT_BYTES: "2048" }),
      logDestination: logs,
    });
  });
  afterAll(async () => {
    await app.close();
  });

  it("GET /health reports liveness without touching dependencies", async () => {
    const response = await call(app, "GET", "/health");
    expect(response.status).toBe(200);
    expect(response.body.data.status).toBe("ok");
  });

  it("GET /ready returns 503 with failing checks when the database is unreachable", async () => {
    const response = await call(app, "GET", "/ready");
    expect(response.status).toBe(503);
    expect(response.body.data).toEqual({ status: "not_ready", checks: { database: "unavailable", migrations: "unknown" } });
  });

  it("assigns a request id to every response and honours only well-formed inbound ids", async () => {
    const generated = await call(app, "GET", "/health");
    expect(generated.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);

    const honoured = await call(app, "GET", "/health", { headers: { "x-request-id": "trace-abc-12345" } });
    expect(honoured.headers["x-request-id"]).toBe("trace-abc-12345");

    const hostile = await call(app, "GET", "/health", { headers: { "x-request-id": "bad id\u0000<script>" } });
    expect(hostile.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("returns errors in the standard envelope with the request id", async () => {
    const response = await call(app, "GET", "/api/v1/does-not-exist", { headers: { "x-request-id": "req-envelope-1" } });
    expect(response.status).toBe(404);
    expect(response.body).toEqual({
      error: { code: "ROUTE_NOT_FOUND", message: expect.any(String), requestId: "req-envelope-1" },
    });
  });

  it("rejects schema-invalid input with VALIDATION_ERROR and field paths", async () => {
    const response = await call(app, "POST", "/api/v1/auth/wallet/challenge", {
      body: { address: "not-a-solana-address", action: "steal_funds" },
    });
    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe("VALIDATION_ERROR");
    const paths = response.body.error.details.map((detail: { path: string }) => detail.path);
    expect(paths).toEqual(expect.arrayContaining(["body.address", "body.action"]));
  });

  it("rejects malformed JSON, non-JSON media types and oversized bodies", async () => {
    const malformed = await app.inject({
      method: "POST",
      url: "/api/v1/auth/wallet/challenge",
      headers: { "content-type": "application/json" },
      payload: "{not json",
    });
    expect(malformed.statusCode).toBe(400);
    expect(malformed.json().error.code).toBe("INVALID_REQUEST_BODY");

    const textPlain = await app.inject({
      method: "POST",
      url: "/api/v1/auth/wallet/challenge",
      headers: { "content-type": "text/plain" },
      payload: "hello",
    });
    expect(textPlain.statusCode).toBe(415);
    expect(textPlain.json().error.code).toBe("UNSUPPORTED_MEDIA_TYPE");

    const oversized = await call(app, "POST", "/api/v1/auth/wallet/challenge", {
      body: { address: "x".repeat(4096) },
    });
    expect(oversized.status).toBe(413);
    expect(oversized.body.error.code).toBe("PAYLOAD_TOO_LARGE");
  });

  it("requires authentication on protected routes and rejects malformed authorization headers", async () => {
    const missing = await call(app, "GET", "/api/v1/auth/me");
    expect(missing.status).toBe(401);
    expect(missing.body.error.code).toBe("UNAUTHENTICATED");

    const malformed = await call(app, "GET", "/api/v1/auth/me", { headers: { authorization: "Basic dXNlcjpwYXNz" } });
    expect(malformed.status).toBe(401);
    expect(malformed.body.error.code).toBe("INVALID_CREDENTIALS");

    const unknownToken = await call(app, "GET", "/api/v1/auth/me", { token: "sk_live_somethingelse" });
    expect(unknownToken.body.error.code).toBe("INVALID_CREDENTIALS");
  });

  it("rejects the wrong credential type before any database lookup", async () => {
    // The database is unreachable, so a 403 (not 500) proves no lookup happened.
    const agentKeyOnUserRoute = await call(app, "GET", "/api/v1/auth/me", {
      token: "fuse_ak_abcdefghijkl_11111111111111111111111111111111",
    });
    expect(agentKeyOnUserRoute.status).toBe(403);
    expect(agentKeyOnUserRoute.body.error.code).toBe("WRONG_PRINCIPAL_TYPE");

    const sessionOnAgentRoute = await call(app, "GET", "/api/v1/agent/me", {
      token: "fuse_sess_11111111111111111111111111111111",
    });
    expect(sessionOnAgentRoute.status).toBe(403);
    expect(sessionOnAgentRoute.body.error.code).toBe("WRONG_PRINCIPAL_TYPE");
  });

  it("hides internal error details when a dependency fails", async () => {
    const wallet = await createTestWallet();
    const response = await call(app, "POST", "/api/v1/auth/wallet/challenge", { body: { address: wallet.address } });
    expect(response.status).toBe(500);
    expect(response.body.error).toEqual({ code: "INTERNAL_ERROR", message: "An unexpected error occurred", requestId: expect.any(String) });
    const raw = JSON.stringify(response.body);
    expect(raw).not.toMatch(/ECONNREFUSED|postgres|stack|at .*\.ts/i);
    // The cause is still logged for operators.
    expect(logs.text()).toContain("request failed");
  });

  it("sets security headers and no-store caching", async () => {
    const response = await call(app, "GET", "/health");
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
    expect(response.headers["x-frame-options"]).toBe("SAMEORIGIN");
    expect(response.headers["cache-control"]).toBe("no-store");
  });

  it("allows configured CORS origins only", async () => {
    const allowed = await app.inject({
      method: "OPTIONS",
      url: "/api/v1/organizations",
      headers: { origin: "https://app.fuse.test", "access-control-request-method": "POST" },
    });
    expect(allowed.headers["access-control-allow-origin"]).toBe("https://app.fuse.test");
    expect(allowed.headers["access-control-allow-credentials"]).toBeUndefined();

    const denied = await app.inject({
      method: "OPTIONS",
      url: "/api/v1/organizations",
      headers: { origin: "https://evil.example", "access-control-request-method": "POST" },
    });
    expect(denied.headers["access-control-allow-origin"]).toBeUndefined();

    // Regression (Part 4, F4-06): the owner-only security-settings endpoint uses PUT.
    const put = await app.inject({
      method: "OPTIONS",
      url: "/api/v1/organizations/00000000-0000-4000-8000-000000000000/security-settings",
      headers: { origin: "https://app.fuse.test", "access-control-request-method": "PUT" },
    });
    expect(String(put.headers["access-control-allow-methods"])).toContain("PUT");
  });

  it("applies the stricter cost limit to dry-run endpoints that may call the AI provider (F5-01)", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 32; i += 1) {
      const response = await app.inject({ method: "POST", url: "/api/v1/transactions/validate", remoteAddress: "10.9.9.9", headers: { authorization: "Bearer fuse_ak_aaaaaaaaaaaa_x" }, payload: {} });
      statuses.push(response.statusCode);
    }
    expect(statuses.slice(0, 30).every((status) => status !== 429)).toBe(true);
    expect(statuses.slice(30)).toEqual([429, 429]);
  });

  it("publishes an OpenAPI 3.1 document covering every Part 1 route", async () => {
    const response = await app.inject({ method: "GET", url: "/docs/json" });
    expect(response.statusCode).toBe(200);
    const document = response.json();
    expect(document.openapi).toBe("3.1.0");
    expect(Object.keys(document.paths)).toEqual(
      expect.arrayContaining([
        "/health",
        "/ready",
        "/api/v1/auth/wallet/challenge",
        "/api/v1/auth/wallet/verify",
        "/api/v1/auth/me",
        "/api/v1/organizations",
        "/api/v1/organizations/{id}",
        "/api/v1/agents",
        "/api/v1/agents/{id}",
        "/api/v1/agents/{id}/api-keys",
        "/api/v1/agents/{id}/api-keys/{keyId}/rotate",
        "/api/v1/agents/{id}/api-keys/{keyId}",
        "/api/v1/vaults",
        "/api/v1/vaults/{id}/balance",
        "/api/v1/vaults/{id}/policies/prepare",
        "/api/v1/policies/{id}/revoke/prepare",
        "/api/v1/admin-transactions/{id}/submit",
        "/api/v1/transactions/prepare",
        "/api/v1/transactions/submit",
        "/api/v1/transactions/{id}/status",
        "/api/v1/agent/policies",
      ]),
    );
  });
});

describe("rate limiting", () => {
  it("returns 429 RATE_LIMITED with retry metadata once the auth limit is exceeded", async () => {
    const app = await buildApp({
      config: testConfig({ DATABASE_URL: UNREACHABLE_DB, AUTH_RATE_LIMIT_MAX: "3", RATE_LIMIT_MAX: "1000" }),
    });
    try {
      const statuses: number[] = [];
      let last;
      for (let i = 0; i < 5; i += 1) {
        last = await call(app, "POST", "/api/v1/auth/wallet/challenge", { body: { address: "invalid" } });
        statuses.push(last.status);
      }
      expect(statuses).toEqual([400, 400, 400, 429, 429]);
      expect(last?.body.error.code).toBe("RATE_LIMITED");
      expect(last?.headers["retry-after"]).toBeDefined();
      // Health is exempt so probes are never throttled.
      expect((await call(app, "GET", "/health")).status).toBe(200);
    } finally {
      await app.close();
    }
  });

  it("applies the global limit to all other routes", async () => {
    const app = await buildApp({ config: testConfig({ DATABASE_URL: UNREACHABLE_DB, RATE_LIMIT_MAX: "2" }) });
    try {
      const statuses = [];
      for (let i = 0; i < 3; i += 1) statuses.push((await call(app, "GET", "/api/v1/auth/me")).status);
      expect(statuses).toEqual([401, 401, 429]);
    } finally {
      await app.close();
    }
  });
});

describe("error mapping", () => {
  it("passes through AppError codes and statuses", () => {
    const { statusCode, body } = toErrorResponse(new AppError("LAST_OWNER", "keep one owner"), "r1");
    expect(statusCode).toBe(409);
    expect(body).toEqual({ code: "LAST_OWNER", message: "keep one owner", requestId: "r1" });
  });

  it("never exposes messages of unexpected errors", () => {
    const { statusCode, body } = toErrorResponse(new Error("password=hunter2 at db.internal:5432"), "r2");
    expect(statusCode).toBe(500);
    expect(body.message).toBe("An unexpected error occurred");
    expect(JSON.stringify(body)).not.toContain("hunter2");
  });
});
