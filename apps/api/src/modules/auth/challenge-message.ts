/**
 * Wallet challenge messages.
 *
 * Format follows Sign-In With Solana (SIWS, modelled on EIP-4361/CAIP-122) so wallets that
 * understand SIWS can display it in a structured way and check `domain` against the requesting
 * origin (phishing protection). Fuse adds the action and its bound resources as URNs.
 *
 * Security properties (docs/THREAT_MODEL.md §5.1):
 * - domain + URI bind the signature to this deployment (no cross-site reuse).
 * - chain ID binds it to the configured cluster.
 * - nonce + challenge id make each message unique; the server stores the exact message and
 *   verifies the signature against its stored copy, never against client-supplied text.
 * - issued-at / expiration bound the validity window; expiry is enforced server-side.
 * - the action and bound principal (user / agent) prevent a signature for one purpose from
 *   being used for another.
 * - the statement says explicitly that signing grants no blockchain or spending authority.
 */

export const WALLET_CHALLENGE_ACTIONS = ["sign_in", "link_wallet", "associate_agent_key"] as const;
export type WalletChallengeAction = (typeof WALLET_CHALLENGE_ACTIONS)[number];

export interface ChallengeMessageInput {
  challengeId: string;
  action: WalletChallengeAction;
  domain: string;
  uri: string;
  chainId: string;
  address: string;
  nonce: string;
  issuedAt: Date;
  expiresAt: Date;
  userId?: string | undefined;
  agentId?: string | undefined;
  organizationId?: string | undefined;
}

const NO_AUTHORITY =
  "This signature does not authorize any blockchain transaction and does not grant spending authority.";

function statementFor(input: ChallengeMessageInput): string {
  switch (input.action) {
    case "sign_in":
      return `Sign in to Fuse. ${NO_AUTHORITY}`;
    case "link_wallet":
      return `Link this wallet to Fuse account ${requireValue(input.userId, "userId")}. ${NO_AUTHORITY}`;
    case "associate_agent_key":
      return (
        `Register this key as the delegated signer of Fuse agent ${requireValue(input.agentId, "agentId")}. ` +
        `${NO_AUTHORITY} On-chain authority is granted only by a vault owner.`
      );
  }
}

function requireValue(value: string | undefined, name: string): string {
  if (value === undefined || value.length === 0) {
    throw new Error(`Challenge message for this action requires ${name}`);
  }
  return value;
}

export function buildChallengeMessage(input: ChallengeMessageInput): string {
  const resources = [`urn:fuse:action:${input.action}`];
  if (input.userId !== undefined) {
    resources.push(`urn:fuse:user:${input.userId}`);
  }
  if (input.organizationId !== undefined) {
    resources.push(`urn:fuse:organization:${input.organizationId}`);
  }
  if (input.agentId !== undefined) {
    resources.push(`urn:fuse:agent:${input.agentId}`);
  }
  return [
    `${input.domain} wants you to sign in with your Solana account:`,
    input.address,
    "",
    statementFor(input),
    "",
    `URI: ${input.uri}`,
    "Version: 1",
    `Chain ID: ${input.chainId}`,
    `Nonce: ${input.nonce}`,
    `Issued At: ${input.issuedAt.toISOString()}`,
    `Expiration Time: ${input.expiresAt.toISOString()}`,
    `Request ID: ${input.challengeId}`,
    "Resources:",
    ...resources.map((resource) => `- ${resource}`),
  ].join("\n");
}
