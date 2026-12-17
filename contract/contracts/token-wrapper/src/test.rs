//! Test suite for the token-wrapper contract (issue #370).
//!
//! Covers approve / allowance / transfer_from including expiry, the
//! decimal-aware normalised variants across 6, 7 and 18 decimals, and
//! negative tests for unauthorized or over-limit spenders.

extern crate std;

use super::*;
use soroban_sdk::{
    contract, contractimpl, symbol_short,
    testutils::{Address as _, Ledger},
    token::{StellarAssetClient, TokenClient},
    Address, Env,
};

/// Minimal SEP-41 subset with configurable decimals, so the normalised
/// variants can be exercised against tokens that are not 7-decimal SACs.
#[contract]
pub struct MockToken;

#[contractimpl]
impl MockToken {
    pub fn __constructor(env: Env, decimals: u32) {
        env.storage().instance().set(&symbol_short!("dec"), &decimals);
    }
    pub fn decimals(env: Env) -> u32 {
        env.storage().instance().get(&symbol_short!("dec")).unwrap()
    }
    pub fn mint(env: Env, to: Address, amount: i128) {
        let bal = Self::balance(env.clone(), to.clone());
        env.storage().persistent().set(&to, &(bal + amount));
    }
    pub fn balance(env: Env, id: Address) -> i128 {
        env.storage().persistent().get(&id).unwrap_or(0)
    }
    pub fn transfer(env: Env, from: Address, to: Address, amount: i128) {
        from.require_auth();
        let from_bal = Self::balance(env.clone(), from.clone());
        assert!(from_bal >= amount, "insufficient balance");
        env.storage().persistent().set(&from, &(from_bal - amount));
        let to_bal = Self::balance(env.clone(), to.clone());
        env.storage().persistent().set(&to, &(to_bal + amount));
    }
}

struct Setup<'a> {
    env: Env,
    wrapper: TokenWrapperClient<'a>,
    token: Address,
    owner: Address,
    spender: Address,
    recipient: Address,
}

fn setup<'a>() -> Setup<'a> {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_sequence_number(100);
    let wrapper_id = env.register(TokenWrapper, ());
    let wrapper = TokenWrapperClient::new(&env, &wrapper_id);
    let issuer = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(issuer);
    let owner = Address::generate(&env);
    StellarAssetClient::new(&env, &sac.address()).mint(&owner, &1_000_000);
    Setup {
        spender: Address::generate(&env),
        recipient: Address::generate(&env),
        token: sac.address(),
        owner,
        wrapper,
        env,
    }
}

fn mock_token(env: &Env, decimals: u32, holder: &Address, amount: i128) -> Address {
    let id = env.register(MockToken, (decimals,));
    MockTokenClient::new(env, &id).mint(holder, &amount);
    id
}

// ── approve / allowance ──────────────────────────────────────────────────────

#[test]
fn approve_sets_allowance() {
    let s = setup();
    s.wrapper.approve(&s.owner, &s.spender, &s.token, &500, &200, &None);
    assert_eq!(
        s.wrapper.allowance(&s.owner, &s.spender, &s.token),
        Allowance { amount: 500, expiry_ledger: 200 }
    );
}

#[test]
fn unset_allowance_is_zero() {
    let s = setup();
    assert_eq!(
        s.wrapper.allowance(&s.owner, &s.spender, &s.token),
        Allowance { amount: 0, expiry_ledger: 0 }
    );
}

#[test]
fn approve_overwrites_rather_than_adds() {
    let s = setup();
    s.wrapper.approve(&s.owner, &s.spender, &s.token, &500, &200, &None);
    s.wrapper.approve(&s.owner, &s.spender, &s.token, &100, &300, &None);
    assert_eq!(
        s.wrapper.allowance(&s.owner, &s.spender, &s.token),
        Allowance { amount: 100, expiry_ledger: 300 }
    );
}

#[test]
fn approve_rejects_negative_amount() {
    let s = setup();
    assert_eq!(
        s.wrapper.try_approve(&s.owner, &s.spender, &s.token, &-1, &200, &None),
        Err(Ok(WrapperError::InvalidAmount))
    );
}

#[test]
fn approve_rejects_past_or_current_expiry() {
    let s = setup();
    assert_eq!(
        s.wrapper.try_approve(&s.owner, &s.spender, &s.token, &1, &100, &None),
        Err(Ok(WrapperError::InvalidExpiry))
    );
    assert_eq!(
        s.wrapper.try_approve(&s.owner, &s.spender, &s.token, &1, &50, &None),
        Err(Ok(WrapperError::InvalidExpiry))
    );
}

#[test]
fn approve_checks_decimals_hint() {
    let s = setup();
    // SACs use 7 decimals.
    s.wrapper.approve(&s.owner, &s.spender, &s.token, &1, &200, &Some(7));
    assert_eq!(
        s.wrapper.try_approve(&s.owner, &s.spender, &s.token, &1, &200, &Some(6)),
        Err(Ok(WrapperError::DecimalsMismatch))
    );
}

#[test]
#[should_panic]
fn approve_requires_owner_auth() {
    let env = Env::default();
    let wrapper = TokenWrapperClient::new(&env, &env.register(TokenWrapper, ()));
    let owner = Address::generate(&env);
    let spender = Address::generate(&env);
    let token = Address::generate(&env);
    // No mock_all_auths: owner did not sign.
    wrapper.approve(&owner, &spender, &token, &1, &10, &None);
}

#[test]
fn allowance_is_scoped_per_token() {
    let s = setup();
    let other = mock_token(&s.env, 7, &s.owner, 1_000);
    s.wrapper.approve(&s.owner, &s.spender, &s.token, &500, &200, &None);
    assert_eq!(
        s.wrapper.try_transfer_from(&s.spender, &other, &s.owner, &s.recipient, &1, &None),
        Err(Ok(WrapperError::InsufficientAllowance))
    );
}

// ── transfer_from ────────────────────────────────────────────────────────────

#[test]
fn transfer_from_moves_funds_and_decrements_allowance() {
    let s = setup();
    s.wrapper.approve(&s.owner, &s.spender, &s.token, &500, &200, &None);
    s.wrapper.transfer_from(&s.spender, &s.token, &s.owner, &s.recipient, &200, &None);
    let token = TokenClient::new(&s.env, &s.token);
    assert_eq!(token.balance(&s.recipient), 200);
    assert_eq!(token.balance(&s.owner), 1_000_000 - 200);
    assert_eq!(s.wrapper.allowance(&s.owner, &s.spender, &s.token).amount, 300);
}

#[test]
fn transfer_from_full_allowance_then_fails() {
    let s = setup();
    s.wrapper.approve(&s.owner, &s.spender, &s.token, &100, &200, &None);
    s.wrapper.transfer_from(&s.spender, &s.token, &s.owner, &s.recipient, &100, &None);
    assert_eq!(
        s.wrapper.try_transfer_from(&s.spender, &s.token, &s.owner, &s.recipient, &1, &None),
        Err(Ok(WrapperError::InsufficientAllowance))
    );
}

#[test]
fn spending_above_allowance_fails() {
    let s = setup();
    s.wrapper.approve(&s.owner, &s.spender, &s.token, &100, &200, &None);
    assert_eq!(
        s.wrapper.try_transfer_from(&s.spender, &s.token, &s.owner, &s.recipient, &101, &None),
        Err(Ok(WrapperError::InsufficientAllowance))
    );
    // Nothing moved, allowance intact.
    assert_eq!(TokenClient::new(&s.env, &s.token).balance(&s.recipient), 0);
    assert_eq!(s.wrapper.allowance(&s.owner, &s.spender, &s.token).amount, 100);
}

#[test]
fn expired_allowance_fails() {
    let s = setup();
    s.wrapper.approve(&s.owner, &s.spender, &s.token, &100, &200, &None);
    s.env.ledger().set_sequence_number(201);
    assert_eq!(
        s.wrapper.try_transfer_from(&s.spender, &s.token, &s.owner, &s.recipient, &1, &None),
        Err(Ok(WrapperError::AllowanceExpired))
    );
}

#[test]
fn allowance_usable_on_expiry_ledger() {
    let s = setup();
    s.wrapper.approve(&s.owner, &s.spender, &s.token, &100, &200, &None);
    s.env.ledger().set_sequence_number(200);
    s.wrapper.transfer_from(&s.spender, &s.token, &s.owner, &s.recipient, &10, &None);
    assert_eq!(s.wrapper.allowance(&s.owner, &s.spender, &s.token).amount, 90);
}

#[test]
fn unauthorized_spender_without_allowance_fails() {
    let s = setup();
    let attacker = Address::generate(&s.env);
    s.wrapper.approve(&s.owner, &s.spender, &s.token, &100, &200, &None);
    assert_eq!(
        s.wrapper.try_transfer_from(&attacker, &s.token, &s.owner, &attacker, &1, &None),
        Err(Ok(WrapperError::InsufficientAllowance))
    );
}

#[test]
#[should_panic]
fn transfer_from_requires_spender_auth() {
    let env = Env::default();
    let wrapper = TokenWrapperClient::new(&env, &env.register(TokenWrapper, ()));
    let spender = Address::generate(&env);
    let token = Address::generate(&env);
    let from = Address::generate(&env);
    let to = Address::generate(&env);
    wrapper.transfer_from(&spender, &token, &from, &to, &1, &None);
}

#[test]
fn transfer_from_rejects_non_positive_amount() {
    let s = setup();
    s.wrapper.approve(&s.owner, &s.spender, &s.token, &100, &200, &None);
    assert_eq!(
        s.wrapper.try_transfer_from(&s.spender, &s.token, &s.owner, &s.recipient, &0, &None),
        Err(Ok(WrapperError::InvalidAmount))
    );
    assert_eq!(
        s.wrapper.try_transfer_from(&s.spender, &s.token, &s.owner, &s.recipient, &-5, &None),
        Err(Ok(WrapperError::InvalidAmount))
    );
}

#[test]
fn transfer_from_checks_decimals_hint() {
    let s = setup();
    s.wrapper.approve(&s.owner, &s.spender, &s.token, &100, &200, &None);
    assert_eq!(
        s.wrapper.try_transfer_from(&s.spender, &s.token, &s.owner, &s.recipient, &1, &Some(18)),
        Err(Ok(WrapperError::DecimalsMismatch))
    );
}

// ── normalised variants ──────────────────────────────────────────────────────

#[test]
fn approve_normalised_scales_by_token_decimals() {
    let s = setup();
    for (decimals, expected) in [(6u32, 5_000_000i128), (7, 50_000_000), (18, 5_000_000_000_000_000_000)] {
        let t = mock_token(&s.env, decimals, &s.owner, 0);
        s.wrapper.approve_normalised(&s.owner, &s.spender, &t, &5, &200);
        assert_eq!(s.wrapper.allowance(&s.owner, &s.spender, &t).amount, expected);
    }
}

#[test]
fn transfer_from_normalised_moves_whole_tokens() {
    let s = setup();
    let t = mock_token(&s.env, 6, &s.owner, 10_000_000);
    s.wrapper.approve_normalised(&s.owner, &s.spender, &t, &5, &200);
    s.wrapper.transfer_from_normalised(&s.spender, &t, &s.owner, &s.recipient, &2);
    let mt = MockTokenClient::new(&s.env, &t);
    assert_eq!(mt.balance(&s.recipient), 2_000_000);
    assert_eq!(s.wrapper.allowance(&s.owner, &s.spender, &t).amount, 3_000_000);
    assert_eq!(
        s.wrapper.try_transfer_from_normalised(&s.spender, &t, &s.owner, &s.recipient, &4),
        Err(Ok(WrapperError::InsufficientAllowance))
    );
}

#[test]
fn transfer_from_normalised_expired_fails() {
    let s = setup();
    let t = mock_token(&s.env, 18, &s.owner, 10i128.pow(19));
    s.wrapper.approve_normalised(&s.owner, &s.spender, &t, &5, &150);
    s.env.ledger().set_sequence_number(151);
    assert_eq!(
        s.wrapper.try_transfer_from_normalised(&s.spender, &t, &s.owner, &s.recipient, &1),
        Err(Ok(WrapperError::AllowanceExpired))
    );
}

#[test]
fn normalised_rejects_unsupported_decimals_and_overflow() {
    let s = setup();
    let wide = mock_token(&s.env, 19, &s.owner, 0);
    assert_eq!(
        s.wrapper.try_approve_normalised(&s.owner, &s.spender, &wide, &1, &200),
        Err(Ok(WrapperError::UnsupportedDecimals))
    );
    let t18 = mock_token(&s.env, 18, &s.owner, 0);
    assert_eq!(
        s.wrapper.try_approve_normalised(&s.owner, &s.spender, &t18, &i128::MAX, &200),
        Err(Ok(WrapperError::InvalidAmount))
    );
    assert_eq!(
        s.wrapper.try_approve_normalised(&s.owner, &s.spender, &t18, &-1, &200),
        Err(Ok(WrapperError::InvalidAmount))
    );
}

#[test]
fn normalised_unauthorized_spender_fails() {
    let s = setup();
    let t = mock_token(&s.env, 7, &s.owner, 100_000_000);
    let attacker = Address::generate(&s.env);
    s.wrapper.approve_normalised(&s.owner, &s.spender, &t, &5, &200);
    assert_eq!(
        s.wrapper.try_transfer_from_normalised(&attacker, &t, &s.owner, &attacker, &1),
        Err(Ok(WrapperError::InsufficientAllowance))
    );
}

// ── TTL keeper ───────────────────────────────────────────────────────────────

#[test]
fn extend_allowance_ttl_returns_remaining_ledgers() {
    let s = setup();
    assert_eq!(s.wrapper.extend_allowance_ttl(&s.owner, &s.spender, &s.token), 0);
    s.wrapper.approve(&s.owner, &s.spender, &s.token, &100, &250, &None);
    assert_eq!(s.wrapper.extend_allowance_ttl(&s.owner, &s.spender, &s.token), 150);
    s.env.ledger().set_sequence_number(300);
    assert_eq!(s.wrapper.extend_allowance_ttl(&s.owner, &s.spender, &s.token), 0);
}
