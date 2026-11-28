use anchor_lang::prelude::*;
use anchor_lang::system_program::{self, Allocate, Assign, CreateAccount, Transfer};
use anchor_spl::token::{transfer_checked, Mint, Token, TokenAccount, TransferChecked};

use crate::constants::*;
use crate::errors::FuseError;
use crate::events::PaymentExecuted;
use crate::policy::{evaluate_payment, PolicyView};
use crate::state::*;

/// Agent payment. Account relationships are enforced declaratively:
///
/// - `vault`:   PDA of its own (owner, vault_id), owned by this program (Account<Vault>).
/// - `policy`:  PDA ["policy", vault, agent] -> binds the policy to THIS vault and THIS signer;
///              `has_one` double-checks the stored fields.
/// - `vault_token_account`: PDA ["vault_token", vault] and equal to `vault.token_account`.
/// - `mint`:    equal to `vault.mint` (and `policy.mint`).
/// - `recipient_token_account`: a classic SPL token account of the vault mint, not the vault's
///              own token account and not owned by the vault PDA (no self-transfers that would
///              consume allowance without moving funds out).
/// - `receipt`: PDA ["receipt", vault, payment_id]; must not exist yet.
/// - `token_program`: must be spl_token (Program<Token>); the CPI is hardcoded to spl_token.
#[derive(Accounts)]
#[instruction(amount: u64, payment_id: [u8; 32])]
pub struct Pay<'info> {
    /// The delegated agent signer.
    pub agent: Signer<'info>,
    /// Pays the receipt rent and (usually) the transaction fee. May be the agent itself or a
    /// relayer; it gains no authority.
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(
        seeds = [VAULT_SEED, vault.owner.as_ref(), &vault.vault_id.to_le_bytes()],
        bump = vault.bump,
        constraint = vault.version == ACCOUNT_VERSION @ FuseError::UnsupportedAccountVersion,
    )]
    pub vault: Account<'info, Vault>,
    #[account(
        mut,
        seeds = [POLICY_SEED, vault.key().as_ref(), agent.key().as_ref()],
        bump = policy.bump,
        has_one = vault @ FuseError::PolicyVaultMismatch,
        has_one = agent @ FuseError::PolicyAgentMismatch,
        has_one = mint @ FuseError::MintMismatch,
        constraint = policy.version == ACCOUNT_VERSION @ FuseError::UnsupportedAccountVersion,
    )]
    pub policy: Account<'info, AgentPolicy>,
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
        constraint = recipient_token_account.mint == vault.mint @ FuseError::MintMismatch,
        constraint = recipient_token_account.key() != vault_token_account.key() @ FuseError::InvalidRecipientAccount,
        constraint = recipient_token_account.owner != vault.key() @ FuseError::InvalidRecipientAccount,
    )]
    pub recipient_token_account: Account<'info, TokenAccount>,
    /// CHECK: address verified by `seeds`; emptiness and ownership verified in the handler,
    /// which creates it. Existing receipts make the payment fail (replay protection).
    #[account(mut, seeds = [RECEIPT_SEED, vault.key().as_ref(), &payment_id], bump)]
    pub receipt: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

pub fn handle_pay(ctx: Context<Pay>, amount: u64, payment_id: [u8; 32]) -> Result<()> {
    require!(payment_id != [0u8; 32], FuseError::InvalidPaymentId);
    let clock = Clock::get()?;
    let now = clock.unix_timestamp;
    let recipient_authority = ctx.accounts.recipient_token_account.owner;

    // Checks 3–11: status, validity, recipient allowlist, per-payment/daily/lifetime limits.
    let update = {
        let policy = &ctx.accounts.policy;
        evaluate_payment(
            ctx.accounts.vault.status,
            &PolicyView {
                status: policy.status,
                operations: policy.operations,
                max_per_payment: policy.max_per_payment,
                daily_limit: policy.daily_limit,
                lifetime_limit: policy.lifetime_limit,
                valid_from: policy.valid_from,
                valid_until: policy.valid_until,
                recipient_mode: policy.recipient_mode,
                allowlist: &policy.allowlist,
                day_index: policy.day_index,
                spent_in_day: policy.spent_in_day,
                lifetime_spent: policy.lifetime_spent,
            },
            now,
            amount,
            &recipient_authority,
        )?
    };

    // Check 12: logical payment uniqueness (receipt must not exist).
    let receipt_info = ctx.accounts.receipt.to_account_info();
    require!(
        receipt_info.data_is_empty() && receipt_info.owner == &system_program::ID,
        FuseError::PaymentAlreadyProcessed
    );

    // Check 13: available balance (explicit, so the failure is a stable Fuse error).
    require!(amount <= ctx.accounts.vault_token_account.amount, FuseError::InsufficientVaultBalance);

    // Effects: receipt + counters + transfer, all in this instruction (atomic).
    create_receipt(&ctx, &payment_id)?;
    let vault = &ctx.accounts.vault;
    let receipt = PaymentReceipt {
        version: ACCOUNT_VERSION,
        bump: ctx.bumps.receipt,
        vault: vault.key(),
        policy: ctx.accounts.policy.key(),
        agent: ctx.accounts.agent.key(),
        payment_id,
        mint: vault.mint,
        amount,
        recipient_token_account: ctx.accounts.recipient_token_account.key(),
        recipient_authority,
        policy_version: ctx.accounts.policy.policy_version,
        day_index: update.day_index,
        slot: clock.slot,
        unix_timestamp: now,
    };
    {
        let mut data = receipt_info.try_borrow_mut_data()?;
        let mut cursor: &mut [u8] = &mut data;
        receipt.try_serialize(&mut cursor)?;
    }

    let policy = &mut ctx.accounts.policy;
    policy.day_index = update.day_index;
    policy.spent_in_day = update.spent_in_day;
    policy.lifetime_spent = update.lifetime_spent;
    policy.payment_count = policy.payment_count.checked_add(1).ok_or(error!(FuseError::ArithmeticOverflow))?;
    policy.last_payment_at = now;

    let vault_id = vault.vault_id.to_le_bytes();
    let signer_seeds: &[&[&[u8]]] = &[&[VAULT_SEED, vault.owner.as_ref(), &vault_id, &[vault.bump]]];
    transfer_checked(
        CpiContext::new_with_signer(
            ctx.accounts.token_program.key(),
            TransferChecked {
                from: ctx.accounts.vault_token_account.to_account_info(),
                mint: ctx.accounts.mint.to_account_info(),
                to: ctx.accounts.recipient_token_account.to_account_info(),
                authority: ctx.accounts.vault.to_account_info(),
            },
            signer_seeds,
        ),
        amount,
        ctx.accounts.mint.decimals,
    )?;

    emit!(PaymentExecuted {
        vault: vault.key(),
        policy: policy.key(),
        agent: policy.agent,
        receipt: receipt_info.key(),
        payment_id,
        amount,
        recipient_token_account: ctx.accounts.recipient_token_account.key(),
        recipient_authority,
        spent_in_day: policy.spent_in_day,
        lifetime_spent: policy.lifetime_spent,
    });
    Ok(())
}

/// Creates the receipt PDA owned by this program. Handles a pre-funded address (anyone can send
/// lamports to a PDA address in advance) by topping up, allocating and assigning instead of
/// `create_account`, which would fail on a non-zero balance.
fn create_receipt(ctx: &Context<Pay>, payment_id: &[u8; 32]) -> Result<()> {
    let space = 8 + PaymentReceipt::INIT_SPACE;
    let required = Rent::get()?.minimum_balance(space);
    let receipt = ctx.accounts.receipt.to_account_info();
    let payer = ctx.accounts.payer.to_account_info();
    let vault_key = ctx.accounts.vault.key();
    let bump = [ctx.bumps.receipt];
    let seeds: &[&[u8]] = &[RECEIPT_SEED, vault_key.as_ref(), payment_id, &bump];
    let signer: &[&[&[u8]]] = &[seeds];
    let current = receipt.lamports();
    if current == 0 {
        system_program::create_account(
            CpiContext::new_with_signer(
                system_program::ID,
                CreateAccount { from: payer, to: receipt },
                signer,
            ),
            required,
            space as u64,
            &crate::ID,
        )?;
    } else {
        let top_up = required.saturating_sub(current);
        if top_up > 0 {
            system_program::transfer(
                CpiContext::new(system_program::ID, Transfer { from: payer, to: receipt.clone() }),
                top_up,
            )?;
        }
        system_program::allocate(
            CpiContext::new_with_signer(system_program::ID, Allocate { account_to_allocate: receipt.clone() }, signer),
            space as u64,
        )?;
        system_program::assign(
            CpiContext::new_with_signer(system_program::ID, Assign { account_to_assign: receipt }, signer),
            &crate::ID,
        )?;
    }
    Ok(())
}
