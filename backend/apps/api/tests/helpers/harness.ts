import { Writable } from "node:stream";
import { expect } from "vitest";
import type { ZodApp } from "../../src/app-types.js";
import { buildApp } from "../../src/app.js";
import type { AppConfig } from "../../src/config/env.js";
import { ManualClock } from "../../src/shared/clock.js";
import { testConfig } from "./config.js";
import type { TestDatabase } from "./test-db.js";
import { createTestWallet, type TestWallet } from "./wallet.js";

/** Captures every log line the app writes, so tests can assert on redaction. */
export class LogCapture extends Writable {
  public readonly lines: string[] = [];

  public override _write(chunk: Buffer, _encoding: BufferEncoding, callback: () => void): void {
    this.lines.push(chunk.toString("utf8"));
    callback();
  }

  public text(): string {
    return this.lines.join("");
  }
}

export interface Harness {
  app: ZodApp;
  clock: ManualClock;
  logs: LogCapture;
  config: AppConfig;
  db: TestDatabase;
  close(): Promise<void>;
}

export async function createHarness(
  db: TestDatabase,
  overrides: Record<string, string | undefined> = {},
): Promise<Harness> {
  const config = testConfig({ LOG_LEVEL: "info", DATABASE_URL: db.url, ...overrides });
  const clock = new ManualClock();
  const logs = new LogCapture();
  const app = await buildApp({ config, database: db.handle, clock, logDestination: logs });
  return { app, clock, logs, config, db, close: () => app.close() };
}

// ------------------------------------------------------------------ HTTP helpers

export interface JsonResponse<T = unknown> {
  status: number;
  body: T;
  headers: Record<string, string | string[] | number | undefined>;
}

export async function call<T = any>(
  app: ZodApp,
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  url: string,
  options: { token?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<JsonResponse<T>> {
  const headers: Record<string, string> = { ...options.headers };
  if (options.token !== undefined) {
    headers["authorization"] = `Bearer ${options.token}`;
  }
  const response = await app.inject({
    method,
    url,
    headers,
    ...(options.body === undefined ? {} : { payload: options.body as Record<string, unknown> }),
  });
  return {
    status: response.statusCode,
    body: response.body.length > 0 ? (JSON.parse(response.body) as T) : (undefined as T),
    headers: response.headers,
  };
}

// ------------------------------------------------------------------ flow helpers

export interface SignedInUser {
  wallet: TestWallet;
  token: string;
  userId: string;
}

export async function signIn(app: ZodApp, wallet?: TestWallet): Promise<SignedInUser> {
  const w = wallet ?? (await createTestWallet());
  const challenge = await call(app, "POST", "/api/v1/auth/wallet/challenge", { body: { address: w.address } });
  expect(challenge.status, JSON.stringify(challenge.body)).toBe(201);
  const signature = await w.signMessage(challenge.body.data.message);
  const verified = await call(app, "POST", "/api/v1/auth/wallet/verify", {
    body: { challengeId: challenge.body.data.challengeId, signature },
  });
  expect(verified.status, JSON.stringify(verified.body)).toBe(200);
  return { wallet: w, token: verified.body.data.session.token, userId: verified.body.data.user.id };
}

export async function createOrganization(app: ZodApp, token: string, name = "Acme Robotics"): Promise<string> {
  const response = await call(app, "POST", "/api/v1/organizations", { token, body: { name } });
  expect(response.status, JSON.stringify(response.body)).toBe(201);
  return response.body.data.id as string;
}

export async function createAgent(app: ZodApp, token: string, organizationId: string, name = "research-agent"): Promise<string> {
  const response = await call(app, "POST", "/api/v1/agents", { token, body: { organizationId, name } });
  expect(response.status, JSON.stringify(response.body)).toBe(201);
  return response.body.data.id as string;
}

export async function createApiKey(
  app: ZodApp,
  token: string,
  agentId: string,
  body: Record<string, unknown> = { name: "primary" },
): Promise<{ id: string; secret: string }> {
  const response = await call(app, "POST", `/api/v1/agents/${agentId}/api-keys`, { token, body });
  expect(response.status, JSON.stringify(response.body)).toBe(201);
  return { id: response.body.data.apiKey.id as string, secret: response.body.data.secret as string };
}

export async function addMember(
  app: ZodApp,
  ownerToken: string,
  organizationId: string,
  member: SignedInUser,
  role: "owner" | "operator",
): Promise<void> {
  const response = await call(app, "POST", `/api/v1/organizations/${organizationId}/members`, {
    token: ownerToken,
    body: { walletAddress: member.wallet.address, role },
  });
  expect(response.status, JSON.stringify(response.body)).toBe(201);
}

/** An org with an owner, an operator, an agent and an outsider in a second org. */
export async function seedTenants(app: ZodApp) {
  const owner = await signIn(app);
  const operator = await signIn(app);
  const outsider = await signIn(app);
  const orgId = await createOrganization(app, owner.token, "Tenant A");
  await addMember(app, owner.token, orgId, operator, "operator");
  const outsiderOrgId = await createOrganization(app, outsider.token, "Tenant B");
  const agentId = await createAgent(app, owner.token, orgId);
  const outsiderAgentId = await createAgent(app, outsider.token, outsiderOrgId, "outsider-agent");
  return { owner, operator, outsider, orgId, outsiderOrgId, agentId, outsiderAgentId };
}
