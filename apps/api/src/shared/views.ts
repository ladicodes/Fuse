import { z } from "zod";
import type { Agent, AgentApiKey, Organization, User, UserWallet } from "../db/schema.js";
import { apiKeyHint } from "./credentials.js";
import { apiKeyStatus } from "../modules/api-keys/service.js";
import { toIso, toIsoOrNull } from "./schemas.js";

/**
 * Public representations of resources. Response schemas are explicit allow-lists: fields not
 * declared here (digests, internal ids) are stripped by the serializer even if a handler
 * accidentally includes them.
 */

export const userSchema = z.object({
  id: z.uuid(),
  displayName: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export const userView = (user: User): z.infer<typeof userSchema> => ({
  id: user.id,
  displayName: user.displayName,
  createdAt: toIso(user.createdAt),
  updatedAt: toIso(user.updatedAt),
});

export const walletSchema = z.object({
  id: z.uuid(),
  address: z.string(),
  isPrimary: z.boolean(),
  verifiedAt: z.string(),
});
export const walletView = (wallet: UserWallet): z.infer<typeof walletSchema> => ({
  id: wallet.id,
  address: wallet.address,
  isPrimary: wallet.isPrimary,
  verifiedAt: toIso(wallet.verifiedAt),
});

export const roleSchema = z.enum(["owner", "operator"]);

export const organizationSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  role: roleSchema.describe("The caller's role in this organization"),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export const organizationView = (organization: Organization, role: "owner" | "operator"): z.infer<typeof organizationSchema> => ({
  id: organization.id,
  name: organization.name,
  role,
  createdAt: toIso(organization.createdAt),
  updatedAt: toIso(organization.updatedAt),
});

export const agentSchema = z.object({
  id: z.uuid(),
  organizationId: z.uuid(),
  name: z.string(),
  description: z.string().nullable(),
  publicKey: z.string().nullable().describe("Delegated signer public key (proof-of-possession verified), or null"),
  publicKeyVerifiedAt: z.string().nullable(),
  status: z.enum(["active", "disabled"]).describe("Off-chain API access status. Not on-chain authority."),
  metadata: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
  onChainAuthority: z
    .literal("not_delegated")
    .describe("Part 1 never grants on-chain authority. Delegation state is read from Solana from Part 2 onward."),
  createdAt: z.string(),
  updatedAt: z.string(),
  lastObservedAt: z.string().nullable(),
});
export const agentView = (agent: Agent): z.infer<typeof agentSchema> => ({
  id: agent.id,
  organizationId: agent.organizationId,
  name: agent.name,
  description: agent.description,
  publicKey: agent.publicKey,
  publicKeyVerifiedAt: toIsoOrNull(agent.publicKeyVerifiedAt),
  status: agent.status,
  metadata: agent.metadata,
  onChainAuthority: "not_delegated",
  createdAt: toIso(agent.createdAt),
  updatedAt: toIso(agent.updatedAt),
  lastObservedAt: toIsoOrNull(agent.lastObservedAt),
});

export const apiKeySchema = z.object({
  id: z.uuid(),
  agentId: z.uuid(),
  name: z.string(),
  keyPrefix: z.string(),
  hint: z.string().describe("Non-secret display form, e.g. fuse_ak_ab12cd34ef56_…"),
  status: z.enum(["active", "expired", "revoked"]),
  createdAt: z.string(),
  expiresAt: z.string().nullable(),
  revokedAt: z.string().nullable(),
  revocationReason: z.enum(["manual", "rotated"]).nullable(),
  lastUsedAt: z.string().nullable(),
  rotatedFromKeyId: z.uuid().nullable(),
});
export const apiKeyView = (key: AgentApiKey, now: Date): z.infer<typeof apiKeySchema> => ({
  id: key.id,
  agentId: key.agentId,
  name: key.name,
  keyPrefix: key.keyPrefix,
  hint: apiKeyHint(key.keyPrefix),
  status: apiKeyStatus(key, now),
  createdAt: toIso(key.createdAt),
  expiresAt: toIsoOrNull(key.expiresAt),
  revokedAt: toIsoOrNull(key.revokedAt),
  revocationReason: key.revocationReason,
  lastUsedAt: toIsoOrNull(key.lastUsedAt),
  rotatedFromKeyId: key.rotatedFromKeyId,
});

export const challengeSchema = z.object({
  challengeId: z.uuid(),
  action: z.enum(["sign_in", "link_wallet", "associate_agent_key"]),
  address: z.string(),
  message: z.string().describe("Exact UTF-8 text the wallet must sign (signMessage). Do not modify."),
  nonce: z.string(),
  issuedAt: z.string(),
  expiresAt: z.string(),
});
