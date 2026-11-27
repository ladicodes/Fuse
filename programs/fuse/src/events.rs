use anchor_lang::prelude::*;

#[event]
pub struct VaultCreated {
    pub vault: Pubkey,
    pub owner: Pubkey,
    pub vault_id: u64,
    pub mint: Pubkey,
    pub token_account: Pubkey,
}

#[event]
pub struct Deposited {
    pub vault: Pubkey,
    pub depositor: Pubkey,
    pub amount: u64,
}

#[event]
pub struct Withdrawn {
    pub vault: Pubkey,
    pub destination: Pubkey,
    pub amount: u64,
}

#[event]
pub struct AgentDelegated {
    pub vault: Pubkey,
    pub policy: Pubkey,
    pub agent: Pubkey,
}

#[event]
pub struct PolicyUpdated {
    pub vault: Pubkey,
    pub policy: Pubkey,
    pub policy_version: u32,
}

#[event]
pub struct VaultStatusChanged {
    pub vault: Pubkey,
    pub paused: bool,
}

#[event]
pub struct AgentStatusChanged {
    pub vault: Pubkey,
    pub policy: Pubkey,
    pub agent: Pubkey,
    /// 0 = active, 1 = paused, 2 = revoked
    pub status: u8,
}

#[event]
pub struct PaymentExecuted {
    pub vault: Pubkey,
    pub policy: Pubkey,
    pub agent: Pubkey,
    pub receipt: Pubkey,
    pub payment_id: [u8; 32],
    pub amount: u64,
    pub recipient_token_account: Pubkey,
    pub recipient_authority: Pubkey,
    pub spent_in_day: u64,
    pub lifetime_spent: u64,
}
