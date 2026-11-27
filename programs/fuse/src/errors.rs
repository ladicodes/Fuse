use anchor_lang::prelude::*;

/// Stable program errors. Anchor assigns codes from 6000 in declaration order, so the order of
/// variants is part of the public contract: NEVER reorder, insert or remove variants; only append.
/// (Mirrored in docs/PROTOCOL.md and in the client error map.)
#[error_code]
pub enum FuseError {
    #[msg("Account layout version is not supported by this program")]
    UnsupportedAccountVersion, // 6000
    #[msg("Signer is not the vault owner")]
    NotVaultOwner, // 6001
    #[msg("Vault is paused")]
    VaultPaused, // 6002
    #[msg("Vault is not paused")]
    VaultNotPaused, // 6003
    #[msg("Agent authorization is paused")]
    AgentPaused, // 6004
    #[msg("Agent authorization is not paused")]
    AgentNotPaused, // 6005
    #[msg("Agent authorization has been revoked (terminal)")]
    AgentRevoked, // 6006
    #[msg("Agent authorization is not yet valid")]
    AuthorizationNotYetValid, // 6007
    #[msg("Agent authorization has expired")]
    AuthorizationExpired, // 6008
    #[msg("Payment amount must be greater than zero")]
    ZeroAmount, // 6009
    #[msg("Payment exceeds the per-payment limit")]
    ExceedsPerPaymentLimit, // 6010
    #[msg("Payment exceeds the remaining daily allowance")]
    ExceedsDailyLimit, // 6011
    #[msg("Payment exceeds the remaining lifetime allowance")]
    ExceedsLifetimeLimit, // 6012
    #[msg("Recipient is not on the policy allowlist")]
    RecipientNotAllowed, // 6013
    #[msg("Recipient token account is not acceptable")]
    InvalidRecipientAccount, // 6014
    #[msg("Vault balance is insufficient")]
    InsufficientVaultBalance, // 6015
    #[msg("Token mint does not match the vault mint")]
    MintMismatch, // 6016
    #[msg("Arithmetic overflow")]
    ArithmeticOverflow, // 6017
    #[msg("Policy limits are invalid")]
    InvalidPolicyLimits, // 6018
    #[msg("Authorization validity window is invalid")]
    InvalidValidityWindow, // 6019
    #[msg("Allowlist exceeds the maximum length")]
    AllowlistTooLong, // 6020
    #[msg("Allowlist contains a duplicate entry")]
    AllowlistDuplicate, // 6021
    #[msg("Allowlist contains an invalid entry")]
    InvalidAllowlistEntry, // 6022
    #[msg("Recipient mode and allowlist are inconsistent")]
    InvalidRecipientMode, // 6023
    #[msg("Agent signer is not acceptable (owner, vault or default key)")]
    InvalidAgent, // 6024
    #[msg("Operation is not supported by this policy or program")]
    UnsupportedOperation, // 6025
    #[msg("Payment id must not be all zeros")]
    InvalidPaymentId, // 6026
    #[msg("A payment with this id has already been processed for this vault")]
    PaymentAlreadyProcessed, // 6027
    #[msg("Policy does not belong to this vault")]
    PolicyVaultMismatch, // 6028
    #[msg("Policy does not belong to this agent")]
    PolicyAgentMismatch, // 6029
    #[msg("Vault token account is not the vault's token account")]
    InvalidVaultTokenAccount, // 6030
    #[msg("Source token account is not acceptable")]
    InvalidSourceAccount, // 6031
    #[msg("Policy version overflow")]
    PolicyVersionOverflow, // 6032
    #[msg("Vault is already paused")]
    VaultAlreadyPaused, // 6033
    #[msg("Agent authorization is already paused")]
    AgentAlreadyPaused, // 6034
}
