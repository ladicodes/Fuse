import {
  AgentStatus,
  findPolicyAddress,
  findVaultAddress,
  findVaultTokenAddress,
  getCreateVaultInstruction,
  getDelegateAgentInstruction,
  getDepositInstruction,
  getPauseAgentInstruction,
  getPauseVaultInstruction,
  getResumeAgentInstruction,
  getResumeVaultInstruction,
  getRevokeAgentInstruction,
  getUpdatePolicyInstruction,
  getWithdrawInstruction,
  RecipientMode,
  VaultStatus,
} from "@fuse/program-client";
import { describe, expect, it } from "vitest";
import { DAY, payIx, policyParams, ProgramEnv, setup, snapshot, T0, TOKEN } from "./harness.js";

describe("vault administration (actual SVM execution)", () => {
  it("creates a program-controlled vault whose token authority is the vault PDA", async () => {
    const f = await setup({ deposit: 0n });
    const vault = f.env.vault(f.vault);
    expect(vault).toMatchObject({
      version: 1,
      owner: f.owner.address,
      vaultId: f.vaultId,
      mint: f.mint,
      tokenAccount: f.vaultToken,
      status: VaultStatus.Active,
      delegationCount: 1,
    });
    expect(vault.vaultId).toBe(f.vaultId);
    // The SPL token account's authority is the vault PDA: no private key controls it.
    const info = f.env.svm.getAccount(f.vaultToken);
    if (!info.exists) throw new Error("vault token account missing");
    expect(info.programAddress).toBe("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
    const { getTokenDecoder } = await import("@solana-program/token");
    const token = getTokenDecoder().decode(info.data);
    expect(token.owner).toBe(f.vault);
    expect(token.mint).toBe(f.mint);
  });

  it("refuses to create the same vault twice (no re-initialization)", async () => {
    const f = await setup({ deposit: 0n });
    const result = await f.env.send(
      [getCreateVaultInstruction({ owner: f.owner, vault: f.vault, mint: f.mint, vaultTokenAccount: f.vaultToken, vaultId: f.vaultId })],
      f.owner,
    );
    expect(result.ok).toBe(false);
    expect(f.env.vault(f.vault).owner).toBe(f.owner.address);
  });

  it("accepts deposits of the vault mint only, from the depositor's own account", async () => {
    const f = await setup({ deposit: 0n });
    await f.env.mintTo(f.mint, f.mintAuthority, f.ownerToken, 50n * TOKEN);
    await f.env.mustSend(
      [getDepositInstruction({ depositor: f.owner, vault: f.vault, mint: f.mint, vaultTokenAccount: f.vaultToken, source: f.ownerToken, amount: 50n * TOKEN })],
      f.owner,
    );
    expect(f.env.tokenBalance(f.vaultToken)).toBe(50n * TOKEN);

    const otherMintAuthority = await f.env.wallet();
    const otherMint = await f.env.createMint(otherMintAuthority.address);
    const otherSource = await f.env.createTokenAccount(otherMint, f.owner.address);
    await f.env.mintTo(otherMint, otherMintAuthority, otherSource, TOKEN);
    const wrongMint = await f.env.send(
      [getDepositInstruction({ depositor: f.owner, vault: f.vault, mint: f.mint, vaultTokenAccount: f.vaultToken, source: otherSource, amount: TOKEN })],
      f.owner,
    );
    expect(wrongMint.ok ? "ok" : wrongMint.name).toBe("MintMismatch");
    // Someone else's token account cannot be used as the source, even if they hold funds.
    const theft = await f.env.send(
      [getDepositInstruction({ depositor: f.agent, vault: f.vault, mint: f.mint, vaultTokenAccount: f.vaultToken, source: f.ownerToken, amount: TOKEN })],
      f.agent,
    );
    expect(theft.ok ? "ok" : theft.name).toBe("InvalidSourceAccount");
    const zero = await f.env.send(
      [getDepositInstruction({ depositor: f.owner, vault: f.vault, mint: f.mint, vaultTokenAccount: f.vaultToken, source: f.ownerToken, amount: 0n })],
      f.owner,
    );
    expect(zero.ok ? "ok" : zero.name).toBe("ZeroAmount");
  });

  it("lets only the owner withdraw, including while paused, and never beyond the balance", async () => {
    const f = await setup();
    await f.env.mustSend([getPauseVaultInstruction({ owner: f.owner, vault: f.vault })], f.owner);
    await f.env.mustSend(
      [getWithdrawInstruction({ owner: f.owner, vault: f.vault, mint: f.mint, vaultTokenAccount: f.vaultToken, destination: f.ownerToken, amount: 30n * TOKEN })],
      f.owner,
    );
    expect(f.env.tokenBalance(f.vaultToken)).toBe(70n * TOKEN);
    expect(f.env.tokenBalance(f.ownerToken)).toBe(30n * TOKEN);

    // The agent (or anyone) signing as "owner" is rejected; balances unchanged.
    const before = snapshot(f);
    for (const signer of [f.agent, f.stranger]) {
      const theft = await f.env.send(
        [getWithdrawInstruction({ owner: signer, vault: f.vault, mint: f.mint, vaultTokenAccount: f.vaultToken, destination: f.strangerToken, amount: TOKEN })],
        signer,
      );
      expect(theft.ok ? "ok" : theft.name).toBe("NotVaultOwner");
    }
    expect(snapshot(f)).toEqual(before);

    const tooMuch = await f.env.send(
      [getWithdrawInstruction({ owner: f.owner, vault: f.vault, mint: f.mint, vaultTokenAccount: f.vaultToken, destination: f.ownerToken, amount: 70n * TOKEN + 1n })],
      f.owner,
    );
    expect(tooMuch.ok ? "ok" : tooMuch.name).toBe("InsufficientVaultBalance");
    const toSelf = await f.env.send(
      [getWithdrawInstruction({ owner: f.owner, vault: f.vault, mint: f.mint, vaultTokenAccount: f.vaultToken, destination: f.vaultToken, amount: TOKEN })],
      f.owner,
    );
    // Aliasing source and destination is rejected (Anchor's duplicate-mutable-account guard fires
    // before Fuse's own InvalidRecipientAccount constraint; either is a hard rejection).
    expect(["ConstraintDuplicateMutableAccount", "InvalidRecipientAccount"]).toContain(toSelf.ok ? "ok" : toSelf.name);
  });

  it("pauses and resumes the vault (owner only) and blocks agent payments while paused", async () => {
    const f = await setup();
    const agentPause = await f.env.send([getPauseVaultInstruction({ owner: f.agent, vault: f.vault })], f.agent);
    expect(agentPause.ok ? "ok" : agentPause.name).toBe("NotVaultOwner");
    await f.env.mustSend([getPauseVaultInstruction({ owner: f.owner, vault: f.vault })], f.owner);
    expect(f.env.vault(f.vault).status).toBe(VaultStatus.Paused);
    const again = await f.env.send([getPauseVaultInstruction({ owner: f.owner, vault: f.vault })], f.owner);
    expect(again.ok ? "ok" : again.name).toBe("VaultAlreadyPaused");
    const blocked = await f.env.send([(await payIx(f, { amount: TOKEN })).ix], f.agent);
    expect(blocked.ok ? "ok" : blocked.name).toBe("VaultPaused");
    const agentResume = await f.env.send([getResumeVaultInstruction({ owner: f.agent, vault: f.vault })], f.agent);
    expect(agentResume.ok ? "ok" : agentResume.name).toBe("NotVaultOwner");
    await f.env.mustSend([getResumeVaultInstruction({ owner: f.owner, vault: f.vault })], f.owner);
    expect((await f.env.send([(await payIx(f, { amount: TOKEN })).ix], f.agent)).ok).toBe(true);
    const resumeActive = await f.env.send([getResumeVaultInstruction({ owner: f.owner, vault: f.vault })], f.owner);
    expect(resumeActive.ok ? "ok" : resumeActive.name).toBe("VaultNotPaused");
  });
});

describe("delegation and policy administration (actual SVM execution)", () => {
  it("creates a policy bound to the vault and agent with zeroed counters", async () => {
    const f = await setup();
    expect(f.env.policy(f.policy)).toMatchObject({
      version: 1,
      vault: f.vault,
      agent: f.agent.address,
      mint: f.mint,
      status: AgentStatus.Active,
      operations: 1,
      policyVersion: 1,
      maxPerPayment: 10n * TOKEN,
      dailyLimit: 25n * TOKEN,
      lifetimeLimit: 100n * TOKEN,
      recipientMode: RecipientMode.Allowlist,
      allowlist: [f.merchant.address],
      spentInDay: 0n,
      lifetimeSpent: 0n,
      paymentCount: 0n,
    });
  });

  it("rejects delegation by anyone but the owner, to the owner itself, and with invalid parameters", async () => {
    const f = await setup();
    const newAgent = await f.env.wallet();
    const policy = await findPolicyAddress(f.vault, newAgent.address);
    const byAgent = await f.env.send(
      [getDelegateAgentInstruction({ owner: f.agent, vault: f.vault, policy, agent: newAgent.address, params: policyParams({}, [f.merchant.address]) })],
      f.agent,
    );
    expect(byAgent.ok ? "ok" : byAgent.name).toBe("NotVaultOwner");

    const ownerPolicy = await findPolicyAddress(f.vault, f.owner.address);
    const toOwner = await f.env.send(
      [getDelegateAgentInstruction({ owner: f.owner, vault: f.vault, policy: ownerPolicy, agent: f.owner.address, params: policyParams({}, [f.merchant.address]) })],
      f.owner,
    );
    expect(toOwner.ok ? "ok" : toOwner.name).toBe("InvalidAgent");

    const cases: [Parameters<typeof policyParams>[0], string[], string][] = [
      [{ maxPerPayment: 0n }, [f.merchant.address], "InvalidPolicyLimits"],
      [{ maxPerPayment: 26n * TOKEN }, [f.merchant.address], "InvalidPolicyLimits"],
      [{ validFrom: T0, validUntil: T0 }, [f.merchant.address], "InvalidValidityWindow"],
      [{ operations: 2 }, [f.merchant.address], "UnsupportedOperation"],
      [{}, [], "InvalidRecipientMode"],
      [{}, [f.merchant.address, f.merchant.address], "AllowlistDuplicate"],
      [{}, [f.vault], "InvalidAllowlistEntry"],
    ];
    for (const [overrides, allowlist, expected] of cases) {
      const result = await f.env.send(
        [getDelegateAgentInstruction({ owner: f.owner, vault: f.vault, policy, agent: newAgent.address, params: policyParams(overrides, allowlist as never) })],
        f.owner,
      );
      expect(result.ok ? "ok" : result.name, JSON.stringify(overrides, (_k, v) => (typeof v === "bigint" ? v.toString() : v))).toBe(expected);
    }
    expect(f.env.exists(policy)).toBe(false);
  });

  it("updates policy configuration (owner only) without ever touching spending counters", async () => {
    const f = await setup();
    await f.env.mustSend([(await payIx(f, { amount: 8n * TOKEN })).ix], f.agent);
    await f.env.mustSend([(await payIx(f, { amount: 7n * TOKEN })).ix], f.agent);
    const before = f.env.policy(f.policy);
    expect(before.spentInDay).toBe(15n * TOKEN);

    // Agent tries to raise its own limits: rejected.
    const selfUpdate = await f.env.send(
      [getUpdatePolicyInstruction({ owner: f.agent, vault: f.vault, policy: f.policy, params: policyParams({ dailyLimit: 1000n * TOKEN, lifetimeLimit: 1000n * TOKEN }, [f.merchant.address, f.stranger.address]) })],
      f.agent,
    );
    expect(selfUpdate.ok ? "ok" : selfUpdate.name).toBe("NotVaultOwner");

    // Owner update with new limits: counters persist, version increments.
    await f.env.mustSend(
      [getUpdatePolicyInstruction({ owner: f.owner, vault: f.vault, policy: f.policy, params: policyParams({ dailyLimit: 20n * TOKEN }, [f.merchant.address]) })],
      f.owner,
    );
    const after = f.env.policy(f.policy);
    expect(after.policyVersion).toBe(2);
    expect(after.dailyLimit).toBe(20n * TOKEN);
    expect({ spent: after.spentInDay, lifetime: after.lifetimeSpent, count: after.paymentCount, day: after.dayIndex }).toEqual({
      spent: before.spentInDay,
      lifetime: before.lifetimeSpent,
      count: before.paymentCount,
      day: before.dayIndex,
    });
    // Remaining daily allowance is now 5 tokens: 6 fails, 5 succeeds.
    const over = await f.env.send([(await payIx(f, { amount: 6n * TOKEN })).ix], f.agent);
    expect(over.ok ? "ok" : over.name).toBe("ExceedsDailyLimit");
    await f.env.mustSend([(await payIx(f, { amount: 5n * TOKEN })).ix], f.agent);
  });

  it("allows lowering limits below consumption, leaving zero remaining allowance", async () => {
    const f = await setup();
    await f.env.mustSend([(await payIx(f, { amount: 10n * TOKEN })).ix], f.agent);
    await f.env.mustSend(
      [getUpdatePolicyInstruction({ owner: f.owner, vault: f.vault, policy: f.policy, params: policyParams({ maxPerPayment: 2n * TOKEN, dailyLimit: 5n * TOKEN, lifetimeLimit: 5n * TOKEN }, [f.merchant.address]) })],
      f.owner,
    );
    const result = await f.env.send([(await payIx(f, { amount: 1n })).ix], f.agent);
    expect(result.ok ? "ok" : result.name).toBe("ExceedsDailyLimit");
    expect(f.env.policy(f.policy).lifetimeSpent).toBe(10n * TOKEN);
  });

  it("pauses and resumes an agent; only the owner can", async () => {
    const f = await setup();
    const byAgent = await f.env.send([getResumeAgentInstruction({ owner: f.agent, vault: f.vault, policy: f.policy })], f.agent);
    expect(byAgent.ok ? "ok" : byAgent.name).toBe("NotVaultOwner");
    const resumeActive = await f.env.send([getResumeAgentInstruction({ owner: f.owner, vault: f.vault, policy: f.policy })], f.owner);
    expect(resumeActive.ok ? "ok" : resumeActive.name).toBe("AgentNotPaused");
    await f.env.mustSend([getPauseAgentInstruction({ owner: f.owner, vault: f.vault, policy: f.policy })], f.owner);
    expect(f.env.policy(f.policy).status).toBe(AgentStatus.Paused);
    const twice = await f.env.send([getPauseAgentInstruction({ owner: f.owner, vault: f.vault, policy: f.policy })], f.owner);
    expect(twice.ok ? "ok" : twice.name).toBe("AgentAlreadyPaused");
    const blocked = await f.env.send([(await payIx(f, { amount: TOKEN })).ix], f.agent);
    expect(blocked.ok ? "ok" : blocked.name).toBe("AgentPaused");
    const agentResumesItself = await f.env.send([getResumeAgentInstruction({ owner: f.agent, vault: f.vault, policy: f.policy })], f.agent);
    expect(agentResumesItself.ok ? "ok" : agentResumesItself.name).toBe("NotVaultOwner");
    await f.env.mustSend([getResumeAgentInstruction({ owner: f.owner, vault: f.vault, policy: f.policy })], f.owner);
    await f.env.mustSend([(await payIx(f, { amount: TOKEN })).ix], f.agent);
  });

  it("makes revocation terminal: no resume, no update, no re-delegation of the same signer", async () => {
    const f = await setup();
    await f.env.mustSend([(await payIx(f, { amount: 4n * TOKEN })).ix], f.agent);
    const byAgent = await f.env.send([getRevokeAgentInstruction({ owner: f.agent, vault: f.vault, policy: f.policy })], f.agent);
    expect(byAgent.ok ? "ok" : byAgent.name).toBe("NotVaultOwner");
    await f.env.mustSend([getRevokeAgentInstruction({ owner: f.owner, vault: f.vault, policy: f.policy })], f.owner);
    const revoked = f.env.policy(f.policy);
    expect(revoked.status).toBe(AgentStatus.Revoked);
    expect(revoked.revokedAt).toBe(f.env.now());

    for (const ix of [
      getResumeAgentInstruction({ owner: f.owner, vault: f.vault, policy: f.policy }),
      getPauseAgentInstruction({ owner: f.owner, vault: f.vault, policy: f.policy }),
      getRevokeAgentInstruction({ owner: f.owner, vault: f.vault, policy: f.policy }),
      getUpdatePolicyInstruction({ owner: f.owner, vault: f.vault, policy: f.policy, params: policyParams({}, [f.merchant.address]) }),
    ]) {
      const result = await f.env.send([ix], f.owner);
      expect(result.ok ? "ok" : result.name).toBe("AgentRevoked");
    }
    // Close-and-recreate bypass: delegating the same signer again fails because the policy PDA
    // still exists (it is never closed), so lifetime counters can never be reset.
    const redelegate = await f.env.send(
      [getDelegateAgentInstruction({ owner: f.owner, vault: f.vault, policy: f.policy, agent: f.agent.address, params: policyParams({}, [f.merchant.address]) })],
      f.owner,
    );
    expect(redelegate.ok).toBe(false);
    expect(redelegate.ok ? "" : redelegate.logs.join("\n")).toMatch(/already in use/);
    expect(f.env.policy(f.policy).lifetimeSpent).toBe(4n * TOKEN);
    const pay = await f.env.send([(await payIx(f, { amount: TOKEN })).ix], f.agent);
    expect(pay.ok ? "ok" : pay.name).toBe("AgentRevoked");
  });

  it("cannot administer one owner's policy through another owner's vault", async () => {
    const env = await ProgramEnv.create();
    const victim = await setup({ env });
    const attacker = await setup({ env });
    // Attacker signs as owner of THEIR vault but passes the victim's policy.
    const result = await env.send(
      [getUpdatePolicyInstruction({ owner: attacker.owner, vault: attacker.vault, policy: victim.policy, params: policyParams({ lifetimeLimit: 10_000n * TOKEN, dailyLimit: 10_000n * TOKEN }, [attacker.merchant.address]) })],
      attacker.owner,
    );
    expect(result.ok).toBe(false);
    expect(["ConstraintSeeds", "PolicyVaultMismatch"]).toContain(result.ok ? "" : result.name);
    expect(env.policy(victim.policy).lifetimeLimit).toBe(100n * TOKEN);
    const pause = await env.send([getRevokeAgentInstruction({ owner: attacker.owner, vault: attacker.vault, policy: victim.policy })], attacker.owner);
    expect(pause.ok).toBe(false);
    expect(env.policy(victim.policy).status).toBe(AgentStatus.Active);
  });

  it("derives distinct vaults per owner and vault id", async () => {
    const a = await findVaultAddress("11111111111111111111111111111112" as never, 1n);
    const b = await findVaultAddress("11111111111111111111111111111112" as never, 2n);
    expect(a).not.toBe(b);
    expect(await findVaultTokenAddress(a)).not.toBe(await findVaultTokenAddress(b));
    expect(DAY).toBe(86_400n);
  });
});
