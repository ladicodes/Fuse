//! Pure policy logic: parameter validation and spend evaluation.
//!
//! Kept free of account plumbing so every rule is unit-testable on the host (`cargo test`).
//! The `pay` instruction calls `evaluate_payment` and only writes the returned counters after
//! every check has passed; a failed check returns an error, which aborts the whole transaction,
//! so rejected payments can never change counters or balances.

use anchor_lang::prelude::*;

use crate::constants::{MAX_ALLOWLIST, OPERATION_SPL_TRANSFER, SECONDS_PER_DAY, SUPPORTED_OPERATIONS};
use crate::errors::FuseError;
use crate::state::{AgentStatus, RecipientMode, VaultStatus};

/// Owner-supplied policy configuration (used by `delegate_agent` and `update_policy`).
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug, PartialEq, Eq)]
pub struct PolicyParams {
    pub max_per_payment: u64,
    pub daily_limit: u64,
    pub lifetime_limit: u64,
    pub valid_from: i64,
    /// Exclusive. Use `i64::MAX` for "no expiry".
    pub valid_until: i64,
    pub recipient_mode: RecipientMode,
    pub allowlist: Vec<Pubkey>,
    pub operations: u8,
}

/// Validates owner-supplied policy parameters.
///
/// Rules: all limits > 0 and ordered `max_per_payment <= daily_limit <= lifetime_limit`;
/// `valid_from < valid_until`; only supported operations, and at least one; allowlist bounded,
/// duplicate-free, without the default key or the vault itself; `Allowlist` mode needs >= 1
/// entry and `Unrestricted` mode must have none (no ambiguous configurations).
pub fn validate_policy_params(params: &PolicyParams, vault: &Pubkey) -> Result<()> {
    require!(
        params.max_per_payment > 0
            && params.daily_limit > 0
            && params.lifetime_limit > 0
            && params.max_per_payment <= params.daily_limit
            && params.daily_limit <= params.lifetime_limit,
        FuseError::InvalidPolicyLimits
    );
    require!(params.valid_from < params.valid_until, FuseError::InvalidValidityWindow);
    require!(
        params.operations != 0 && params.operations & !SUPPORTED_OPERATIONS == 0,
        FuseError::UnsupportedOperation
    );
    require!(params.allowlist.len() <= MAX_ALLOWLIST, FuseError::AllowlistTooLong);
    for (index, entry) in params.allowlist.iter().enumerate() {
        require!(
            *entry != Pubkey::default() && entry != vault,
            FuseError::InvalidAllowlistEntry
        );
        require!(
            !params.allowlist[..index].contains(entry),
            FuseError::AllowlistDuplicate
        );
    }
    match params.recipient_mode {
        RecipientMode::Allowlist => require!(!params.allowlist.is_empty(), FuseError::InvalidRecipientMode),
        RecipientMode::Unrestricted => require!(params.allowlist.is_empty(), FuseError::InvalidRecipientMode),
    }
    Ok(())
}

/// The agent signer must not be the vault owner (an agent must never hold owner authority),
/// the vault PDA itself, or the default key.
pub fn validate_agent(agent: &Pubkey, owner: &Pubkey, vault: &Pubkey) -> Result<()> {
    require!(
        agent != owner && agent != vault && *agent != Pubkey::default(),
        FuseError::InvalidAgent
    );
    Ok(())
}

/// Fixed UTC calendar day index. `div_euclid` keeps pre-1970 timestamps well-defined.
pub fn day_index(unix_timestamp: i64) -> i64 {
    unix_timestamp.div_euclid(SECONDS_PER_DAY)
}

/// Snapshot of the policy fields the payment rules depend on.
#[derive(Clone, Debug)]
pub struct PolicyView<'a> {
    pub status: AgentStatus,
    pub operations: u8,
    pub max_per_payment: u64,
    pub daily_limit: u64,
    pub lifetime_limit: u64,
    pub valid_from: i64,
    pub valid_until: i64,
    pub recipient_mode: RecipientMode,
    pub allowlist: &'a [Pubkey],
    pub day_index: i64,
    pub spent_in_day: u64,
    pub lifetime_spent: u64,
}

/// Counters to persist if (and only if) the payment proceeds.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SpendUpdate {
    pub day_index: i64,
    pub spent_in_day: u64,
    pub lifetime_spent: u64,
}

/// Evaluates an agent payment against vault state, policy and time, in the order required by
/// the specification (§2.4). Balance is checked by the caller against the live token account.
///
/// Daily window: if the current UTC day is LATER than the stored day, the daily counter starts
/// from zero; if the clock reports an EARLIER day (clock skew), the stored day keeps applying,
/// so a backwards clock can never reopen an allowance.
pub fn evaluate_payment(
    vault_status: VaultStatus,
    policy: &PolicyView<'_>,
    now: i64,
    amount: u64,
    recipient_authority: &Pubkey,
) -> Result<SpendUpdate> {
    require!(vault_status == VaultStatus::Active, FuseError::VaultPaused);
    match policy.status {
        AgentStatus::Active => {}
        AgentStatus::Paused => return err!(FuseError::AgentPaused),
        AgentStatus::Revoked => return err!(FuseError::AgentRevoked),
    }
    require!(policy.operations & OPERATION_SPL_TRANSFER != 0, FuseError::UnsupportedOperation);
    require!(now >= policy.valid_from, FuseError::AuthorizationNotYetValid);
    require!(now < policy.valid_until, FuseError::AuthorizationExpired);
    if policy.recipient_mode == RecipientMode::Allowlist {
        require!(policy.allowlist.contains(recipient_authority), FuseError::RecipientNotAllowed);
    }
    require!(amount > 0, FuseError::ZeroAmount);
    require!(amount <= policy.max_per_payment, FuseError::ExceedsPerPaymentLimit);

    let today = day_index(now);
    let (window_day, already_spent_today) = if today > policy.day_index {
        (today, 0u64)
    } else {
        (policy.day_index, policy.spent_in_day)
    };
    let spent_in_day = already_spent_today
        .checked_add(amount)
        .ok_or(error!(FuseError::ArithmeticOverflow))?;
    require!(spent_in_day <= policy.daily_limit, FuseError::ExceedsDailyLimit);

    let lifetime_spent = policy
        .lifetime_spent
        .checked_add(amount)
        .ok_or(error!(FuseError::ArithmeticOverflow))?;
    require!(lifetime_spent <= policy.lifetime_limit, FuseError::ExceedsLifetimeLimit);

    Ok(SpendUpdate { day_index: window_day, spent_in_day, lifetime_spent })
}

/// Remaining allowance (saturating): limits may be lowered below consumed amounts.
pub fn remaining(limit: u64, used: u64) -> u64 {
    limit.saturating_sub(used)
}

#[cfg(test)]
mod tests {
    use super::*;

    const DAY: i64 = SECONDS_PER_DAY;
    const T0: i64 = 1_800_000_000; // 2027-01-15T08:00:00Z

    fn key(n: u8) -> Pubkey {
        Pubkey::new_from_array([n; 32])
    }

    fn params() -> PolicyParams {
        PolicyParams {
            max_per_payment: 10,
            daily_limit: 25,
            lifetime_limit: 100,
            valid_from: T0 - DAY,
            valid_until: T0 + 30 * DAY,
            recipient_mode: RecipientMode::Allowlist,
            allowlist: vec![key(7)],
            operations: OPERATION_SPL_TRANSFER,
        }
    }

    fn view(allowlist: &[Pubkey]) -> PolicyView<'_> {
        let p = params();
        PolicyView {
            status: AgentStatus::Active,
            operations: p.operations,
            max_per_payment: p.max_per_payment,
            daily_limit: p.daily_limit,
            lifetime_limit: p.lifetime_limit,
            valid_from: p.valid_from,
            valid_until: p.valid_until,
            recipient_mode: p.recipient_mode,
            allowlist,
            day_index: day_index(T0),
            spent_in_day: 0,
            lifetime_spent: 0,
        }
    }

    /// Name of the Anchor error returned (stable identifier used for assertions).
    fn code<T: std::fmt::Debug>(result: Result<T>) -> String {
        match result.unwrap_err() {
            Error::AnchorError(e) => e.error_name,
            other => panic!("unexpected non-anchor error {other:?}"),
        }
    }

    #[test]
    fn error_codes_are_stable() {
        // Codes are part of the public contract (clients map them). Appending is the only change allowed.
        assert_eq!(FuseError::UnsupportedAccountVersion as u32, 0);
        assert_eq!(FuseError::VaultPaused as u32, 2);
        assert_eq!(FuseError::AgentRevoked as u32, 6);
        assert_eq!(FuseError::ExceedsPerPaymentLimit as u32, 10);
        assert_eq!(FuseError::ExceedsDailyLimit as u32, 11);
        assert_eq!(FuseError::ExceedsLifetimeLimit as u32, 12);
        assert_eq!(FuseError::RecipientNotAllowed as u32, 13);
        assert_eq!(FuseError::PaymentAlreadyProcessed as u32, 27);
        assert_eq!(FuseError::AgentAlreadyPaused as u32, 34);
    }

    #[test]
    fn accepts_valid_params_and_rejects_invalid_limits() {
        let vault = key(1);
        assert!(validate_policy_params(&params(), &vault).is_ok());
        for (max, daily, life) in [(0, 25, 100), (10, 0, 100), (10, 25, 0), (26, 25, 100), (10, 101, 100)] {
            let p = PolicyParams { max_per_payment: max, daily_limit: daily, lifetime_limit: life, ..params() };
            assert_eq!(code(validate_policy_params(&p, &vault)), "InvalidPolicyLimits");
        }
        // Equal limits are allowed (boundary).
        let p = PolicyParams { max_per_payment: 25, daily_limit: 25, lifetime_limit: 25, ..params() };
        assert!(validate_policy_params(&p, &vault).is_ok());
    }

    #[test]
    fn rejects_bad_windows_operations_and_allowlists() {
        let vault = key(1);
        let p = PolicyParams { valid_from: T0, valid_until: T0, ..params() };
        assert_eq!(code(validate_policy_params(&p, &vault)), "InvalidValidityWindow");
        for ops in [0u8, 0b10, 0b11, 0xFF] {
            let p = PolicyParams { operations: ops, ..params() };
            assert_eq!(code(validate_policy_params(&p, &vault)), "UnsupportedOperation");
        }
        let p = PolicyParams { allowlist: (0..11).map(|n| key(n + 10)).collect(), ..params() };
        assert_eq!(code(validate_policy_params(&p, &vault)), "AllowlistTooLong");
        let p = PolicyParams { allowlist: (0..10).map(|n| key(n + 10)).collect(), ..params() };
        assert!(validate_policy_params(&p, &vault).is_ok(), "exactly MAX_ALLOWLIST is allowed");
        let p = PolicyParams { allowlist: vec![key(7), key(8), key(7)], ..params() };
        assert_eq!(code(validate_policy_params(&p, &vault)), "AllowlistDuplicate");
        let p = PolicyParams { allowlist: vec![Pubkey::default()], ..params() };
        assert_eq!(code(validate_policy_params(&p, &vault)), "InvalidAllowlistEntry");
        let p = PolicyParams { allowlist: vec![vault], ..params() };
        assert_eq!(code(validate_policy_params(&p, &vault)), "InvalidAllowlistEntry");
        let p = PolicyParams { allowlist: vec![], ..params() };
        assert_eq!(code(validate_policy_params(&p, &vault)), "InvalidRecipientMode");
        let p = PolicyParams { recipient_mode: RecipientMode::Unrestricted, ..params() };
        assert_eq!(code(validate_policy_params(&p, &vault)), "InvalidRecipientMode");
        let p = PolicyParams { recipient_mode: RecipientMode::Unrestricted, allowlist: vec![], ..params() };
        assert!(validate_policy_params(&p, &vault).is_ok());
    }

    #[test]
    fn rejects_owner_vault_and_default_as_agent() {
        let (owner, vault, agent) = (key(1), key(2), key(3));
        assert!(validate_agent(&agent, &owner, &vault).is_ok());
        assert_eq!(code(validate_agent(&owner, &owner, &vault)), "InvalidAgent");
        assert_eq!(code(validate_agent(&vault, &owner, &vault)), "InvalidAgent");
        assert_eq!(code(validate_agent(&Pubkey::default(), &owner, &vault)), "InvalidAgent");
    }

    #[test]
    fn enforces_status_validity_and_recipient() {
        let list = [key(7)];
        let ok = view(&list);
        assert!(evaluate_payment(VaultStatus::Active, &ok, T0, 5, &key(7)).is_ok());
        assert_eq!(code(evaluate_payment(VaultStatus::Paused, &ok, T0, 5, &key(7))), "VaultPaused");
        let paused = PolicyView { status: AgentStatus::Paused, ..ok.clone() };
        assert_eq!(code(evaluate_payment(VaultStatus::Active, &paused, T0, 5, &key(7))), "AgentPaused");
        let revoked = PolicyView { status: AgentStatus::Revoked, ..ok.clone() };
        assert_eq!(code(evaluate_payment(VaultStatus::Active, &revoked, T0, 5, &key(7))), "AgentRevoked");
        // Validity: inclusive start, exclusive end.
        assert!(evaluate_payment(VaultStatus::Active, &ok, ok.valid_from, 5, &key(7)).is_ok());
        assert_eq!(code(evaluate_payment(VaultStatus::Active, &ok, ok.valid_from - 1, 5, &key(7))), "AuthorizationNotYetValid");
        assert!(evaluate_payment(VaultStatus::Active, &ok, ok.valid_until - 1, 5, &key(7)).is_ok());
        assert_eq!(code(evaluate_payment(VaultStatus::Active, &ok, ok.valid_until, 5, &key(7))), "AuthorizationExpired");
        assert_eq!(code(evaluate_payment(VaultStatus::Active, &ok, T0, 5, &key(8))), "RecipientNotAllowed");
        let open = PolicyView { recipient_mode: RecipientMode::Unrestricted, allowlist: &[], ..ok.clone() };
        assert!(evaluate_payment(VaultStatus::Active, &open, T0, 5, &key(8)).is_ok());
        let no_ops = PolicyView { operations: 0, ..ok.clone() };
        assert_eq!(code(evaluate_payment(VaultStatus::Active, &no_ops, T0, 5, &key(7))), "UnsupportedOperation");
    }

    #[test]
    fn enforces_amount_limits_at_exact_boundaries() {
        let list = [key(7)];
        let ok = view(&list);
        assert_eq!(code(evaluate_payment(VaultStatus::Active, &ok, T0, 0, &key(7))), "ZeroAmount");
        assert!(evaluate_payment(VaultStatus::Active, &ok, T0, 10, &key(7)).is_ok());
        assert_eq!(code(evaluate_payment(VaultStatus::Active, &ok, T0, 11, &key(7))), "ExceedsPerPaymentLimit");
        // Daily: 20 spent today, 5 more reaches exactly 25; 6 more is one unit over.
        let spent = PolicyView { spent_in_day: 20, lifetime_spent: 20, ..ok.clone() };
        assert_eq!(
            evaluate_payment(VaultStatus::Active, &spent, T0, 5, &key(7)).unwrap(),
            SpendUpdate { day_index: day_index(T0), spent_in_day: 25, lifetime_spent: 25 }
        );
        assert_eq!(code(evaluate_payment(VaultStatus::Active, &spent, T0, 6, &key(7))), "ExceedsDailyLimit");
        // Lifetime: 95 spent overall (different day), 5 reaches exactly 100; 6 is over.
        let lifetime = PolicyView { day_index: day_index(T0) - 1, spent_in_day: 25, lifetime_spent: 95, ..ok.clone() };
        assert_eq!(evaluate_payment(VaultStatus::Active, &lifetime, T0, 5, &key(7)).unwrap().lifetime_spent, 100);
        assert_eq!(code(evaluate_payment(VaultStatus::Active, &lifetime, T0, 6, &key(7))), "ExceedsLifetimeLimit");
    }

    #[test]
    fn resets_daily_window_only_on_a_later_utc_day() {
        let list = [key(7)];
        let full = PolicyView { spent_in_day: 25, lifetime_spent: 25, ..view(&list) };
        let midnight = (day_index(T0) + 1) * DAY; // next UTC midnight
        assert_eq!(code(evaluate_payment(VaultStatus::Active, &full, midnight - 1, 1, &key(7))), "ExceedsDailyLimit");
        let next = evaluate_payment(VaultStatus::Active, &full, midnight, 10, &key(7)).unwrap();
        assert_eq!(next, SpendUpdate { day_index: day_index(T0) + 1, spent_in_day: 10, lifetime_spent: 35 });
        // A clock that moves backwards to an earlier day must not reopen the allowance.
        let earlier = T0 - DAY;
        assert_eq!(code(evaluate_payment(VaultStatus::Active, &full, earlier, 1, &key(7))), "ExceedsDailyLimit");
        // Fixed UTC day, not rolling: spending at 23:59:59 and 00:00:00 are different windows.
        assert_eq!(day_index(midnight - 1) + 1, day_index(midnight));
        assert_eq!(day_index(-1), -1);
    }

    #[test]
    fn uses_checked_arithmetic_on_counters() {
        let list = [key(7)];
        let huge = PolicyView {
            max_per_payment: u64::MAX,
            daily_limit: u64::MAX,
            lifetime_limit: u64::MAX,
            spent_in_day: u64::MAX - 1,
            lifetime_spent: 1,
            ..view(&list)
        };
        assert_eq!(code(evaluate_payment(VaultStatus::Active, &huge, T0, 2, &key(7))), "ArithmeticOverflow");
        let huge_life = PolicyView { spent_in_day: 0, lifetime_spent: u64::MAX, ..huge.clone() };
        assert_eq!(code(evaluate_payment(VaultStatus::Active, &huge_life, T0, 1, &key(7))), "ArithmeticOverflow");
    }

    #[test]
    fn limits_lowered_below_consumption_leave_zero_allowance() {
        let list = [key(7)];
        let lowered = PolicyView { daily_limit: 10, lifetime_limit: 20, spent_in_day: 15, lifetime_spent: 30, ..view(&list) };
        assert_eq!(code(evaluate_payment(VaultStatus::Active, &lowered, T0, 1, &key(7))), "ExceedsDailyLimit");
        assert_eq!(remaining(10, 15), 0);
        assert_eq!(remaining(20, 30), 0);
        assert_eq!(remaining(25, 20), 5);
    }
}
