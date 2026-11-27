import { address, getProgramDerivedAddress, isOffCurveAddress } from "@solana/addresses";
import { getBase58Decoder, getBase58Encoder } from "@solana/codecs-strings";
import { describe, expect, it } from "vitest";
import { buildChallengeMessage } from "../../src/modules/auth/challenge-message.js";
import { verifyWalletSignature } from "../../src/modules/auth/signature.js";
import { createTestWallet } from "../helpers/wallet.js";

const issuedAt = new Date("2026-11-27T12:00:00.000Z");
const expiresAt = new Date("2026-11-27T12:05:00.000Z");

describe("challenge message format", () => {
  it("binds domain, address, URI, chain, nonce, issue/expiry times, request id and action", () => {
    const message = buildChallengeMessage({
      challengeId: "8a6f9a9e-6d4e-4d7a-9a5e-6a4c0f3f3b11",
      action: "sign_in",
      domain: "app.fuse.test",
      uri: "https://app.fuse.test",
      chainId: "devnet",
      address: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin",
      nonce: "AbCdEfGh12345678",
      issuedAt,
      expiresAt,
    });
    const lines = message.split("\n");
    expect(lines[0]).toBe("app.fuse.test wants you to sign in with your Solana account:");
    expect(lines[1]).toBe("9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin");
    expect(message).toContain("URI: https://app.fuse.test");
    expect(message).toContain("Chain ID: devnet");
    expect(message).toContain("Nonce: AbCdEfGh12345678");
    expect(message).toContain("Issued At: 2026-11-27T12:00:00.000Z");
    expect(message).toContain("Expiration Time: 2026-11-27T12:05:00.000Z");
    expect(message).toContain("Request ID: 8a6f9a9e-6d4e-4d7a-9a5e-6a4c0f3f3b11");
    expect(message).toContain("- urn:fuse:action:sign_in");
    expect(message).toContain("does not authorize any blockchain transaction");
  });

  it("binds the user for link_wallet and the agent for associate_agent_key", () => {
    const common = {
      challengeId: "8a6f9a9e-6d4e-4d7a-9a5e-6a4c0f3f3b11",
      domain: "d.test",
      uri: "https://d.test",
      chainId: "devnet",
      address: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin",
      nonce: "AbCdEfGh12345678",
      issuedAt,
      expiresAt,
    };
    const link = buildChallengeMessage({ ...common, action: "link_wallet", userId: "user-1" });
    expect(link).toContain("urn:fuse:user:user-1");
    expect(link).toContain("urn:fuse:action:link_wallet");
    const associate = buildChallengeMessage({
      ...common,
      action: "associate_agent_key",
      userId: "user-1",
      agentId: "agent-1",
      organizationId: "org-1",
    });
    expect(associate).toContain("urn:fuse:agent:agent-1");
    expect(associate).toContain("urn:fuse:organization:org-1");
    expect(associate).toContain("On-chain authority is granted only by a vault owner");
    expect(() => buildChallengeMessage({ ...common, action: "associate_agent_key" })).toThrow();
  });
});

describe("Ed25519 wallet signature verification (real WebCrypto keys)", () => {
  it("accepts a genuine signature over the exact message", async () => {
    const wallet = await createTestWallet();
    const message = "hello fuse";
    expect(await verifyWalletSignature(wallet.address, message, await wallet.signMessage(message))).toBe(true);
  });

  it("rejects a signature over a different message", async () => {
    const wallet = await createTestWallet();
    const signature = await wallet.signMessage("message A");
    expect(await verifyWalletSignature(wallet.address, "message B", signature)).toBe(false);
    // A single trailing character is a different message.
    expect(await verifyWalletSignature(wallet.address, "message A ", signature)).toBe(false);
  });

  it("rejects a valid signature presented for a different address", async () => {
    const signer = await createTestWallet();
    const victim = await createTestWallet();
    const signature = await signer.signMessage("m");
    expect(await verifyWalletSignature(victim.address, "m", signature)).toBe(false);
  });

  it("rejects tampered, truncated and malformed signatures without throwing", async () => {
    const wallet = await createTestWallet();
    const signature = await wallet.signMessage("m");
    const bytes = new Uint8Array(getBase58Encoder().encode(signature));
    bytes[10] = (bytes[10] ?? 0) ^ 0x01;
    const tampered = getBase58Decoder().decode(bytes);
    expect(await verifyWalletSignature(wallet.address, "m", tampered)).toBe(false);
    expect(await verifyWalletSignature(wallet.address, "m", getBase58Decoder().decode(bytes.slice(0, 63)))).toBe(false);
    expect(await verifyWalletSignature(wallet.address, "m", "not-base58-0OIl")).toBe(false);
    expect(await verifyWalletSignature(wallet.address, "m", "")).toBe(false);
  });

  it("rejects malformed and off-curve (PDA-style) addresses", async () => {
    const wallet = await createTestWallet();
    const signature = await wallet.signMessage("m");
    expect(await verifyWalletSignature("not-an-address", "m", signature)).toBe(false);
    const [pda] = await getProgramDerivedAddress({
      programAddress: address("11111111111111111111111111111111"),
      seeds: ["fuse-test"],
    });
    expect(isOffCurveAddress(pda)).toBe(true);
    expect(await verifyWalletSignature(pda, "m", signature)).toBe(false);
  });
});
