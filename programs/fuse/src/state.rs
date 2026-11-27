use anchor_lang::prelude::*;

use crate::constants::MAX_ALLOWLIST;

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq, InitSpace)]
pub enum VaultStatus {
    Active,
    Paused,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq, InitSpace)]
pub enum AgentStatus {
    Active,
    Paused,
    /// Terminal. A revoked (vault, agent signer) pair can never be authorized again: the policy
    /// PDA is never closed, so `delegate_agent` (which uses `init`) cannot recreate it.
    Revoked,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq, InitSpace)]
pub enum RecipientMode {
    /// Recipient token account's authority (owner) must be in `allowlist`.
    Allowlist,
    /// Any recipient authority (except vault-controlled accounts). Owner-controlled opt-in.
    Unrestricted,
}

/// A program-controlled vault holding exactly one SPL Token (classic) mint.
/// PDA: ["vault", owner, vault_id.to_le_bytes()].
#[account]
#[derive(InitSpace, Debug)]
pub struct Vault {
    pub version: u8,
    pub bump: u8,
    pub token_bump: u8,
    /// Human-controlled authority: the only key that can withdraw or administer policies.
    pub owner: Pubkey,
    /// Owner-chosen identifier, unique per owner.
    pub vault_id: u64,
    pub mint: Pubkey,
    /// PDA ["vault_token", vault] whose SPL authority is this vault PDA.
    pub token_account: Pubkey,
    pub status: VaultStatus,
    /// Number of delegations ever created (monotonic; informational).
    pub delegation_count: u32,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Delegated spending authority of one agent signer over one vault.
/// PDA: ["policy", vault, agent_signer]. Never closed (D-014).
#[account]
#[derive(InitSpace, Debug)]
pub struct AgentPolicy {
    pub version: u8,
    pub bump: u8,
    pub vault: Pubkey,
    /// The delegated Ed25519 signer. Binding is enforced by the PDA seeds and `has_one`.
    pub agent: Pubkey,
    /// Allowed mint (always equal to the vault mint; checked on every payment).
    pub mint: Pubkey,
    pub status: AgentStatus,
    /// Bitmask of permitted operations (OPERATION_* constants).
    pub operations: u8,
    /// Incremented on every owner policy update (starts at 1).
    pub policy_version: u32,
    pub max_per_payment: u64,
    pub daily_limit: u64,
    pub lifetime_limit: u64,
    /// Authorization is valid for `valid_from <= now < valid_until` (Clock sysvar, seconds).
    pub valid_from: i64,
    pub valid_until: i64,
    pub recipient_mode: RecipientMode,
    #[max_len(MAX_ALLOWLIST)]
    pub allowlist: Vec<Pubkey>,
    // ---- spending counters: only `pay` writes these; no instruction can reset them ----
    /// UTC day index (unix_timestamp / 86_400) that `spent_in_day` refers to.
    pub day_index: i64,
    pub spent_in_day: u64,
    /// Total ever paid under this delegation. Never decreases.
    pub lifetime_spent: u64,
    pub payment_count: u64,
    pub last_payment_at: i64,
    pub created_at: i64,
    pub updated_at: i64,
    pub revoked_at: i64,
}

/// Durable record of one settled logical payment. Its existence is the replay guard.
/// PDA: ["receipt", vault, payment_id]. Created only by a successful `pay`; never closed.
#[account]
#[derive(InitSpace, Debug)]
pub struct PaymentReceipt {
    pub version: u8,
    pub bump: u8,
    pub vault: Pubkey,
    pub policy: Pubkey,
    pub agent: Pubkey,
    pub payment_id: [u8; 32],
    pub mint: Pubkey,
    pub amount: u64,
    pub recipient_token_account: Pubkey,
    pub recipient_authority: Pubkey,
    pub policy_version: u32,
    pub day_index: i64,
    pub slot: u64,
    pub unix_timestamp: i64,
}
