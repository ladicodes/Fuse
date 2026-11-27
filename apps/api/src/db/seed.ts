import { getAddressFromPublicKey } from "@solana/addresses";
import { getBase58Decoder } from "@solana/codecs-strings";
import { generateKeyPair, signBytes } from "@solana/keys";
import { loadConfig } from "../config/env.js";
import { AgentService } from "../modules/agents/service.js";
import { ApiKeyService } from "../modules/api-keys/service.js";
import { AuthService } from "../modules/auth/service.js";
import { OrganizationService } from "../modules/organizations/service.js";
import { systemClock } from "../shared/clock.js";
import { createDatabase } from "./client.js";

/**
 * Development seed (`npm run db:seed`). Refuses to run in production.
 *
 * Seed data is created through the real services, including a genuine wallet-signature
 * sign-in, so it satisfies every invariant the API enforces (no fabricated "verified" wallets).
 * The demo owner wallet is an ephemeral in-memory keypair that is discarded: no private key is
 * written anywhere. To manage the seeded organization from your own wallet, sign in with it and
 * have the printed session add you as a member, or simply create your own organization.
 *
 * Printed credentials are DEVELOPMENT-ONLY and expire (session) or can be revoked (API key).
 */
async function main(): Promise<void> {
  const config = loadConfig(process.env);
  if (config.isProduction) {
    throw new Error("Refusing to seed a production database");
  }
  const handle = createDatabase({ url: config.database.url, poolMax: 2 });
  try {
    const auth = new AuthService(handle.db, config, systemClock);
    const organizations = new OrganizationService(handle.db);
    const agents = new AgentService(handle.db);
    const apiKeys = new ApiKeyService(handle.db, config, systemClock);
    const requestId = "seed";

    const keyPair = await generateKeyPair();
    const ownerAddress = await getAddressFromPublicKey(keyPair.publicKey);
    const challenge = await auth.issueChallenge({ action: "sign_in", address: ownerAddress, requestId });
    const signature = getBase58Decoder().decode(
      await signBytes(keyPair.privateKey, new TextEncoder().encode(challenge.message)),
    );
    const session = await auth.signIn({ challengeId: challenge.challengeId, signature, requestId });
    const actor = { type: "user" as const, userId: session.user.id, sessionId: session.sessionId, walletAddress: ownerAddress };
    await auth.updateProfile(actor, "Demo Owner (seed)", requestId);

    const { organization } = await organizations.create(actor, `Demo Organization ${new Date().toISOString().slice(0, 19)}`, requestId);
    const research = await agents.create(
      actor,
      {
        organizationId: organization.id,
        name: "research-agent",
        description: "Autonomous research agent that pays for data APIs (demo)",
        metadata: { purpose: "demo", seeded: true },
      },
      requestId,
    );
    await agents.create(
      actor,
      { organizationId: organization.id, name: "procurement-agent", description: "Purchases compute credits (demo)", metadata: { seeded: true } },
      requestId,
    );
    const key = await apiKeys.create(actor, research.id, { name: "seed-key" }, requestId);

    const lines = [
      "Seed complete (DEVELOPMENT ONLY — never use these credentials elsewhere).",
      `  organizationId:       ${organization.id}`,
      `  owner wallet:         ${ownerAddress} (ephemeral keypair, discarded)`,
      `  owner session token:  ${session.token} (expires ${session.expiresAt.toISOString()})`,
      `  research agent id:    ${research.id}`,
      `  research agent key:   ${key.secret}`,
      "No on-chain authority exists for these agents; delegation is created by a vault owner in Part 2.",
    ];
    process.stdout.write(`${lines.join("\n")}\n`);
  } finally {
    await handle.close();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`Seed failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
