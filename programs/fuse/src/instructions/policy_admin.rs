use anchor_lang::prelude::*;

use crate::constants::*;
use crate::errors::FuseError;
use crate::events::*;
use crate::policy::{validate_agent, validate_policy_params, PolicyParams};
use crate::state::*;

// ------------------------------------------------------------------ delegate_agent

#[derive(Accounts)]
#[instruction(agent: Pubkey)]
pub struct DelegateAgent<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(
        mut,
        seeds = [VAULT_SEED, vault.owner.as_ref(), &vault.vault_id.to_le_bytes()],
        bump = vault.bump,
        has_one = owner @ FuseError::NotVaultOwner,
        constraint = vault.version == ACCOUNT_VERSION @ FuseError::UnsupportedAccountVersion,
    )]
    pub vault: Account<'info, Vault>,
    /// `init` fails if the PDA exists, so a (vault, agent) pair can be delegated only once.
    /// Combined with policies never being closed, revocation is terminal and counters can
    /// never be reset by recreating the account.
    #[account(
        init,
        payer = owner,
        space = 8 + AgentPolicy::INIT_SPACE,
        seeds = [POLICY_SEED, vault.key().as_ref(), agent.as_ref()],
        bump
    )]
    pub policy: Account<'info, AgentPolicy>,
    pub system_program: Program<'info, System>,
}

pub fn handle_delegate_agent(ctx: Context<DelegateAgent>, agent: Pubkey, params: PolicyParams) -> Result<()> {
    let vault_key = ctx.accounts.vault.key();
    validate_agent(&agent, &ctx.accounts.vault.owner, &vault_key)?;
    validate_policy_params(&params, &vault_key)?;
    let now = Clock::get()?.unix_timestamp;

    let vault = &mut ctx.accounts.vault;
    vault.delegation_count = vault.delegation_count.checked_add(1).ok_or(error!(FuseError::ArithmeticOverflow))?;

    let policy = &mut ctx.accounts.policy;
    policy.version = ACCOUNT_VERSION;
    policy.bump = ctx.bumps.policy;
    policy.vault = vault_key;
    policy.agent = agent;
    policy.mint = vault.mint;
    policy.status = AgentStatus::Active;
    policy.policy_version = 1;
    apply_params(policy, params);
    policy.day_index = 0;
    policy.spent_in_day = 0;
    policy.lifetime_spent = 0;
    policy.payment_count = 0;
    policy.last_payment_at = 0;
    policy.created_at = now;
    policy.updated_at = now;
    policy.revoked_at = 0;
    emit!(AgentDelegated { vault: vault_key, policy: policy.key(), agent });
    Ok(())
}

fn apply_params(policy: &mut AgentPolicy, params: PolicyParams) {
    policy.operations = params.operations;
    policy.max_per_payment = params.max_per_payment;
    policy.daily_limit = params.daily_limit;
    policy.lifetime_limit = params.lifetime_limit;
    policy.valid_from = params.valid_from;
    policy.valid_until = params.valid_until;
    policy.recipient_mode = params.recipient_mode;
    policy.allowlist = params.allowlist;
}

// ------------------------------------------------------------------ owner policy administration

#[derive(Accounts)]
pub struct OwnerPolicyAdmin<'info> {
    pub owner: Signer<'info>,
    #[account(
        seeds = [VAULT_SEED, vault.owner.as_ref(), &vault.vault_id.to_le_bytes()],
        bump = vault.bump,
        has_one = owner @ FuseError::NotVaultOwner,
        constraint = vault.version == ACCOUNT_VERSION @ FuseError::UnsupportedAccountVersion,
    )]
    pub vault: Account<'info, Vault>,
    #[account(
        mut,
        seeds = [POLICY_SEED, vault.key().as_ref(), policy.agent.as_ref()],
        bump = policy.bump,
        has_one = vault @ FuseError::PolicyVaultMismatch,
        constraint = policy.version == ACCOUNT_VERSION @ FuseError::UnsupportedAccountVersion,
    )]
    pub policy: Account<'info, AgentPolicy>,
}

/// Replaces limits, validity, recipients and operations. NEVER touches spending counters, so an
/// update cannot reset consumed allowances. Limits may be lowered below what has been consumed;
/// the remaining allowance is then zero. Status is unchanged (use pause/resume/revoke).
pub fn handle_update_policy(ctx: Context<OwnerPolicyAdmin>, params: PolicyParams) -> Result<()> {
    let vault_key = ctx.accounts.vault.key();
    let policy = &mut ctx.accounts.policy;
    require!(policy.status != AgentStatus::Revoked, FuseError::AgentRevoked);
    validate_policy_params(&params, &vault_key)?;
    policy.policy_version = policy.policy_version.checked_add(1).ok_or(error!(FuseError::PolicyVersionOverflow))?;
    apply_params(policy, params);
    policy.updated_at = Clock::get()?.unix_timestamp;
    emit!(PolicyUpdated { vault: vault_key, policy: policy.key(), policy_version: policy.policy_version });
    Ok(())
}

fn emit_status(policy_key: Pubkey, policy: &AgentPolicy) {
    let status = match policy.status {
        AgentStatus::Active => 0,
        AgentStatus::Paused => 1,
        AgentStatus::Revoked => 2,
    };
    emit!(AgentStatusChanged { vault: policy.vault, policy: policy_key, agent: policy.agent, status });
}

pub fn handle_pause_agent(ctx: Context<OwnerPolicyAdmin>) -> Result<()> {
    let policy = &mut ctx.accounts.policy;
    match policy.status {
        AgentStatus::Active => {}
        AgentStatus::Paused => return err!(FuseError::AgentAlreadyPaused),
        AgentStatus::Revoked => return err!(FuseError::AgentRevoked),
    }
    policy.status = AgentStatus::Paused;
    policy.updated_at = Clock::get()?.unix_timestamp;
    emit_status(policy.key(), policy);
    Ok(())
}

/// Only a paused (never a revoked) authorization can be resumed.
pub fn handle_resume_agent(ctx: Context<OwnerPolicyAdmin>) -> Result<()> {
    let policy = &mut ctx.accounts.policy;
    match policy.status {
        AgentStatus::Paused => {}
        AgentStatus::Active => return err!(FuseError::AgentNotPaused),
        AgentStatus::Revoked => return err!(FuseError::AgentRevoked),
    }
    policy.status = AgentStatus::Active;
    policy.updated_at = Clock::get()?.unix_timestamp;
    emit_status(policy.key(), policy);
    Ok(())
}

/// Terminal. There is no instruction that leaves `Revoked`, and the policy PDA is never closed.
pub fn handle_revoke_agent(ctx: Context<OwnerPolicyAdmin>) -> Result<()> {
    let policy = &mut ctx.accounts.policy;
    require!(policy.status != AgentStatus::Revoked, FuseError::AgentRevoked);
    let now = Clock::get()?.unix_timestamp;
    policy.status = AgentStatus::Revoked;
    policy.revoked_at = now;
    policy.updated_at = now;
    emit_status(policy.key(), policy);
    Ok(())
}
