use anchor_lang::prelude::*;

/// PDA seed for `Vault`: ["vault", owner, vault_id (u64 little-endian)].
#[constant]
pub const VAULT_SEED: &[u8] = b"vault";

/// PDA seed for the vault's SPL token account: ["vault_token", vault].
#[constant]
pub const VAULT_TOKEN_SEED: &[u8] = b"vault_token";

/// PDA seed for `AgentPolicy`: ["policy", vault, agent_signer].
#[constant]
pub const POLICY_SEED: &[u8] = b"policy";

/// PDA seed for `PaymentReceipt`: ["receipt", vault, payment_id (32 bytes)].
#[constant]
pub const RECEIPT_SEED: &[u8] = b"receipt";

/// Layout version written into every account. Instructions reject other versions.
#[constant]
pub const ACCOUNT_VERSION: u8 = 1;

/// Maximum number of recipient authorities in a policy allowlist (bounded account size).
pub const MAX_ALLOWLIST: usize = 10;

/// `MAX_ALLOWLIST` exported to the IDL (IDL constants cannot be `usize`).
#[constant]
pub const MAX_ALLOWLIST_ENTRIES: u8 = MAX_ALLOWLIST as u8;

/// Length of a fixed UTC day in seconds. Spending windows are calendar days in UTC
/// (`floor(unix_timestamp / 86_400)`), NOT rolling 24-hour windows.
#[constant]
pub const SECONDS_PER_DAY: i64 = 86_400;

/// Operation bit: SPL Token (classic) transfer from the vault. The only operation supported.
#[constant]
pub const OPERATION_SPL_TRANSFER: u8 = 0b0000_0001;

/// Every operation bit this program version implements.
pub const SUPPORTED_OPERATIONS: u8 = OPERATION_SPL_TRANSFER;
