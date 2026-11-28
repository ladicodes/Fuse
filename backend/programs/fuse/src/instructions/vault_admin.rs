use anchor_lang::prelude::*;
use anchor_spl::token::{transfer_checked, Mint, Token, TokenAccount, TransferChecked};

use crate::constants::*;
use crate::errors::FuseError;
use crate::events::*;
use crate::state::*;

// ------------------------------------------------------------------ create_vault

#[derive(Accounts)]
#[instruction(vault_id: u64)]
pub struct CreateVault<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(
        init,
        payer = owner,
        space = 8 + Vault::INIT_SPACE,
        seeds = [VAULT_SEED, owner.key().as_ref(), &vault_id.to_le_bytes()],
        bump
    )]
    pub vault: Account<'info, Vault>,
    /// Must be a classic SPL Token mint: `Account<Mint>` verifies owner == spl_token::ID.
    pub mint: Account<'info, Mint>,
    #[account(
        init,
        payer = owner,
        seeds = [VAULT_TOKEN_SEED, vault.key().as_ref()],
        bump,
        token::mint = mint,
        token::authority = vault,
    )]
    pub vault_token_account: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

pub fn handle_create_vault(ctx: Context<CreateVault>, vault_id: u64) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let vault = &mut ctx.accounts.vault;
    vault.version = ACCOUNT_VERSION;
    vault.bump = ctx.bumps.vault;
    vault.token_bump = ctx.bumps.vault_token_account;
    vault.owner = ctx.accounts.owner.key();
    vault.vault_id = vault_id;
    vault.mint = ctx.accounts.mint.key();
    vault.token_account = ctx.accounts.vault_token_account.key();
    vault.status = VaultStatus::Active;
    vault.delegation_count = 0;
    vault.created_at = now;
    vault.updated_at = now;
    emit!(VaultCreated {
        vault: vault.key(),
        owner: vault.owner,
        vault_id,
        mint: vault.mint,
        token_account: vault.token_account,
    });
    Ok(())
}

// ------------------------------------------------------------------ deposit

#[derive(Accounts)]
pub struct Deposit<'info> {
    pub depositor: Signer<'info>,
    #[account(
        seeds = [VAULT_SEED, vault.owner.as_ref(), &vault.vault_id.to_le_bytes()],
        bump = vault.bump,
        constraint = vault.version == ACCOUNT_VERSION @ FuseError::UnsupportedAccountVersion,
    )]
    pub vault: Account<'info, Vault>,
    #[account(address = vault.mint @ FuseError::MintMismatch)]
    pub mint: Account<'info, Mint>,
    #[account(
        mut,
        seeds = [VAULT_TOKEN_SEED, vault.key().as_ref()],
        bump = vault.token_bump,
        constraint = vault_token_account.key() == vault.token_account @ FuseError::InvalidVaultTokenAccount,
    )]
    pub vault_token_account: Account<'info, TokenAccount>,
    #[account(
        mut,
        constraint = source.mint == vault.mint @ FuseError::MintMismatch,
        constraint = source.owner == depositor.key() @ FuseError::InvalidSourceAccount,
        constraint = source.key() != vault_token_account.key() @ FuseError::InvalidSourceAccount,
    )]
    pub source: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

/// Anyone may add funds (adding funds cannot harm the owner); allowed while paused.
pub fn handle_deposit(ctx: Context<Deposit>, amount: u64) -> Result<()> {
    require!(amount > 0, FuseError::ZeroAmount);
    transfer_checked(
        CpiContext::new(
            ctx.accounts.token_program.key(),
            TransferChecked {
                from: ctx.accounts.source.to_account_info(),
                mint: ctx.accounts.mint.to_account_info(),
                to: ctx.accounts.vault_token_account.to_account_info(),
                authority: ctx.accounts.depositor.to_account_info(),
            },
        ),
        amount,
        ctx.accounts.mint.decimals,
    )?;
    emit!(Deposited { vault: ctx.accounts.vault.key(), depositor: ctx.accounts.depositor.key(), amount });
    Ok(())
}

// ------------------------------------------------------------------ withdraw

#[derive(Accounts)]
pub struct Withdraw<'info> {
    pub owner: Signer<'info>,
    #[account(
        seeds = [VAULT_SEED, vault.owner.as_ref(), &vault.vault_id.to_le_bytes()],
        bump = vault.bump,
        has_one = owner @ FuseError::NotVaultOwner,
        constraint = vault.version == ACCOUNT_VERSION @ FuseError::UnsupportedAccountVersion,
    )]
    pub vault: Account<'info, Vault>,
    #[account(address = vault.mint @ FuseError::MintMismatch)]
    pub mint: Account<'info, Mint>,
    #[account(
        mut,
        seeds = [VAULT_TOKEN_SEED, vault.key().as_ref()],
        bump = vault.token_bump,
        constraint = vault_token_account.key() == vault.token_account @ FuseError::InvalidVaultTokenAccount,
    )]
    pub vault_token_account: Account<'info, TokenAccount>,
    #[account(
        mut,
        constraint = destination.mint == vault.mint @ FuseError::MintMismatch,
        constraint = destination.key() != vault_token_account.key() @ FuseError::InvalidRecipientAccount,
    )]
    pub destination: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

/// Owner-only. Works while the vault is paused (the owner can always recover funds).
pub fn handle_withdraw(ctx: Context<Withdraw>, amount: u64) -> Result<()> {
    require!(amount > 0, FuseError::ZeroAmount);
    require!(amount <= ctx.accounts.vault_token_account.amount, FuseError::InsufficientVaultBalance);
    let vault = &ctx.accounts.vault;
    let vault_id = vault.vault_id.to_le_bytes();
    let signer_seeds: &[&[&[u8]]] = &[&[VAULT_SEED, vault.owner.as_ref(), &vault_id, &[vault.bump]]];
    transfer_checked(
        CpiContext::new_with_signer(
            ctx.accounts.token_program.key(),
            TransferChecked {
                from: ctx.accounts.vault_token_account.to_account_info(),
                mint: ctx.accounts.mint.to_account_info(),
                to: ctx.accounts.destination.to_account_info(),
                authority: ctx.accounts.vault.to_account_info(),
            },
            signer_seeds,
        ),
        amount,
        ctx.accounts.mint.decimals,
    )?;
    emit!(Withdrawn { vault: vault.key(), destination: ctx.accounts.destination.key(), amount });
    Ok(())
}

// ------------------------------------------------------------------ pause / resume vault

#[derive(Accounts)]
pub struct OwnerVaultAdmin<'info> {
    pub owner: Signer<'info>,
    #[account(
        mut,
        seeds = [VAULT_SEED, vault.owner.as_ref(), &vault.vault_id.to_le_bytes()],
        bump = vault.bump,
        has_one = owner @ FuseError::NotVaultOwner,
        constraint = vault.version == ACCOUNT_VERSION @ FuseError::UnsupportedAccountVersion,
    )]
    pub vault: Account<'info, Vault>,
}

pub fn handle_pause_vault(ctx: Context<OwnerVaultAdmin>) -> Result<()> {
    let vault = &mut ctx.accounts.vault;
    require!(vault.status == VaultStatus::Active, FuseError::VaultAlreadyPaused);
    vault.status = VaultStatus::Paused;
    vault.updated_at = Clock::get()?.unix_timestamp;
    emit!(VaultStatusChanged { vault: vault.key(), paused: true });
    Ok(())
}

pub fn handle_resume_vault(ctx: Context<OwnerVaultAdmin>) -> Result<()> {
    let vault = &mut ctx.accounts.vault;
    require!(vault.status == VaultStatus::Paused, FuseError::VaultNotPaused);
    vault.status = VaultStatus::Active;
    vault.updated_at = Clock::get()?.unix_timestamp;
    emit!(VaultStatusChanged { vault: vault.key(), paused: false });
    Ok(())
}
