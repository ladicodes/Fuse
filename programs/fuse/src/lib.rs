//! Fuse: a programmable financial firewall for autonomous AI agents.
//!
//! The program is the authoritative enforcement layer: every agent payment is checked here
//! against the owner's policy, however the transaction was built or submitted. There is no admin
//! key, no arbitrary CPI and no instruction that lets anyone except the vault owner move funds
//! other than through a policy-compliant `pay`. See docs/PROTOCOL.md.

pub mod constants;
pub mod errors;
pub mod events;
pub mod instructions;
pub mod policy;
pub mod state;

use anchor_lang::prelude::*;

pub use constants::*;
pub use errors::FuseError;
pub use instructions::*;
pub use policy::PolicyParams;
pub use state::*;

declare_id!("2D9rrDUKRz2wUQ6dCmQbvW4hVQ2Ye9c2XvU8QCJSg1n9");

#[program]
pub mod fuse {
    use super::*;

    /// Owner creates a vault PDA and its program-controlled token account for `mint`.
    pub fn create_vault(ctx: Context<CreateVault>, vault_id: u64) -> Result<()> {
        instructions::vault_admin::handle_create_vault(ctx, vault_id)
    }

    /// Anyone deposits tokens of the vault mint.
    pub fn deposit(ctx: Context<Deposit>, amount: u64) -> Result<()> {
        instructions::vault_admin::handle_deposit(ctx, amount)
    }

    /// Owner withdraws to any token account of the vault mint.
    pub fn withdraw(ctx: Context<Withdraw>, amount: u64) -> Result<()> {
        instructions::vault_admin::handle_withdraw(ctx, amount)
    }

    pub fn pause_vault(ctx: Context<OwnerVaultAdmin>) -> Result<()> {
        instructions::vault_admin::handle_pause_vault(ctx)
    }

    pub fn resume_vault(ctx: Context<OwnerVaultAdmin>) -> Result<()> {
        instructions::vault_admin::handle_resume_vault(ctx)
    }

    /// Owner grants an agent signer a bounded spending policy (once per (vault, agent)).
    pub fn delegate_agent(ctx: Context<DelegateAgent>, agent: Pubkey, params: PolicyParams) -> Result<()> {
        instructions::policy_admin::handle_delegate_agent(ctx, agent, params)
    }

    /// Owner replaces policy configuration; counters are never touched.
    pub fn update_policy(ctx: Context<OwnerPolicyAdmin>, params: PolicyParams) -> Result<()> {
        instructions::policy_admin::handle_update_policy(ctx, params)
    }

    pub fn pause_agent(ctx: Context<OwnerPolicyAdmin>) -> Result<()> {
        instructions::policy_admin::handle_pause_agent(ctx)
    }

    pub fn resume_agent(ctx: Context<OwnerPolicyAdmin>) -> Result<()> {
        instructions::policy_admin::handle_resume_agent(ctx)
    }

    /// Terminal revocation of an agent's authority.
    pub fn revoke_agent(ctx: Context<OwnerPolicyAdmin>) -> Result<()> {
        instructions::policy_admin::handle_revoke_agent(ctx)
    }

    /// Agent-signed, policy-checked SPL token payment from the vault.
    pub fn pay(ctx: Context<Pay>, amount: u64, payment_id: [u8; 32]) -> Result<()> {
        instructions::pay::handle_pay(ctx, amount, payment_id)
    }
}
