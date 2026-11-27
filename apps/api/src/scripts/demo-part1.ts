import { getAddressFromPublicKey } from "@solana/addresses";
import { getBase58Decoder } from "@solana/codecs-strings";
import { generateKeyPair, signBytes } from "@solana/keys";
import { redactString } from "../shared/redact.js";

/**
 * Part 1 demonstration against a RUNNING API (`npm run dev` or `npm start`):
 *   FUSE_API_URL=http://127.0.0.1:3000 npm run demo:part1 -w @fuse/api
 *
 * Uses ephemeral in-memory Ed25519 keypairs (never persisted) as the owner wallet, an operator
 * wallet, an outsider wallet and an agent signer key. Every signature is genuine. Secrets in the
 * printed output are redacted. Nothing here touches Solana or moves funds (Part 1 has none).
 */
const baseUrl = process.env["FUSE_API_URL"] ?? "http://127.0.0.1:3000";
const base58 = getBase58Decoder();

interface Wallet {
  address: string;
  sign(message: string): Promise<string>;
}

async function wallet(): Promise<Wallet> {
  const keyPair = await generateKeyPair();
  return {
    address: await getAddressFromPublicKey(keyPair.publicKey),
    sign: async (message) => base58.decode(await signBytes(keyPair.privateKey, new TextEncoder().encode(message))),
  };
}

/** Reads a string field from a JSON response by dotted path, failing loudly if absent. */
function field(body: unknown, path: string): string {
  let current: unknown = body;
  for (const part of path.split(".")) {
    current = typeof current === "object" && current !== null ? (current as Record<string, unknown>)[part] : undefined;
  }
  if (typeof current !== "string") {
    throw new Error(`Response is missing string field ${path}`);
  }
  return current;
}

let step = 0;
async function api(
  label: string,
  method: string,
  path: string,
  options: { token?: string; body?: unknown; quiet?: boolean } = {},
): Promise<{ status: number; body: unknown }> {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(options.body === undefined ? {} : { "content-type": "application/json" }),
      ...(options.token === undefined ? {} : { authorization: `Bearer ${options.token}` }),
    },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  const text = await response.text();
  const body = text.length > 0 ? (JSON.parse(text) as unknown) : null;
  step += 1;
  const shown = options.quiet === true ? "(response omitted)" : redactString(JSON.stringify(body, null, 2));
  process.stdout.write(`\n[${String(step).padStart(2, "0")}] ${label}\n    ${method} ${path} -> ${String(response.status)}\n${shown.replace(/^/gm, "    ")}\n`);
  return { status: response.status, body };
}

async function signIn(w: Wallet, label: string): Promise<string> {
  const challenge = await api(`${label}: request sign-in challenge`, "POST", "/api/v1/auth/wallet/challenge", {
    body: { address: w.address },
  });
  const signature = await w.sign(field(challenge.body, "data.message"));
  const verified = await api(`${label}: verify signature -> session`, "POST", "/api/v1/auth/wallet/verify", {
    body: { challengeId: field(challenge.body, "data.challengeId"), signature },
  });
  return field(verified.body, "data.session.token");
}

function expectStatus(actual: number, expected: number, what: string): void {
  if (actual !== expected) {
    throw new Error(`Demo expectation failed: ${what}: expected HTTP ${String(expected)}, got ${String(actual)}`);
  }
  process.stdout.write(`    ✔ ${what}\n`);
}

async function main(): Promise<void> {
  process.stdout.write(`Fuse Part 1 demonstration against ${baseUrl}\n`);
  expectStatus((await api("liveness", "GET", "/health")).status, 200, "health");
  expectStatus((await api("readiness (DB + migrations)", "GET", "/ready")).status, 200, "ready");

  const owner = await wallet();
  const operator = await wallet();
  const outsider = await wallet();
  const agentSigner = await wallet();

  const ownerToken = await signIn(owner, "owner");
  const operatorToken = await signIn(operator, "operator");
  const outsiderToken = await signIn(outsider, "outsider");

  const org = await api("owner creates organization", "POST", "/api/v1/organizations", { token: ownerToken, body: { name: "Demo Robotics" } });
  const orgId = field(org.body, "data.id");
  await api("owner adds operator by verified wallet", "POST", `/api/v1/organizations/${orgId}/members`, {
    token: ownerToken,
    body: { walletAddress: operator.address, role: "operator" },
  });

  const agent = await api("operator registers an agent (no on-chain authority)", "POST", "/api/v1/agents", {
    token: operatorToken,
    body: { organizationId: orgId, name: "research-agent", description: "Pays for research APIs", metadata: { team: "research" } },
  });
  const agentId = field(agent.body, "data.id");

  const keyChallenge = await api("owner starts signer-key association", "POST", `/api/v1/agents/${agentId}/signer-key/challenge`, {
    token: ownerToken,
    body: { publicKey: agentSigner.address },
  });
  await api("agent key proves possession", "POST", `/api/v1/agents/${agentId}/signer-key/verify`, {
    token: ownerToken,
    body: { challengeId: field(keyChallenge.body, "data.challengeId"), signature: await agentSigner.sign(field(keyChallenge.body, "data.message")) },
  });

  const created = await api("owner issues an agent API key (secret shown once)", "POST", `/api/v1/agents/${agentId}/api-keys`, {
    token: ownerToken,
    body: { name: "primary" },
  });
  const apiKey = field(created.body, "data.secret");
  const keyId = field(created.body, "data.apiKey.id");

  expectStatus((await api("agent authenticates with its key", "GET", "/api/v1/agent/me", { token: apiKey })).status, 200, "agent key works");
  expectStatus(
    (await api("agent key cannot issue keys for itself", "POST", `/api/v1/agents/${agentId}/api-keys`, { token: apiKey, body: { name: "x" } })).status,
    403,
    "agent principal rejected on admin endpoint",
  );
  expectStatus(
    (await api("operator cannot issue keys (owner-only)", "POST", `/api/v1/agents/${agentId}/api-keys`, { token: operatorToken, body: { name: "x" } })).status,
    403,
    "role enforcement",
  );
  expectStatus(
    (await api("outsider cannot see the agent", "GET", `/api/v1/agents/${agentId}`, { token: outsiderToken })).status,
    404,
    "cross-organization isolation",
  );

  const rotated = await api("owner rotates the key (old key revoked immediately)", "POST", `/api/v1/agents/${agentId}/api-keys/${keyId}/rotate`, {
    token: ownerToken,
    body: {},
  });
  const newKey = field(rotated.body, "data.secret");
  expectStatus((await api("old key after rotation", "GET", "/api/v1/agent/me", { token: apiKey })).status, 401, "rotated key rejected");
  expectStatus((await api("new key after rotation", "GET", "/api/v1/agent/me", { token: newKey, quiet: true })).status, 200, "successor key works");

  await api("operator revokes the key (containment)", "DELETE", `/api/v1/agents/${agentId}/api-keys/${field(rotated.body, "data.apiKey.id")}`, {
    token: operatorToken,
  });
  expectStatus((await api("revoked key", "GET", "/api/v1/agent/me", { token: newKey })).status, 401, "revoked key rejected");

  await api("audit trail (latest 5)", "GET", `/api/v1/organizations/${orgId}/audit-events?limit=5`, { token: ownerToken });
  process.stdout.write("\nPart 1 demonstration completed: all expectations met.\n");
}

main().catch((error: unknown) => {
  process.stderr.write(`\n${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
