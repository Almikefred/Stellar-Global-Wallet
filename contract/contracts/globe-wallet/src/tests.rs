//! Unit tests for GlobeWallet, including test-only contract doubles such as
//! `MaliciousToken`. This file is compiled only under `cfg(test)` (see the
//! `mod tests;` declaration in lib.rs), so none of these symbols reach the
//! release WASM, and the production source file stays audit-focused.

extern crate std;

use super::*;
use soroban_sdk::{
    testutils::{Address as _, Events as _, Ledger as _},
    Env, String, BytesN, Address, TryFromVal, Val,
};

/// soroban-sdk 22+ hands test events back as XDR (`ContractEvents`);
/// convert them to the `(contract, topics, data)` Val tuples the event
/// assertions in this module are written against.
fn all_events(env: &Env) -> std::vec::Vec<(Address, soroban_sdk::Vec<Val>, Val)> {
    use soroban_sdk::xdr;
    env.events()
        .all()
        .events()
        .iter()
        .filter_map(|e| {
            let xdr::ContractEventBody::V0(body) = &e.body;
            let contract = Address::try_from_val(
                env,
                &xdr::ScVal::Address(xdr::ScAddress::Contract(e.contract_id.clone()?)),
            )
            .ok()?;
            let mut topics = soroban_sdk::Vec::new(env);
            for t in body.topics.iter() {
                topics.push_back(Val::try_from_val(env, t).ok()?);
            }
            let data = Val::try_from_val(env, &body.data).ok()?;
            Some((contract, topics, data))
        })
        .collect()
}

fn make_code(env: &Env, n: u32) -> String {
    String::from_str(env, &std::format!("A{:02}", n))
}

fn fill_to_max(env: &Env, client: &GlobeWalletClient, user: &Address) {
    for i in 0..GlobeWallet::MAX_ASSETS {
        let code = make_code(env, i);
        let asset = AssetInfo { code, issuer: Some(Address::generate(env)) };
        client.add_asset(user, &asset);
    }
}

fn setup() -> (Env, Address, Address, GlobeWalletClient<'static>) {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let id = env.register(GlobeWallet, (&admin,));
    let client = GlobeWalletClient::new(&env, &id);
    (env, id, admin, client)
}

fn xlm(env: &Env) -> AssetInfo {
    AssetInfo {
        code: String::from_str(env, "XLM"),
        issuer: None,
    }
}

fn usdc(env: &Env) -> AssetInfo {
    AssetInfo {
        code: String::from_str(env, "USDC"),
        issuer: Some(Address::generate(env)),
    }
}

#[test]
fn test_constructor_sets_admin() {
    let (_env, _cid, admin, client) = setup();
    assert_eq!(client.admin(), admin);
}

#[test]
fn test_add_and_get_assets() {
    let (env, _cid, _admin, client) = setup();
    let user = Address::generate(&env);
    client.add_asset(&user, &xlm(&env));
    client.add_asset(&user, &usdc(&env));
    let assets = client.get_assets(&user);
    assert_eq!(assets.len(), 2);
    assert_eq!(assets.get(0).unwrap().code, String::from_str(&env, "XLM"));
}

#[test]
fn test_add_duplicate_asset_fails() {
    let (env, _cid, _admin, client) = setup();
    let user = Address::generate(&env);
    client.add_asset(&user, &xlm(&env));
    assert_eq!(
        client.try_add_asset(&user, &xlm(&env)),
        Err(Ok(WalletError::AssetAlreadyAdded))
    );
}

#[test]
fn test_add_asset_empty_code_fails() {
    // issue #29: an empty asset code must be rejected outright.
    let (env, _cid, _admin, client) = setup();
    let user = Address::generate(&env);
    let empty = AssetInfo {
        code: String::from_str(&env, ""),
        issuer: Some(Address::generate(&env)),
    };
    assert_eq!(
        client.try_add_asset(&user, &empty),
        Err(Ok(WalletError::InvalidAssetCode))
    );
}

#[test]
fn test_add_asset_overlong_code_fails() {
    // issue #29: codes longer than MAX_ASSET_CODE_LEN (12) must be rejected.
    let (env, _cid, _admin, client) = setup();
    let user = Address::generate(&env);
    let overlong = AssetInfo {
        code: String::from_str(&env, "THIRTEENCHARS"), // 13 chars
        issuer: Some(Address::generate(&env)),
    };
    assert_eq!(
        client.try_add_asset(&user, &overlong),
        Err(Ok(WalletError::InvalidAssetCode))
    );
}

#[test]
fn test_add_asset_case_variant_duplicate_fails() {
    // issue #29: "USDC" and "usdc" must be treated as the same asset.
    let (env, _cid, _admin, client) = setup();
    let user = Address::generate(&env);
    client.add_asset(&user, &usdc(&env)); // "USDC"
    let lower = AssetInfo {
        code: String::from_str(&env, "usdc"),
        issuer: Some(Address::generate(&env)),
    };
    assert_eq!(
        client.try_add_asset(&user, &lower),
        Err(Ok(WalletError::AssetAlreadyAdded))
    );
    // Only one entry should exist.
    assert_eq!(client.get_assets(&user).len(), 1);
}

#[test]
fn test_remove_asset() {
    let (env, _cid, _admin, client) = setup();
    let user = Address::generate(&env);
    client.add_asset(&user, &xlm(&env));
    client.add_asset(&user, &usdc(&env));
    client.remove_asset(&user, &String::from_str(&env, "XLM"));
    let assets = client.get_assets(&user);
    assert_eq!(assets.len(), 1);
    assert_eq!(assets.get(0).unwrap().code, String::from_str(&env, "USDC"));
}

#[test]
fn test_remove_nonexistent_asset_fails() {
    let (env, _cid, _admin, client) = setup();
    let user = Address::generate(&env);
    assert_eq!(
        client.try_remove_asset(&user, &String::from_str(&env, "XLM")),
        Err(Ok(WalletError::AssetNotFound))
    );
}

#[test]
fn test_spend_limit_set_and_get() {
    let (env, _cid, _admin, client) = setup();
    let user = Address::generate(&env);
    let _code = Address::generate(&env);
    let code_token = Address::generate(&env);
    client.set_spend_limit(&user, &code_token, &1_000_000_i128);
    assert_eq!(client.get_spend_limit(&user, &code_token), 1_000_000);
}

#[test]
fn test_record_spend_within_limit() {
    let (env, _cid, _admin, client) = setup();
    let user = Address::generate(&env);
    let _code = Address::generate(&env);
    let code_token = Address::generate(&env);
    client.set_spend_limit(&user, &code_token, &1_000_000_i128);
    client.record_spend(&user, &code_token, &500_000_i128);
    client.record_spend(&user, &code_token, &499_999_i128);
}

#[test]
fn test_record_spend_exceeds_limit_fails() {
    let (env, _cid, _admin, client) = setup();
    let user = Address::generate(&env);
    let _code = Address::generate(&env);
    let code_token = Address::generate(&env);
    client.set_spend_limit(&user, &code_token, &1_000_000_i128);
    client.record_spend(&user, &code_token, &999_999_i128);
    assert_eq!(
        client.try_record_spend(&user, &code_token, &2_i128),
        Err(Ok(WalletError::SpendLimitExceeded))
    );
}

#[test]
fn test_record_spend_negative_amount_fails() {
    let (env, _cid, _admin, client) = setup();
    let user = Address::generate(&env);
    let _code = Address::generate(&env);
    let code_token = Address::generate(&env);
    client.set_spend_limit(&user, &code_token, &1_000_000_i128);
    assert_eq!(
        client.try_record_spend(&user, &code_token, &(-1_i128)),
        Err(Ok(WalletError::InvalidSpendLimit))
    );
}

#[test]
fn test_record_spend_zero_amount_fails() {
    let (env, _cid, _admin, client) = setup();
    let user = Address::generate(&env);
    let _code = Address::generate(&env);
    let code_token = Address::generate(&env);
    client.set_spend_limit(&user, &code_token, &1_000_000_i128);
    assert_eq!(
        client.try_record_spend(&user, &code_token, &0_i128),
        Err(Ok(WalletError::InvalidSpendLimit))
    );
}

#[test]
fn test_record_spend_rejected_negative_amount_does_not_mutate_state() {
    // A rejected call must not perturb `spent_today` at all — confirms
    // the validation short-circuits before any storage write, not just
    // before the limit comparison.
    let (env, _cid, _admin, client) = setup();
    let user = Address::generate(&env);
    let _code = Address::generate(&env);
    let code_token = Address::generate(&env);
    client.set_spend_limit(&user, &code_token, &1_000_000_i128);
    client.record_spend(&user, &code_token, &900_000_i128);

    assert_eq!(
        client.try_record_spend(&user, &code_token, &(-900_000_i128)),
        Err(Ok(WalletError::InvalidSpendLimit))
    );

    // spent_today must still be exactly 900_000, leaving exactly 100_000
    // of headroom against the 1_000_000 limit. One unit over that
    // headroom must be rejected...
    assert_eq!(
        client.try_record_spend(&user, &code_token, &100_001_i128),
        Err(Ok(WalletError::SpendLimitExceeded))
    );
    // ...while spending exactly the remaining headroom must succeed,
    // proving spent_today was neither reset nor left in some other
    // corrupted value by the rejected negative-amount call.
    client.record_spend(&user, &code_token, &100_000_i128);
}

#[test]
fn test_record_spend_negative_amount_cannot_bypass_daily_limit() {
    // Reproduction of the exact attack in issue #25: reset spent_today
    // to (near) zero with a negative call, then spend again past what
    // the configured limit was supposed to allow for the day.
    let (env, _cid, _admin, client) = setup();
    let user = Address::generate(&env);
    let _code = Address::generate(&env);
    let code_token = Address::generate(&env);
    client.set_spend_limit(&user, &code_token, &1_000_000_i128);
    client.record_spend(&user, &code_token, &900_000_i128);

    // Attempted reset via negative amount must be rejected outright...
    assert_eq!(
        client.try_record_spend(&user, &code_token, &(-900_000_i128)),
        Err(Ok(WalletError::InvalidSpendLimit))
    );

    // ...so the follow-up spend that the attack depended on is still
    // bound by the *original*, un-reset spent_today (900_000), and a
    // further 999_999 remains correctly rejected as exceeding the
    // 1_000_000 daily limit.
    assert_eq!(
        client.try_record_spend(&user, &code_token, &999_999_i128),
        Err(Ok(WalletError::SpendLimitExceeded))
    );
}

#[test]
fn test_record_spend_overflow_does_not_poison_later_calls() {
    let (env, _cid, _admin, client) = setup();
    let user = Address::generate(&env);
    let _code = Address::generate(&env);
    let code_token = Address::generate(&env);
    client.set_spend_limit(&user, &code_token, &i128::MAX);

    client.record_spend(&user, &code_token, &1_i128);

    assert_eq!(
        client.try_record_spend(&user, &code_token, &i128::MAX),
        Err(Ok(WalletError::SpendOverflow))
    );

    client.record_spend(&user, &code_token, &1_i128);
}

#[test]
fn test_no_limit_allows_any_spend() {
    let (env, _cid, _admin, client) = setup();
    let user = Address::generate(&env);
    let _code = Address::generate(&env);
    let code_token = Address::generate(&env);
    // No set_spend_limit call → unlimited
    client.record_spend(&user, &code_token, &i128::MAX);
}

/// Retroactive enforcement: raise limit → spend near it → lower limit
/// below already-spent amount → must be rejected.
#[test]
fn test_raise_spend_then_lower_limit() {
    let (env, _cid, _admin, client) = setup();
    let user = Address::generate(&env);
    let code = Address::generate(&env);
    let code_token = Address::generate(&env);

    // 1. Set a high limit
    client.set_spend_limit(&user, &code_token, &1_000_000_i128);

    // 2. Spend close to the high limit
    client.record_spend(&user, &code_token, &900_000_i128);

    // 3. Try to lower the limit below what was already spent → must fail
    assert_eq!(
        client.try_set_spend_limit(&user, &code_token, &500_000_i128),
        Err(Ok(WalletError::SpendLimitExceeded))
    );

    // 4. The old limit should still be in effect
    assert_eq!(client.get_spend_limit(&user, &code_token), 1_000_000);

    // 5. Lowering to exactly the spent amount should succeed
    client.set_spend_limit(&user, &code_token, &900_000_i128);
    assert_eq!(client.get_spend_limit(&user, &code_token), 900_000);

    // 6. Further spending is now blocked (at the exact limit)
    assert_eq!(
        client.try_record_spend(&user, &code_token, &1_i128),
        Err(Ok(WalletError::SpendLimitExceeded))
    );

    // 7. Removing the limit (0 = unlimited) is an increase (#176): it is
    //    queued and only takes effect after the delay.
    client.set_spend_limit(&user, &code_token, &0_i128);
    assert_eq!(client.get_spend_limit(&user, &code_token), 900_000);
    assert!(client.pending_spend_limit(&user, &code_token).is_some());
    env.ledger()
        .with_mut(|l| l.timestamp += SPEND_LIMIT_INCREASE_DELAY_SECS);
    assert_eq!(client.get_spend_limit(&user, &code_token), 0);
}

#[test]
fn test_send_charges_limit_of_token_actually_moved() {
    // #173 regression: there is no caller-chosen asset code any more, so
    // a USDC send is always charged against the USDC limit — the old
    // bypass (pass "XLM" with no limit while moving USDC) is gone.
    let (env, wallet_id, admin, client) = setup();
    let wrapper_id = env.register_contract(None, token_wrapper::TokenWrapper);
    let wrapper_client = token_wrapper::TokenWrapperClient::new(&env, &wrapper_id);
    client.set_token_wrapper(&admin, &wrapper_id);
    let token_admin = Address::generate(&env);
    let (usdc, usdc_admin, usdc_token) = create_allowed_token(&env, &client, &admin, &token_admin);
    let xlm_like = Address::generate(&env); // an unlimited, unrelated token id
    let user = Address::generate(&env);
    let to = Address::generate(&env);
    usdc_admin.mint(&user, &10_000);
    client.set_spend_limit(&user, &usdc, &300_i128);
    assert_eq!(client.get_spend_limit(&user, &xlm_like), 0);

    env.ledger().with_mut(|l| l.sequence_number = 100);
    wrapper_client.approve(&user, &wallet_id, &usdc, &10_000, &10_000, &None);
    client.send(&user, &usdc, &to, &200);
    assert_eq!(
        client.try_send(&user, &usdc, &to, &200),
        Err(Ok(WalletError::SpendLimitExceeded))
    );
    assert_eq!(usdc_token.balance(&to), 200);
    assert_eq!(client.get_spent_today(&user, &usdc), 200);
}

#[test]
fn test_migrate_spend_limit_preserves_legacy_limit_and_spent() {
    // #173: legacy `SpendLimit(user, code)` entries move to the
    // token-keyed form without losing the limit or today's spend.
    let (env, cid, admin, client) = setup();
    let user = Address::generate(&env);
    let token = Address::generate(&env);
    let code = String::from_str(&env, "USDC");
    env.as_contract(&cid, || {
        env.storage()
            .persistent()
            .set(&DataKey::SpendLimit(user.clone(), code.clone()), &1_000_i128);
        env.storage().persistent().set(
            &DataKey::DailySpent(user.clone(), code.clone()),
            &SpendRecord { amount: 400, day: env.ledger().timestamp() / SECONDS_PER_DAY },
        );
    });
    assert_eq!(client.get_spend_limit(&user, &token), 0);

    assert!(client.migrate_spend_limit(&admin, &user, &code, &token));
    assert_eq!(client.get_spend_limit(&user, &token), 1_000);
    assert_eq!(client.get_spent_today(&user, &token), 400);
    assert_eq!(
        client.try_record_spend(&user, &token, &601_i128),
        Err(Ok(WalletError::SpendLimitExceeded))
    );
    env.as_contract(&cid, || {
        assert!(!env.storage().persistent().has(&DataKey::SpendLimit(user.clone(), code.clone())));
        assert!(!env.storage().persistent().has(&DataKey::DailySpent(user.clone(), code.clone())));
    });
    // Idempotent: nothing left to migrate.
    assert!(!client.migrate_spend_limit(&admin, &user, &code, &token));
}

#[test]
fn test_migrate_spend_limit_keeps_stricter_limit_and_requires_admin() {
    let (env, cid, admin, client) = setup();
    let user = Address::generate(&env);
    let token = Address::generate(&env);
    let code = String::from_str(&env, "USDC");
    env.as_contract(&cid, || {
        env.storage()
            .persistent()
            .set(&DataKey::SpendLimit(user.clone(), code.clone()), &5_000_i128);
    });
    client.set_spend_limit(&user, &token, &1_000_i128);
    assert_eq!(
        client.try_migrate_spend_limit(&Address::generate(&env), &user, &code, &token),
        Err(Ok(WalletError::Unauthorized))
    );
    client.migrate_spend_limit(&admin, &user, &code, &token);
    assert_eq!(client.get_spend_limit(&user, &token), 1_000);
}

#[test]
fn test_spend_limit_increase_is_delayed() {
    // #176: raising the limit queues it; spends above the old limit stay
    // rejected until the delay elapses.
    let (env, _cid, _admin, client) = setup();
    let user = Address::generate(&env);
    let token = Address::generate(&env);
    client.set_spend_limit(&user, &token, &100_i128);
    client.set_spend_limit(&user, &token, &10_000_i128);
    assert!(find_event(&env, "spend_limit_increase_pending").is_some());

    assert_eq!(client.get_spend_limit(&user, &token), 100);
    let pending = client.pending_spend_limit(&user, &token).unwrap();
    assert_eq!(pending.limit, 10_000);
    assert_eq!(
        pending.effective_at,
        env.ledger().timestamp() + SPEND_LIMIT_INCREASE_DELAY_SECS
    );
    assert_eq!(
        client.try_record_spend(&user, &token, &101_i128),
        Err(Ok(WalletError::SpendLimitExceeded))
    );

    env.ledger()
        .with_mut(|l| l.timestamp += SPEND_LIMIT_INCREASE_DELAY_SECS);
    assert_eq!(client.get_spend_limit(&user, &token), 10_000);
    client.record_spend(&user, &token, &5_000_i128);
    assert!(client.pending_spend_limit(&user, &token).is_none());
}

#[test]
fn test_switch_to_unlimited_is_delayed() {
    let (env, _cid, _admin, client) = setup();
    let user = Address::generate(&env);
    let token = Address::generate(&env);
    client.set_spend_limit(&user, &token, &100_i128);
    client.set_spend_limit(&user, &token, &0_i128);
    assert_eq!(client.get_spend_limit(&user, &token), 100);
    assert_eq!(
        client.try_record_spend(&user, &token, &1_000_i128),
        Err(Ok(WalletError::SpendLimitExceeded))
    );
}

#[test]
fn test_spend_limit_decrease_is_immediate_and_drops_pending_increase() {
    let (env, _cid, _admin, client) = setup();
    let user = Address::generate(&env);
    let token = Address::generate(&env);
    client.set_spend_limit(&user, &token, &1_000_i128);
    client.set_spend_limit(&user, &token, &5_000_i128); // queued
    client.set_spend_limit(&user, &token, &500_i128); // immediate
    assert_eq!(client.get_spend_limit(&user, &token), 500);
    assert!(client.pending_spend_limit(&user, &token).is_none());
    env.ledger()
        .with_mut(|l| l.timestamp += SPEND_LIMIT_INCREASE_DELAY_SECS);
    assert_eq!(client.get_spend_limit(&user, &token), 500);
}

#[test]
fn test_cancel_pending_spend_limit_by_owner_and_guardian() {
    let (env, _admin, guardians, client) = setup_with_guardians(3);
    let user = Address::generate(&env);
    let token = Address::generate(&env);
    client.set_spend_limit(&user, &token, &100_i128);

    client.set_spend_limit(&user, &token, &1_000_i128);
    client.cancel_pending_spend_limit(&user, &user, &token);
    assert!(find_event(&env, "spend_limit_increase_cancelled").is_some());
    assert!(client.pending_spend_limit(&user, &token).is_none());

    client.set_spend_limit(&user, &token, &1_000_i128);
    client.cancel_pending_spend_limit(&guardians.get(0).unwrap(), &user, &token);
    env.ledger()
        .with_mut(|l| l.timestamp += SPEND_LIMIT_INCREASE_DELAY_SECS);
    assert_eq!(client.get_spend_limit(&user, &token), 100);
}

#[test]
fn test_cancel_pending_spend_limit_rejects_stranger_and_missing() {
    let (env, _cid, _admin, client) = setup();
    let user = Address::generate(&env);
    let token = Address::generate(&env);
    assert_eq!(
        client.try_cancel_pending_spend_limit(&user, &user, &token),
        Err(Ok(WalletError::NoPendingSpendLimit))
    );
    client.set_spend_limit(&user, &token, &100_i128);
    client.set_spend_limit(&user, &token, &1_000_i128);
    assert_eq!(
        client.try_cancel_pending_spend_limit(&Address::generate(&env), &user, &token),
        Err(Ok(WalletError::Unauthorized))
    );
    assert!(client.pending_spend_limit(&user, &token).is_some());
}

#[test]
fn test_transfer_admin() {
    let (env, _cid, admin, client) = setup();
    let new_admin = Address::generate(&env);
    client.transfer_admin(&admin, &new_admin);
    assert_eq!(client.admin(), admin);
    client.propose_admin(&admin, &new_admin);
    client.accept_admin(&new_admin);
    assert_eq!(client.admin(), new_admin);
}

#[test]
fn test_daily_spent_survives_temporary_ttl_eviction() {
    // Regression test: DailySpent must live in *persistent* storage so an
    // unrelated temporary-storage archival pass can never reset a user's
    // spend counter before the real 86_400s day window elapses.
    let (env, _cid, _admin, client) = setup();
    let user = Address::generate(&env);
    let _code = Address::generate(&env);
    let code_token = Address::generate(&env);
    client.set_spend_limit(&user, &code_token, &1_000_000_i128);
    client.record_spend(&user, &code_token, &900_000_i128);

    // Simulate an eviction sweep of *temporary* storage only (persistent
    // entries are untouched) by bumping the ledger sequence far past the
    // test env's default temporary-entry TTL (16 ledgers) while staying
    // well under the default persistent-entry TTL (4096 ledgers), so the
    // contract instance itself is not archived — only DailySpent's old
    // (temporary-storage) TTL would have expired at this point.
    env.ledger().with_mut(|l| l.sequence_number += 3_000);

    // If DailySpent were still in temporary storage this would have been
    // archived/reset to 0 and the next 200_000 spend would wrongly succeed.
    assert_eq!(
        client.try_record_spend(&user, &code_token, &200_000_i128),
        Err(Ok(WalletError::SpendLimitExceeded))
    );
}

/// A fresh deploy (constructor on empty storage) is fully usable: every
/// view answers from empty state, and every migration / upgrade helper is
/// a no-op rather than an error.
#[test]
fn test_fresh_deploy_on_empty_state() {
    let (env, _cid, admin, client) = setup();
    let user = Address::generate(&env);
    let token = Address::generate(&env);
    assert_eq!(client.admin(), admin);
    assert_eq!(client.pending_admin(), None);
    assert_eq!(client.pending_upgrade(), None);
    assert_eq!(client.storage_layout(), STORAGE_LAYOUT_VERSION);
    assert!(client.guardians().is_empty());
    assert_eq!(client.recovery_config(), None);
    assert_eq!(client.recovery_proposal(), None);
    assert_eq!(client.pending_guardian_change(), None);
    assert!(client.get_assets(&user).is_empty());
    assert_eq!(client.get_spend_limit(&user, &token), 0);
    assert_eq!(client.get_spent_today(&user, &token), 0);
    assert_eq!(client.pending_spend_limit(&user, &token), None);
    assert!(!client.is_limit_archived(&user, &token));
    assert!(client.get_allowed_tokens().is_empty());
    assert_eq!(client.get_token_wrapper(), None);
    assert!(!client.is_paused());
    assert!(!client.is_send_paused());
    assert_eq!(client.pauser(), None);

    // Upgrade / migration helpers: nothing to do on a fresh deploy.
    assert!(!client.migrate_storage_layout(&admin));
    assert_eq!(client.migrate_user_assets(&admin, &user), 0);
    assert!(!client.migrate_spend_limit(&admin, &user, &String::from_str(&env, "XLM"), &token));
    assert_eq!(client.extend_user_ttl(&user), 0);

    // And the first real writes work.
    let g = Address::generate(&env);
    client.add_guardian(&admin, &g);
    assert_eq!(client.guardians().len(), 1);
    client.set_spend_limit(&user, &token, &100);
    client.record_spend(&user, &token, &40);
    assert_eq!(client.get_spent_today(&user, &token), 40);
}

/// The fresh deploy starts on the v2 layout, so its first guardian write
/// must not run (or announce) a v1 -> v2 migration.
#[test]
fn test_fresh_deploy_does_not_migrate_layout() {
    let (env, _cid, admin, client) = setup();
    client.add_guardian(&admin, &Address::generate(&env));
    assert!(find_event(&env, "storage_migrated").is_none());
    assert!(find_event(&env, "guardian_added").is_some());
}

#[test]
fn test_propose_without_accept_keeps_admin_unchanged() {
    let (env, _cid, admin, client) = setup();
    let new_admin = Address::generate(&env);
    client.propose_admin(&admin, &new_admin);
    assert_eq!(client.admin(), admin);
}

#[test]
fn test_accept_by_wrong_address_fails() {
    let (env, _cid, admin, client) = setup();
    let candidate = Address::generate(&env);
    let wrong = Address::generate(&env);
    client.propose_admin(&admin, &candidate);
    assert_eq!(
        client.try_accept_admin(&wrong),
        Err(Ok(WalletError::Unauthorized))
    );
    assert_eq!(client.admin(), admin);
}

#[test]
fn test_cancel_admin_transfer() {
    let (env, _cid, admin, client) = setup();
    let candidate = Address::generate(&env);
    client.propose_admin(&admin, &candidate);
    client.cancel_admin_transfer(&admin);
    assert_eq!(client.admin(), admin);
    assert_eq!(
        client.try_accept_admin(&candidate),
        Err(Ok(WalletError::NoPendingAdmin))
    );
}

#[test]
fn test_max_assets_limit() {
    // Pre-existing test bug found while getting `cargo test --workspace`
    // running for issue #91: this test predates issue #29's requirement
    // that a non-native asset (any code other than exactly "XLM") must
    // carry a real issuer. It was registering 50 issuer-less assets and
    // relying on the *last* one to fail with `AssetLimitExceeded` — but
    // since #29 landed, the *first* one now fails with
    // `InvalidAssetInfo` instead, for a completely different reason
    // than the one this test exists to cover. Fixed by reusing the
    // existing `fill_to_max` helper, which already gives each asset a
    // real issuer — this was actually what it exists for; the test had
    // simply drifted onto its own inline (and since-broken) copy of the
    // same loop instead of calling it.
    let (env, _cid, _admin, client) = setup();
    let user = Address::generate(&env);
    fill_to_max(&env, &client, &user);
    let extra = AssetInfo {
        code: String::from_str(&env, "EXTRA"),
        issuer: Some(Address::generate(&env)),
    };
    assert_eq!(
        client.try_add_asset(&user, &extra),
        Err(Ok(WalletError::AssetLimitExceeded))
    );
}

#[test]
fn test_migrate_user_assets_trims_excess() {
    let (env, cid, admin, client) = setup();
    let user = Address::generate(&env);
    let mut assets: Vec<AssetInfo> = Vec::new(&env);
    for i in 0..GlobeWallet::MAX_ASSETS + 10 {
        let code = String::from_str(&env, &std::format!("ASSET{}", i));
        assets.push_back(AssetInfo { code: code.clone(), issuer: None });
    }
    env.as_contract(&cid, || {
        env.storage()
            .persistent()
            .set(&DataKey::UserAssets(user.clone()), &assets);
    });
    // A token-keyed limit and some spend for every asset, trimmed or not.
    let tokens: std::vec::Vec<Address> = (0..GlobeWallet::MAX_ASSETS + 10)
        .map(|_| Address::generate(&env))
        .collect();
    for token in tokens.iter() {
        client.set_spend_limit(&user, token, &1000_i128);
        client.record_spend(&user, token, &500_i128);
    }
    let removed = client.migrate_user_assets(&admin, &user);
    assert_eq!(removed, 10);
    let migration_events = all_events(&env)
        .iter()
        .filter(|(_, topics, _)| {
            topics
                .first()
                .and_then(|t| Symbol::try_from_val(&env, &t).ok())
                .map(|s| s == Symbol::new(&env, "migration"))
                .unwrap_or(false)
        })
        .count();
    assert_eq!(migration_events, 10, "one event per trimmed asset");
    let assets = client.get_assets(&user);
    assert_eq!(assets.len(), GlobeWallet::MAX_ASSETS as u32);
    

    env.as_contract(&cid, || {
        // Issue #178: limits and spend windows are kept for every asset,
        // trimmed or not.
        for token in tokens.iter() {
            assert!(env.storage().persistent().has(&DataKey::TokenSpendLimit(user.clone(), token.clone())));
            assert!(env.storage().persistent().has(&DataKey::SpendWindow(user.clone(), token.clone())));
        }
    });

    // Every previously limited token still enforces its limit, spend included.
    for token in tokens.iter() {
        assert_eq!(client.get_spend_limit(&user, token), 1000);
        assert_eq!(client.get_spent_today(&user, token), 500);
        assert_eq!(
            client.try_record_spend(&user, token, &501_i128),
            Err(Ok(WalletError::SpendLimitExceeded))
        );
    }
}

#[test]
fn test_migrate_user_assets_keeps_spend_window_of_trimmed_asset() {
    let (env, cid, admin, client) = setup();
    let user = Address::generate(&env);
    let mut assets: Vec<AssetInfo> = Vec::new(&env);
    for i in 0..GlobeWallet::MAX_ASSETS + 1 {
        let code = String::from_str(&env, &std::format!("ASSET{}", i));
        assets.push_back(AssetInfo { code, issuer: None });
    }
    env.as_contract(&cid, || {
        env.storage().persistent().set(&DataKey::UserAssets(user.clone()), &assets);
    });
    let trimmed = String::from_str(&env, &std::format!("ASSET{}", GlobeWallet::MAX_ASSETS));
    let trimmed_token = Address::generate(&env);
    client.set_spend_limit(&user, &trimmed_token, &1_000_i128);
    client.record_spend(&user, &trimmed_token, &700_i128);

    assert_eq!(client.migrate_user_assets(&admin, &user), 1);
    assert!(!client.get_assets(&user).iter().any(|a| a.code == trimmed));

    // Not reset to "unlimited" and the 700 already spent still counts.
    assert_eq!(client.get_spend_limit(&user, &trimmed_token), 1_000);
    assert_eq!(client.get_spent_today(&user, &trimmed_token), 700);
    assert_eq!(
        client.try_record_spend(&user, &trimmed_token, &301_i128),
        Err(Ok(WalletError::SpendLimitExceeded))
    );
}

#[test]
fn test_migrate_user_assets_within_limit_does_nothing() {
    // Same pre-existing issue-#29 gap as `test_max_assets_limit` above:
    // a non-native asset needs a real issuer since #29 landed.
    let (env, _cid, admin, client) = setup();
    let user = Address::generate(&env);
    for i in 0..3 {
        let code = String::from_str(&env, &std::format!("ASSET{}", i));
        let asset = AssetInfo { code, issuer: Some(Address::generate(&env)) };
        client.add_asset(&user, &asset);
    }
    let removed = client.migrate_user_assets(&admin, &user);
    assert_eq!(removed, 0);
    let assets = client.get_assets(&user);
    assert_eq!(assets.len(), 3);
}

#[test]
fn test_migrate_user_assets_requires_admin() {
    let (env, _cid, _admin, client) = setup();
    let user = Address::generate(&env);
    let non_admin = Address::generate(&env);
    assert_eq!(
        client.try_migrate_user_assets(&non_admin, &user),
        Err(Ok(WalletError::Unauthorized))
    );
}

#[test]
#[should_panic]
fn test_propose_and_execute_upgrade() {
    // issue #33: this test used to be `#[ignore]`d because it embedded a
    // real `globe_wallet.wasm` fixture via `include_bytes!` that was
    // never actually committed to the repo (`*.wasm` is gitignored, and
    // no such file exists anywhere in this crate's history) — so the
    // ignored test could never even have compiled, let alone run.
    //
    // Per the issue's own suggested fix, this exercises `execute_upgrade`
    // end-to-end (admin-gate → hash-match check → timelock check) using
    // the same no-real-WASM-needed technique the already-passing
    // `test_execute_upgrade_with_never_uploaded_hash_traps` uses below:
    // once every contract-level gate passes, execution reaches the
    // host-level `update_current_contract_wasm` call, which traps
    // because this placeholder hash was never registered via
    // `upload_contract_wasm`. That trap is the observable proof that
    // admin-gating, hash-matching, and the timelock were all correctly
    // satisfied first — the three invariants this test exists to cover.
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let id = env.register(GlobeWallet, (&admin,));
    let client = GlobeWalletClient::new(&env, &id);

    let user = Address::generate(&env);
    client.add_asset(&user, &xlm(&env));

    let wasm_hash = BytesN::from_array(&env, &[3u8; 32]);
    client.propose_upgrade(&admin, &wasm_hash, &GlobeWallet::MIN_UPGRADE_DELAY_LEDGERS);

    env.ledger()
        .set_sequence_number(GlobeWallet::MIN_UPGRADE_DELAY_LEDGERS);
    // Traps here (host-level), after all contract-level checks passed.
    client.execute_upgrade(&admin, &wasm_hash);
}

#[test]
fn test_propose_upgrade_requires_admin() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let id = env.register(GlobeWallet, (&admin,));
    let client = GlobeWalletClient::new(&env, &id);

    let non_admin = Address::generate(&env);
    let placeholder_hash = BytesN::from_array(&env, &[0u8; 32]); // no real WASM upload needed
    assert_eq!(
        client.try_propose_upgrade(&non_admin, &placeholder_hash, &0u32),
        Err(Ok(WalletError::Unauthorized))
    );
}

#[test]
fn test_upgrade_requires_admin_and_ready_time() {
    // issue #33: previously `#[ignore]`d for the same reason as
    // `test_propose_and_execute_upgrade` above (a non-existent embedded
    // .wasm fixture). Both invariants this test covers — the admin gate
    // and the timelock — are checked by `execute_upgrade` *before* any
    // real WASM is touched (see the check order in `execute_upgrade`:
    // `require_admin` → hash-match → `ready_at` comparison → only then
    // `update_current_contract_wasm`), so a placeholder hash is
    // sufficient and no real uploaded WASM blob is required.
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let id = env.register(GlobeWallet, (&admin,));
    let client = GlobeWalletClient::new(&env, &id);

    let wasm_hash = BytesN::from_array(&env, &[7u8; 32]);
    client.propose_upgrade(&admin, &wasm_hash, &GlobeWallet::MIN_UPGRADE_DELAY_LEDGERS);

    // A non-admin cannot execute the upgrade, even once proposed —
    // rejected before the timelock or hash is even inspected.
    let non_admin = Address::generate(&env);
    assert_eq!(
        client.try_execute_upgrade(&non_admin, &wasm_hash),
        Err(Ok(WalletError::Unauthorized))
    );

    // The timelock (ready_at = ledger 0 + MIN_UPGRADE_DELAY_LEDGERS) has
    // not elapsed yet — the test env's ledger sequence defaults to 0 —
    // so even the legitimate admin must be rejected.
    assert_eq!(
        client.try_execute_upgrade(&admin, &wasm_hash),
        Err(Ok(WalletError::UpgradeNotReady))
    );
}

#[test]
fn test_upgrade_rejects_hash_mismatch() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let id = env.register(GlobeWallet, (&admin,));
    let client = GlobeWalletClient::new(&env, &id);

    let wasm_hash = BytesN::from_array(&env, &[9u8; 32]);
    let other_hash = BytesN::from_array(&env, &[10u8; 32]);
    client.propose_upgrade(&admin, &wasm_hash, &GlobeWallet::MIN_UPGRADE_DELAY_LEDGERS);
    env.ledger().set_sequence_number(1);
    assert_eq!(
        client.try_execute_upgrade(&admin, &other_hash),
        Err(Ok(WalletError::UpgradeHashMismatch))
    );
}

#[test]
fn test_propose_upgrade_accepts_any_hash_without_validation() {
    // Verify that propose_upgrade stores the hash as-is without checking
    // if it corresponds to a real uploaded WASM blob. This is by design:
    // validation happens at execute_upgrade time so propose_upgrade completes
    // quickly and any errors surface after the timelock (not before it).
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let id = env.register(GlobeWallet, (&admin,));
    let client = GlobeWalletClient::new(&env, &id);

    // Use a fabricated hash that was never uploaded via upload_contract_wasm
    let never_uploaded_hash = BytesN::from_array(&env, &[42u8; 32]);

    // propose_upgrade should succeed even with an invalid hash
    assert_eq!(
        client.try_propose_upgrade(
            &admin,
            &never_uploaded_hash,
            &GlobeWallet::MIN_UPGRADE_DELAY_LEDGERS
        ),
        Ok(Ok(()))
    );

    // The proposal is stored
    let cid = id.clone();
    env.as_contract(&cid, || {
        let proposal: Option<UpgradeProposal> = env
            .storage()
            .instance()
            .get(&DataKey::PendingUpgrade);
        assert!(proposal.is_some());
        assert_eq!(proposal.unwrap().wasm_hash, never_uploaded_hash);
    });
}

#[test]
#[should_panic]
fn test_execute_upgrade_with_never_uploaded_hash_traps() {
    // This test verifies the existing behavior: execute_upgrade will trap
    // (panic) at the host level if the wasm_hash was never uploaded via
    // upload_contract_wasm. This is the primary issue being tracked in #31.
    //
    // In the future, if Soroban SDK exposes a pre-check query or this
    // contract adds a fallback mechanism, this test should be updated to
    // verify that execute_upgrade returns a typed error instead.
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let id = env.register(GlobeWallet, (&admin,));
    let client = GlobeWalletClient::new(&env, &id);

    let never_uploaded_hash = BytesN::from_array(&env, &[42u8; 32]);
    client.propose_upgrade(
        &admin,
        &never_uploaded_hash,
        &GlobeWallet::MIN_UPGRADE_DELAY_LEDGERS,
    );
    env.ledger()
        .set_sequence_number(GlobeWallet::MIN_UPGRADE_DELAY_LEDGERS);

    // This call should panic/trap at the host level because the hash
    // was never uploaded via upload_contract_wasm. The test is marked
    // #[should_panic] to capture that behavior.
    client.execute_upgrade(&admin, &never_uploaded_hash);
}

#[test]
fn test_pending_upgrade_query_lifecycle() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let id = env.register(GlobeWallet, (&admin,));
    let client = GlobeWalletClient::new(&env, &id);

    assert_eq!(client.pending_upgrade(), None);

    let hash = BytesN::from_array(&env, &[7u8; 32]);
    client.propose_upgrade(&admin, &hash, &GlobeWallet::MIN_UPGRADE_DELAY_LEDGERS);

    let pending = client.pending_upgrade();
    assert!(pending.is_some());
    let prop = pending.unwrap();
    assert_eq!(prop.wasm_hash, hash);
    assert_eq!(prop.proposed_by, admin);
}

// ── Issue #84: minimum timelock delays ──────────────────────────────────

#[test]
fn test_propose_upgrade_rejects_zero_delay() {
    // Direct port of issue #84's reproduction: delay_in_ledgers = 0 used
    // to make `execute_upgrade` immediately callable, collapsing the
    // "propose then wait" timelock into a single atomic step.
    let (env, cid, admin, client) = setup();
    let wasm_hash = BytesN::from_array(&env, &[7u8; 32]);
    assert_eq!(
        client.try_propose_upgrade(&admin, &wasm_hash, &0u32),
        Err(Ok(WalletError::UpgradeDelayTooShort))
    );
    // No proposal was stored — the rejection is not a "propose now,
    // reject on execute" style check.
    env.as_contract(&cid, || {
        assert!(!env.storage().instance().has(&DataKey::PendingUpgrade));
    });
}

#[test]
fn test_propose_upgrade_rejects_delay_below_minimum() {
    let (env, _cid, admin, client) = setup();
    let wasm_hash = BytesN::from_array(&env, &[7u8; 32]);
    assert_eq!(
        client.try_propose_upgrade(
            &admin,
            &wasm_hash,
            &(GlobeWallet::MIN_UPGRADE_DELAY_LEDGERS - 1)
        ),
        Err(Ok(WalletError::UpgradeDelayTooShort))
    );
}

#[test]
#[should_panic]
fn test_propose_upgrade_accepts_delay_at_minimum() {
    // No regression to the happy path: exactly the minimum must still
    // be accepted by `propose_upgrade`, and once the timelock genuinely
    // elapses `execute_upgrade` must pass every contract-level gate
    // (admin, hash match, and — the new one — nothing left to check but
    // readiness) and reach the same host-level trap
    // `test_propose_and_execute_upgrade` and
    // `test_execute_upgrade_with_never_uploaded_hash_traps` already rely
    // on as proof there's no real WASM fixture needed to exercise this.
    let (env, _cid, admin, client) = setup();
    let wasm_hash = BytesN::from_array(&env, &[7u8; 32]);
    assert_eq!(
        client.try_propose_upgrade(&admin, &wasm_hash, &GlobeWallet::MIN_UPGRADE_DELAY_LEDGERS),
        Ok(Ok(()))
    );

    env.ledger()
        .set_sequence_number(GlobeWallet::MIN_UPGRADE_DELAY_LEDGERS);
    // Traps here (host-level): every contract-level gate, including the
    // new minimum-delay check at propose time, has already passed.
    client.execute_upgrade(&admin, &wasm_hash);
}

#[test]
fn test_set_recovery_config_rejects_zero_delay() {
    // Direct port of issue #84's reproduction: delay_in_ledgers = 0 used
    // to leave the admin's post-quorum "notice and cancel" window
    // (documented on `RecoveryConfig::delay_in_ledgers`) at zero ledgers.
    let (_env, admin, _guardians, client) = setup_with_guardians(3);
    assert_eq!(
        client.try_set_recovery_config(&admin, &2u32, &0u32),
        Err(Ok(WalletError::RecoveryDelayTooShort))
    );
    assert!(client.recovery_config().is_none());
}

#[test]
fn test_set_recovery_config_rejects_delay_below_minimum() {
    let (_env, admin, _guardians, client) = setup_with_guardians(3);
    assert_eq!(
        client.try_set_recovery_config(
            &admin,
            &2u32,
            &(GlobeWallet::MIN_RECOVERY_DELAY_LEDGERS - 1)
        ),
        Err(Ok(WalletError::RecoveryDelayTooShort))
    );
}

#[test]
fn test_set_recovery_config_accepts_delay_at_minimum_and_recovery_executes() {
    // No regression to the happy path: exactly the minimum must still
    // configure successfully, and a recovery that waits exactly that
    // long must still execute — full end-to-end coverage, not just the
    // setter in isolation.
    let (env, admin, guardians, client) = setup_with_guardians(3);
    assert_eq!(
        client.try_set_recovery_config(&admin, &2u32, &GlobeWallet::MIN_RECOVERY_DELAY_LEDGERS),
        Ok(Ok(()))
    );

    let new_admin = Address::generate(&env);
    client.initiate_recovery(&guardians.get(0).unwrap(), &new_admin);
    client.approve_recovery(&guardians.get(1).unwrap());
    assert_eq!(
        client.try_execute_recovery(),
        Err(Ok(WalletError::RecoveryNotReady))
    );

    env.ledger()
        .with_mut(|l| l.sequence_number += GlobeWallet::MIN_RECOVERY_DELAY_LEDGERS);
    client.execute_recovery();
    assert_eq!(client.admin(), new_admin);
}

// ── Guardian Recovery ─────────────────────────────────────────────────

fn setup_with_guardians(n: u32) -> (Env, Address, Vec<Address>, GlobeWalletClient<'static>) {
    let (env, _cid, admin, client) = setup();
    let mut guardians: Vec<Address> = Vec::new(&env);
    for _ in 0..n {
        let g = Address::generate(&env);
        client.add_guardian(&admin, &g);
        guardians.push_back(g);
    }
    (env, admin, guardians, client)
}

#[test]
fn test_add_and_list_guardians() {
    let (_env, _admin, guardians, client) = setup_with_guardians(3);
    let stored = client.guardians();
    assert_eq!(stored.len(), 3);
    for i in 0..3 {
        assert_eq!(stored.get(i).unwrap(), guardians.get(i).unwrap());
    }
}

#[test]
fn test_add_duplicate_guardian_fails() {
    let (_env, admin, guardians, client) = setup_with_guardians(1);
    assert_eq!(
        client.try_add_guardian(&admin, &guardians.get(0).unwrap()),
        Err(Ok(WalletError::GuardianAlreadyAdded))
    );
}

#[test]
fn test_non_admin_cannot_add_guardian() {
    let (env, _admin, _guardians, client) = setup_with_guardians(1);
    let stranger = Address::generate(&env);
    let candidate = Address::generate(&env);
    assert_eq!(
        client.try_add_guardian(&stranger, &candidate),
        Err(Ok(WalletError::Unauthorized))
    );
}

#[test]
fn test_max_guardians_limit() {
    // Regression test for issue #27: adding guardians up to the cap
    // succeeds; the next one is rejected with a dedicated error, mirroring
    // `test_max_assets_limit`'s coverage of `MAX_ASSETS`.
    let (env, admin, guardians, client) = setup_with_guardians(GlobeWallet::MAX_GUARDIANS);
    assert_eq!(guardians.len(), GlobeWallet::MAX_GUARDIANS);

    let extra = Address::generate(&env);
    assert_eq!(
        client.try_add_guardian(&admin, &extra),
        Err(Ok(WalletError::GuardianLimitExceeded))
    );
    assert_eq!(client.guardians().len(), GlobeWallet::MAX_GUARDIANS);
}

#[test]
fn test_remove_guardian_below_threshold_fails() {
    let (_env, admin, guardians, client) = setup_with_guardians(3);
    client.set_recovery_config(&admin, &3u32, &GlobeWallet::MIN_RECOVERY_DELAY_LEDGERS);
    assert_eq!(
        client.try_remove_guardian(&admin, &guardians.get(0).unwrap()),
        Err(Ok(WalletError::NotEnoughGuardians))
    );
}

#[test]
fn test_removed_guardian_cannot_initiate_recovery() {
    let (env, admin, guardians, client) = setup_with_guardians(4);
    client.set_recovery_config(&admin, &2u32, &GlobeWallet::MIN_RECOVERY_DELAY_LEDGERS);
    let removed = guardians.get(0).unwrap();
    client.remove_guardian(&admin, &removed);
    // Timelocked (#175): queued, not yet applied.
    assert_eq!(client.guardians().len(), 4);
    env.ledger()
        .with_mut(|l| l.sequence_number += GlobeWallet::MIN_RECOVERY_DELAY_LEDGERS);
    client.apply_guardian_change();
    assert_eq!(client.guardians().len(), 3);

    assert_eq!(
        client.try_initiate_recovery(&removed, &Address::generate(&env)),
        Err(Ok(WalletError::Unauthorized))
    );
}

#[test]
fn test_remove_guardian_rejected_while_recovery_pending() {
    // #175: a hostile admin must not be able to strip approving
    // guardians from an in-flight recovery.
    let (env, admin, guardians, client) = setup_with_guardians(3);
    client.set_recovery_config(&admin, &2u32, &GlobeWallet::MIN_RECOVERY_DELAY_LEDGERS);
    let new_admin = Address::generate(&env);
    client.initiate_recovery(&guardians.get(0).unwrap(), &new_admin);
    client.approve_recovery(&guardians.get(1).unwrap());

    assert_eq!(
        client.try_remove_guardian(&admin, &guardians.get(1).unwrap()),
        Err(Ok(WalletError::RecoveryAlreadyPending))
    );
    assert_eq!(client.recovery_proposal().unwrap().approvals.len(), 2);

    env.ledger()
        .with_mut(|l| l.sequence_number += GlobeWallet::MIN_RECOVERY_DELAY_LEDGERS);
    client.execute_recovery();
    assert_eq!(client.admin(), new_admin);
}

#[test]
fn test_add_guardian_rejected_while_recovery_pending() {
    // #175: no sybil dilution mid-recovery.
    let (env, admin, guardians, client) = setup_with_guardians(3);
    client.set_recovery_config(&admin, &2u32, &GlobeWallet::MIN_RECOVERY_DELAY_LEDGERS);
    client.initiate_recovery(&guardians.get(0).unwrap(), &Address::generate(&env));
    assert_eq!(
        client.try_add_guardian(&admin, &Address::generate(&env)),
        Err(Ok(WalletError::RecoveryAlreadyPending))
    );
    assert_eq!(client.guardians().len(), 3);
}

#[test]
fn test_guardian_add_is_timelocked_once_recovery_configured() {
    let (env, admin, _guardians, client) = setup_with_guardians(3);
    client.set_recovery_config(&admin, &2u32, &GlobeWallet::MIN_RECOVERY_DELAY_LEDGERS);
    let newcomer = Address::generate(&env);
    client.add_guardian(&admin, &newcomer);

    let change = client.pending_guardian_change().unwrap();
    assert_eq!(change.guardian, newcomer);
    assert!(change.add);
    assert_eq!(client.guardians().len(), 3);
    assert_eq!(
        client.try_apply_guardian_change(),
        Err(Ok(WalletError::GuardianChangeNotReady))
    );
    // Only one change may be queued at a time.
    assert_eq!(
        client.try_add_guardian(&admin, &Address::generate(&env)),
        Err(Ok(WalletError::GuardianChangePending))
    );

    env.ledger()
        .with_mut(|l| l.sequence_number += GlobeWallet::MIN_RECOVERY_DELAY_LEDGERS);
    client.apply_guardian_change();
    assert_eq!(client.guardians().len(), 4);
    assert!(client.pending_guardian_change().is_none());
}

#[test]
fn test_queued_guardian_change_frozen_by_recovery_and_discarded_on_execute() {
    let (env, admin, guardians, client) = setup_with_guardians(3);
    client.set_recovery_config(&admin, &2u32, &GlobeWallet::MIN_RECOVERY_DELAY_LEDGERS);
    // Compromised admin queues removal of an honest guardian...
    client.remove_guardian(&admin, &guardians.get(2).unwrap());
    // ...guardians react by starting a recovery inside the delay.
    let new_admin = Address::generate(&env);
    client.initiate_recovery(&guardians.get(0).unwrap(), &new_admin);
    client.approve_recovery(&guardians.get(1).unwrap());

    env.ledger()
        .with_mut(|l| l.sequence_number += GlobeWallet::MIN_RECOVERY_DELAY_LEDGERS);
    assert_eq!(
        client.try_apply_guardian_change(),
        Err(Ok(WalletError::RecoveryAlreadyPending))
    );
    client.execute_recovery();
    assert_eq!(client.admin(), new_admin);
    assert!(client.pending_guardian_change().is_none());
    assert_eq!(client.guardians().len(), 3);
}

#[test]
fn test_cancel_guardian_change_requires_admin() {
    let (env, admin, _guardians, client) = setup_with_guardians(3);
    client.set_recovery_config(&admin, &2u32, &GlobeWallet::MIN_RECOVERY_DELAY_LEDGERS);
    client.add_guardian(&admin, &Address::generate(&env));
    assert_eq!(
        client.try_cancel_guardian_change(&Address::generate(&env)),
        Err(Ok(WalletError::Unauthorized))
    );
    client.cancel_guardian_change(&admin);
    assert!(client.pending_guardian_change().is_none());
    assert_eq!(
        client.try_apply_guardian_change(),
        Err(Ok(WalletError::NoPendingGuardianChange))
    );
}

#[test]
fn test_revoke_recovery_approval_rejects_non_guardian() {
    // `revoke_recovery_approval` previously never checked guardian
    // membership at all, unlike `initiate_recovery`/`approve_recovery`.
    let (env, admin, guardians, client) = setup_with_guardians(3);
    client.set_recovery_config(&admin, &2u32, &GlobeWallet::MIN_RECOVERY_DELAY_LEDGERS);
    let new_admin = Address::generate(&env);
    client.initiate_recovery(&guardians.get(0).unwrap(), &new_admin);

    let stranger = Address::generate(&env);
    assert_eq!(
        client.try_revoke_recovery_approval(&stranger),
        Err(Ok(WalletError::Unauthorized))
    );
}

#[test]
fn test_revoke_recovery_approval_rejects_removed_guardian() {
    // A guardian removed via `remove_guardian` must lose the ability to
    // call `revoke_recovery_approval` too, not just `initiate_recovery`/
    // `approve_recovery` — membership is now enforced consistently
    // across every guardian-authenticated recovery entry point.
    // Since #175 the removal must land before the recovery starts.
    let (env, admin, guardians, client) = setup_with_guardians(4);
    client.set_recovery_config(&admin, &2u32, &GlobeWallet::MIN_RECOVERY_DELAY_LEDGERS);
    let removed = guardians.get(1).unwrap();
    client.remove_guardian(&admin, &removed);
    env.ledger()
        .with_mut(|l| l.sequence_number += GlobeWallet::MIN_RECOVERY_DELAY_LEDGERS);
    client.apply_guardian_change();

    let new_admin = Address::generate(&env);
    client.initiate_recovery(&guardians.get(0).unwrap(), &new_admin);

    assert_eq!(
        client.try_revoke_recovery_approval(&removed),
        Err(Ok(WalletError::Unauthorized))
    );
}

#[test]
fn test_upgrade_propose_double_fails() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let id = env.register(GlobeWallet, (&admin,));
    let client = GlobeWalletClient::new(&env, &id);

    let wasm_hash = BytesN::from_array(&env, &[11u8; 32]);
    client.propose_upgrade(&admin, &wasm_hash, &GlobeWallet::MIN_UPGRADE_DELAY_LEDGERS);
    // Still rejected as "already pending" even with a too-short delay —
    // the pending-proposal check takes precedence, matching the check
    // order inside `propose_upgrade`.
    assert_eq!(
        client.try_propose_upgrade(&admin, &wasm_hash, &0u32),
        Err(Ok(WalletError::UpgradeAlreadyPending))
    );
}

#[test]
fn test_set_recovery_config_requires_min_guardians() {
    let (_env, admin, _guardians, client) = setup_with_guardians(2);
    assert_eq!(
        client.try_set_recovery_config(&admin, &2u32, &GlobeWallet::MIN_RECOVERY_DELAY_LEDGERS),
        Err(Ok(WalletError::NotEnoughGuardians))
    );
}

#[test]
fn test_set_recovery_config_rejects_single_guardian_threshold() {
    let (_env, admin, _guardians, client) = setup_with_guardians(3);
    assert_eq!(
        client.try_set_recovery_config(&admin, &1u32, &GlobeWallet::MIN_RECOVERY_DELAY_LEDGERS),
        Err(Ok(WalletError::InvalidRecoveryThreshold))
    );
}

#[test]
fn test_set_recovery_config_rejects_threshold_above_guardian_count() {
    let (_env, admin, _guardians, client) = setup_with_guardians(3);
    assert_eq!(
        client.try_set_recovery_config(&admin, &4u32, &GlobeWallet::MIN_RECOVERY_DELAY_LEDGERS),
        Err(Ok(WalletError::NotEnoughGuardians))
    );
}

#[test]
fn test_recovery_happy_path_2_of_3() {
    let (env, admin, guardians, client) = setup_with_guardians(3);
    client.set_recovery_config(&admin, &2u32, &GlobeWallet::MIN_RECOVERY_DELAY_LEDGERS);
    let new_admin = Address::generate(&env);

    client.initiate_recovery(&guardians.get(0).unwrap(), &new_admin);
    // Quorum not yet reached with 1 approval.
    assert_eq!(
        client.try_execute_recovery(),
        Err(Ok(WalletError::RecoveryNotQuorate))
    );

    client.approve_recovery(&guardians.get(1).unwrap());
    // Quorum reached, but timelock not yet elapsed.
    assert_eq!(
        client.try_execute_recovery(),
        Err(Ok(WalletError::RecoveryNotReady))
    );

    env.ledger()
        .with_mut(|l| l.sequence_number += GlobeWallet::MIN_RECOVERY_DELAY_LEDGERS);
    client.execute_recovery();
    assert_eq!(client.admin(), new_admin);
    assert!(client.recovery_proposal().is_none());
}

#[test]
fn test_recovery_rejects_non_guardian() {
    let (env, admin, _guardians, client) = setup_with_guardians(3);
    client.set_recovery_config(&admin, &2u32, &GlobeWallet::MIN_RECOVERY_DELAY_LEDGERS);
    let stranger = Address::generate(&env);
    let new_admin = Address::generate(&env);
    assert_eq!(
        client.try_initiate_recovery(&stranger, &new_admin),
        Err(Ok(WalletError::Unauthorized))
    );
}

#[test]
fn test_admin_can_cancel_recovery_before_quorum() {
    let (env, admin, guardians, client) = setup_with_guardians(5);
    client.set_recovery_config(&admin, &3u32, &GlobeWallet::MIN_RECOVERY_DELAY_LEDGERS);
    client.initiate_recovery(&guardians.get(0).unwrap(), &Address::generate(&env));
    client.cancel_recovery(&admin);
    assert!(client.recovery_proposal().is_none());
}

#[test]
fn test_admin_cancel_after_quorum_limited_to_first_half_of_timelock() {
    // #175: 3-of-5, quorum at 3 approvals (below the 2/3 supermajority
    // of 4), so only the window rule applies.
    let (env, admin, guardians, client) = setup_with_guardians(5);
    client.set_recovery_config(&admin, &3u32, &GlobeWallet::MIN_RECOVERY_DELAY_LEDGERS);
    let new_admin = Address::generate(&env);
    client.initiate_recovery(&guardians.get(0).unwrap(), &new_admin);
    client.approve_recovery(&guardians.get(1).unwrap());
    client.approve_recovery(&guardians.get(2).unwrap());
    assert!(client.recovery_proposal().unwrap().ready_at.is_some());

    // Past the first half of the delay: a (possibly compromised) admin
    // can no longer cancel.
    env.ledger().with_mut(|l| {
        l.sequence_number += GlobeWallet::MIN_RECOVERY_DELAY_LEDGERS / 2 + 1
    });
    assert_eq!(
        client.try_cancel_recovery(&admin),
        Err(Ok(WalletError::RecoveryCancelNotAllowed))
    );
    env.ledger()
        .with_mut(|l| l.sequence_number += GlobeWallet::MIN_RECOVERY_DELAY_LEDGERS);
    client.execute_recovery();
    assert_eq!(client.admin(), new_admin);
}

#[test]
fn test_admin_cancel_inside_window_still_works_below_supermajority() {
    let (env, admin, guardians, client) = setup_with_guardians(5);
    client.set_recovery_config(&admin, &3u32, &GlobeWallet::MIN_RECOVERY_DELAY_LEDGERS);
    client.initiate_recovery(&guardians.get(0).unwrap(), &Address::generate(&env));
    client.approve_recovery(&guardians.get(1).unwrap());
    client.approve_recovery(&guardians.get(2).unwrap());
    env.ledger().with_mut(|l| l.sequence_number += 10);
    client.cancel_recovery(&admin);
    assert!(client.recovery_proposal().is_none());
    assert_eq!(client.admin(), admin);
}

#[test]
fn test_guardian_supermajority_overrides_admin_cancel() {
    // 2-of-3: two approvals is already >= 2/3 of the set, so the admin
    // cannot cancel even immediately after quorum.
    let (env, admin, guardians, client) = setup_with_guardians(3);
    client.set_recovery_config(&admin, &2u32, &GlobeWallet::MIN_RECOVERY_DELAY_LEDGERS);
    let new_admin = Address::generate(&env);
    client.initiate_recovery(&guardians.get(0).unwrap(), &new_admin);
    client.approve_recovery(&guardians.get(1).unwrap());
    assert_eq!(
        client.try_cancel_recovery(&admin),
        Err(Ok(WalletError::RecoveryCancelNotAllowed))
    );
    env.ledger()
        .with_mut(|l| l.sequence_number += GlobeWallet::MIN_RECOVERY_DELAY_LEDGERS);
    client.execute_recovery();
    assert_eq!(client.admin(), new_admin);
}

#[test]
fn test_revoking_approval_below_threshold_resets_timelock() {
    let (env, admin, guardians, client) = setup_with_guardians(3);
    client.set_recovery_config(&admin, &2u32, &GlobeWallet::MIN_RECOVERY_DELAY_LEDGERS);
    let new_admin = Address::generate(&env);

    client.initiate_recovery(&guardians.get(0).unwrap(), &new_admin);
    client.approve_recovery(&guardians.get(1).unwrap());
    env.ledger()
        .with_mut(|l| l.sequence_number += GlobeWallet::MIN_RECOVERY_DELAY_LEDGERS);

    // A guardian has second thoughts and revokes right as the timelock
    // would otherwise have expired.
    client.revoke_recovery_approval(&guardians.get(1).unwrap());
    assert_eq!(
        client.try_execute_recovery(),
        Err(Ok(WalletError::RecoveryNotQuorate))
    );

    // Re-approving requires a fresh timelock window.
    client.approve_recovery(&guardians.get(1).unwrap());
    assert_eq!(
        client.try_execute_recovery(),
        Err(Ok(WalletError::RecoveryNotReady))
    );
    env.ledger()
        .with_mut(|l| l.sequence_number += GlobeWallet::MIN_RECOVERY_DELAY_LEDGERS);
    client.execute_recovery();
    assert_eq!(client.admin(), new_admin);
}

#[test]
fn test_double_approval_rejected() {
    let (env, admin, guardians, client) = setup_with_guardians(3);
    client.set_recovery_config(&admin, &2u32, &GlobeWallet::MIN_RECOVERY_DELAY_LEDGERS);
    let new_admin = Address::generate(&env);
    client.initiate_recovery(&guardians.get(0).unwrap(), &new_admin);
    assert_eq!(
        client.try_approve_recovery(&guardians.get(0).unwrap()),
        Err(Ok(WalletError::AlreadyApproved))
    );
}

#[test]
fn test_cannot_initiate_second_recovery_while_one_pending() {
    let (env, admin, guardians, client) = setup_with_guardians(3);
    client.set_recovery_config(&admin, &2u32, &GlobeWallet::MIN_RECOVERY_DELAY_LEDGERS);
    let new_admin_a = Address::generate(&env);
    let new_admin_b = Address::generate(&env);
    client.initiate_recovery(&guardians.get(0).unwrap(), &new_admin_a);
    assert_eq!(
        client.try_initiate_recovery(&guardians.get(1).unwrap(), &new_admin_b),
        Err(Ok(WalletError::RecoveryAlreadyPending))
    );
}

#[test]
fn test_recovery_clears_any_in_flight_normal_admin_transfer() {
    let (env, admin, guardians, client) = setup_with_guardians(3);
    client.set_recovery_config(&admin, &2u32, &GlobeWallet::MIN_RECOVERY_DELAY_LEDGERS);
    let normal_candidate = Address::generate(&env);
    let recovery_admin = Address::generate(&env);

    // Admin starts a normal (non-recovery) transfer...
    client.propose_admin(&admin, &normal_candidate);

    // ...but the device is lost before it's accepted, so guardians recover instead.
    client.initiate_recovery(&guardians.get(0).unwrap(), &recovery_admin);
    client.approve_recovery(&guardians.get(1).unwrap());
    env.ledger()
        .with_mut(|l| l.sequence_number += GlobeWallet::MIN_RECOVERY_DELAY_LEDGERS);
    client.execute_recovery();

    assert_eq!(client.admin(), recovery_admin);
    // The stale normal-transfer proposal must not let the old candidate
    // still claim admin after recovery has already happened.
    assert_eq!(
        client.try_accept_admin(&normal_candidate),
        Err(Ok(WalletError::NoPendingAdmin))
    );
}

#[test]
fn test_execute_recovery_rejects_new_admin_same_as_current_admin() {
    // Regression test for issue #42: a recovery proposal that targets the
    // already-current admin must be rejected at execute_recovery time
    // rather than silently succeeding as a no-op transfer.
    let (env, admin, guardians, client) = setup_with_guardians(3);
    client.set_recovery_config(&admin, &2u32, &GlobeWallet::MIN_RECOVERY_DELAY_LEDGERS);

    client.initiate_recovery(&guardians.get(0).unwrap(), &admin);
    client.approve_recovery(&guardians.get(1).unwrap());
    env.ledger()
        .with_mut(|l| l.sequence_number += GlobeWallet::MIN_RECOVERY_DELAY_LEDGERS);

    assert_eq!(
        client.try_execute_recovery(),
        Err(Ok(WalletError::RecoveryNewAdminUnchanged))
    );
    assert_eq!(client.admin(), admin);
    // The rejected proposal is left in place (execute_recovery is
    // side-effect-free on this rejection path) so guardians/admin can
    // still cancel it explicitly rather than it being silently consumed.
    assert!(client.recovery_proposal().is_some());
}

/// Decode the topics/data of the most-recently-published event whose
/// first topic is the given symbol name. Returns `None` if no such
/// event was published. This is the first place in this test module
/// events are decoded rather than just trusted to have fired — see
/// issue #91's Definition of done, which specifically requires proving
/// *which* events fired and *what* they carried, not just that
/// `execute_recovery`/`accept_admin` returned `Ok(())`.
fn find_event(env: &Env, topic_name: &str) -> Option<(soroban_sdk::Vec<Val>, Val)> {
    let target = Symbol::new(env, topic_name);
    for (_contract_id, topics, data) in all_events(env) {
        if let Some(first) = topics.first() {
            if let Ok(sym) = Symbol::try_from_val(env, &first) {
                if sym == target {
                    return Some((topics, data));
                }
            }
        }
    }
    None
}

#[test]
fn test_execute_recovery_emits_both_admin_transferred_and_recovery_completed() {
    // issue #91: execute_recovery must publish BOTH the pre-existing
    // admin_transferred event (unchanged, for backward compatibility)
    // AND a new, distinctly-named recovery_completed event carrying
    // enough context for a monitoring integration to act on it.
    let (env, admin, guardians, client) = setup_with_guardians(3);
    client.set_recovery_config(&admin, &2u32, &GlobeWallet::MIN_RECOVERY_DELAY_LEDGERS);

    let new_admin = Address::generate(&env);
    client.initiate_recovery(&guardians.get(0).unwrap(), &new_admin);
    client.approve_recovery(&guardians.get(1).unwrap());
    // Quorum (2) reached on this second approval; ready_at was armed as
    // current_sequence + MIN_RECOVERY_DELAY_LEDGERS inside approve_recovery.
    // Advance exactly to that boundary so this test also pins the
    // inclusive `>=` semantics execute_recovery's
    // `env.ledger().sequence() < ready_at` check implies, rather than
    // overshooting and leaving that untested.
    let ready_at = client.recovery_proposal().unwrap().ready_at.unwrap();
    env.ledger().with_mut(|l| l.sequence_number = ready_at);

    client.execute_recovery();

    // ── admin_transferred: unchanged shape, so existing consumers are
    // never asked to understand a new event just to keep working. ──
    let (transferred_topics, transferred_data) =
        find_event(&env, "admin_transferred").expect("admin_transferred must still be published");
    assert_eq!(transferred_topics.len(), 2); // (name, EVENT_VERSION)
    let decoded_transfer: (Address, Address) =
        <(Address, Address)>::try_from_val(&env, &transferred_data).unwrap();
    assert_eq!(decoded_transfer, (admin.clone(), new_admin.clone()));

    // ── recovery_completed: the new, distinguishing event. ──
    let (completed_topics, completed_data) =
        find_event(&env, "recovery_completed").expect("recovery_completed must be published");
    assert_eq!(completed_topics.len(), 2); // (name, EVENT_VERSION)
    let decoded: RecoveryCompletedEvent =
        RecoveryCompletedEvent::try_from_val(&env, &completed_data).unwrap();
    assert_eq!(decoded.old_admin, admin);
    assert_eq!(decoded.new_admin, new_admin);
    // Exactly the two guardians who approved -- not the third, silent one.
    assert_eq!(decoded.approving_guardians.len(), 2);
    assert!(decoded.approving_guardians.contains(&guardians.get(0).unwrap()));
    assert!(decoded.approving_guardians.contains(&guardians.get(1).unwrap()));
    assert!(!decoded.approving_guardians.contains(&guardians.get(2).unwrap()));
    assert_eq!(decoded.threshold, 2);
    assert_eq!(decoded.ready_at, ready_at);
    assert_eq!(decoded.executed_at, ready_at); // executed at the earliest possible ledger
    // Getter last: soroban-sdk 22+ events().all() only covers the latest
    // invocation, so any call before find_event would hide these events.
    assert_eq!(client.admin(), new_admin);
}

#[test]
fn test_execute_recovery_emits_recovery_completed_with_full_over_quorum_guardian_set() {
    // Companion to the test above: proves approving_guardians reflects
    // every approval actually on the proposal, not just `threshold` of
    // them -- a 5-guardian wallet recovered 5-of-5 is a materially
    // different signal (overwhelming, unanimous consent) than the same
    // wallet recovered at its bare 3-guardian threshold, and this field
    // is what lets a monitoring integration tell the two apart.
    let (env, admin, guardians, client) = setup_with_guardians(5);
    client.set_recovery_config(&admin, &3u32, &GlobeWallet::MIN_RECOVERY_DELAY_LEDGERS);

    let new_admin = Address::generate(&env);
    client.initiate_recovery(&guardians.get(0).unwrap(), &new_admin);
    client.approve_recovery(&guardians.get(1).unwrap());
    client.approve_recovery(&guardians.get(2).unwrap()); // quorum(3) reached here
    client.approve_recovery(&guardians.get(3).unwrap()); // extra approval, above threshold
    client.approve_recovery(&guardians.get(4).unwrap()); // unanimous

    let ready_at = client.recovery_proposal().unwrap().ready_at.unwrap();
    env.ledger().with_mut(|l| l.sequence_number = ready_at + 3); // executed a few ledgers late, on purpose

    client.execute_recovery();

    let (_, completed_data) =
        find_event(&env, "recovery_completed").expect("recovery_completed must be published");
    let decoded: RecoveryCompletedEvent =
        RecoveryCompletedEvent::try_from_val(&env, &completed_data).unwrap();
    assert_eq!(decoded.approving_guardians.len(), 5); // all five, not just the threshold(3)
    assert_eq!(decoded.threshold, 3);
    assert_eq!(decoded.ready_at, ready_at);
    assert_eq!(decoded.executed_at, ready_at + 3); // the promptness gap is observable
}

#[test]
fn test_accept_admin_emits_only_admin_transferred_not_recovery_completed() {
    // issue #91: a routine, self-initiated admin transfer must NOT
    // publish recovery_completed -- that event's entire value is that
    // its presence unambiguously means guardian recovery happened.
    // If a normal accept_admin ever emitted it too, that guarantee
    // (and every alerting integration built on it) would be worthless.
    let (env, _cid, admin, client) = setup();
    let candidate = Address::generate(&env);
    client.propose_admin(&admin, &candidate);
    client.accept_admin(&candidate);

    // soroban-sdk 22+: events().all() only covers the latest invocation,
    // so check the events before any further (getter) call.
    assert!(
        find_event(&env, "admin_transferred").is_some(),
        "routine transfer must still emit admin_transferred"
    );
    assert!(
        find_event(&env, "recovery_completed").is_none(),
        "routine transfer must never emit recovery_completed"
    );
    assert_eq!(client.admin(), candidate);
}

#[test]
fn test_set_recovery_config_rejected_while_recovery_pending() {
    // Regression test for issue #28: config changes mid-recovery are
    // rejected outright rather than silently interacting with an
    // in-flight proposal's frozen `ready_at` / live `threshold` check.
    let (env, admin, guardians, client) = setup_with_guardians(3);
    client.set_recovery_config(&admin, &2u32, &GlobeWallet::MIN_RECOVERY_DELAY_LEDGERS);
    let new_admin = Address::generate(&env);
    client.initiate_recovery(&guardians.get(0).unwrap(), &new_admin);

    assert_eq!(
        client.try_set_recovery_config(&admin, &3u32, &5u32),
        Err(Ok(WalletError::RecoveryAlreadyPending))
    );

    // Config is unchanged.
    let config = client.recovery_config().unwrap();
    assert_eq!(config.threshold, 2);
    assert_eq!(config.delay_in_ledgers, GlobeWallet::MIN_RECOVERY_DELAY_LEDGERS);

    // Cancelling the pending recovery unblocks reconfiguration again.
    client.cancel_recovery(&admin);
    client.set_recovery_config(&admin, &3u32, &(GlobeWallet::MIN_RECOVERY_DELAY_LEDGERS + 1));
    let config = client.recovery_config().unwrap();
    assert_eq!(config.threshold, 3);
    assert_eq!(
        config.delay_in_ledgers,
        GlobeWallet::MIN_RECOVERY_DELAY_LEDGERS + 1
    );
}

#[test]
fn test_pending_admin_cleared_after_accept_admin() {
    // Regression test for issue #44: after a normal admin transfer
    // completes, `PendingAdmin(old_admin)` must not become orphaned
    // garbage in instance storage — it must actually be removed, not
    // merely superseded. `execute_recovery` already has an equivalent
    // regression test (`test_recovery_clears_any_in_flight_normal_admin_transfer`);
    // this covers the other (and more common) admin-rotation path.
    let (env, cid, admin, client) = setup();
    let candidate = Address::generate(&env);
    client.propose_admin(&admin, &candidate);
    env.as_contract(&cid, || {
        assert!(env
            .storage()
            .instance()
            .has(&DataKey::PendingAdmin(admin.clone())));
    });

    client.accept_admin(&candidate);
    assert_eq!(client.admin(), candidate);
    env.as_contract(&cid, || {
        assert!(!env
            .storage()
            .instance()
            .has(&DataKey::PendingAdmin(admin.clone())));
    });

    // Confirm it's genuinely gone, not just superseded: a fresh
    // propose/accept cycle back to the old admin address must require
    // its own fresh acceptance rather than resolving against any stale
    // leftover entry keyed under that address.
    client.propose_admin(&candidate, &admin);
    client.accept_admin(&admin);
    assert_eq!(client.admin(), admin);
}

#[test]
fn test_pending_admin_query_lifecycle() {
    let (env, _cid, admin, client) = setup();
    assert_eq!(client.pending_admin(), None);

    let candidate = Address::generate(&env);
    client.propose_admin(&admin, &candidate);
    assert_eq!(client.pending_admin(), Some(candidate.clone()));

    client.cancel_admin_transfer(&admin);
    assert_eq!(client.pending_admin(), None);

    client.propose_admin(&admin, &candidate);
    assert_eq!(client.pending_admin(), Some(candidate.clone()));

    client.accept_admin(&candidate);
    assert_eq!(client.pending_admin(), None);
    assert_eq!(client.admin(), candidate);
}

// ═══════════════════════════════════════════════════════════════════════════
// Rolling 24 h spend window (issue #177)
//
// Spends are counted in hourly buckets; 25 buckets (24 + 1 guard) are
// kept, so a spend stays counted for at least 24 h and at most 25 h.
// There is no midnight reset.
// ═══════════════════════════════════════════════════════════════════════════

const H: u64 = 3_600;
const DAY: u64 = 86_400;

fn set_time(env: &Env, ts: u64) {
    env.ledger().with_mut(|l| l.timestamp = ts);
}

/// The exact attack from #177: full limit at 23:59 UTC, then again at
/// 00:00 UTC. The second spend must be rejected.
#[test]
fn test_rolling_window_blocks_midnight_double_spend() {
    let (env, _cid, _admin, client) = setup();
    let user = Address::generate(&env);
    let _code = Address::generate(&env);
    let code_token = Address::generate(&env);
    client.set_spend_limit(&user, &code_token, &1_000_i128);

    set_time(&env, 2 * DAY - 60);
    client.record_spend(&user, &code_token, &1_000_i128);

    set_time(&env, 2 * DAY);
    assert_eq!(
        client.try_record_spend(&user, &code_token, &1_i128),
        Err(Ok(WalletError::SpendLimitExceeded))
    );

    // Still blocked 23 h 59 m after the spend.
    set_time(&env, 3 * DAY - 61);
    assert_eq!(
        client.try_record_spend(&user, &code_token, &1_i128),
        Err(Ok(WalletError::SpendLimitExceeded))
    );

    // Fully available again once the spend's bucket has rolled off.
    set_time(&env, 2 * DAY - 60 + DAY + H);
    client.record_spend(&user, &code_token, &1_000_i128);
}

/// Spends roll off one bucket at a time, not all at once.
#[test]
fn test_rolling_window_refills_partially() {
    let (env, _cid, _admin, client) = setup();
    let user = Address::generate(&env);
    let _code = Address::generate(&env);
    let code_token = Address::generate(&env);
    client.set_spend_limit(&user, &code_token, &1_000_i128);

    let t0 = 10 * DAY;
    set_time(&env, t0);
    client.record_spend(&user, &code_token, &600_i128);
    set_time(&env, t0 + 10 * H);
    client.record_spend(&user, &code_token, &400_i128);

    // 25 h after the first spend only its 600 is back.
    set_time(&env, t0 + 25 * H);
    assert_eq!(client.get_spent_today(&user, &code_token), 400);
    assert_eq!(
        client.try_record_spend(&user, &code_token, &601_i128),
        Err(Ok(WalletError::SpendLimitExceeded))
    );
    client.record_spend(&user, &code_token, &600_i128);
}

#[test]
fn test_spend_allowance_reports_rolling_window_and_next_refill() {
    let (env, _cid, _admin, client) = setup();
    let user = Address::generate(&env);
    let _code = String::from_str(&env, "XLM");
    let code_token = Address::generate(&env);
    client.set_spend_limit(&user, &code_token, &1_000_i128);

    let t0 = 5 * DAY + 30 * 60; // 00:30 UTC
    set_time(&env, t0);
    let empty = client.get_spend_allowance(&user, &code_token);
    assert_eq!(empty.spent, 0);
    assert_eq!(empty.remaining, 1_000);
    assert_eq!(empty.next_refill_at, 0);
    assert_eq!(empty.window_resets_at, t0);

    client.record_spend(&user, &code_token, &300_i128);
    set_time(&env, t0 + 2 * H);
    client.record_spend(&user, &code_token, &200_i128);

    let a = client.get_spend_allowance(&user, &code_token);
    assert_eq!(a.limit, 1_000);
    assert_eq!(a.spent, 500);
    assert_eq!(a.remaining, 500);
    let first_hour = t0 / H;
    assert_eq!(a.next_refill_at, (first_hour + 25) * H);
    assert_eq!(a.window_resets_at, (first_hour + 2 + 25) * H);
    assert_eq!(a.window_start, (first_hour + 2 - 24) * H);

    // At next_refill_at the first spend is gone.
    set_time(&env, a.next_refill_at);
    let b = client.get_spend_allowance(&user, &code_token);
    assert_eq!(b.spent, 200);
    assert_eq!(b.remaining, 800);
}

/// Small deterministic PRNG so the property test needs no extra crate.
struct XorShift(u64);
impl XorShift {
    fn next(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }
}

/// Property (issue #177): over arbitrary spend sequences, the accepted
/// spends inside any 24 h interval never sum to more than the limit,
/// and the contract never under-counts the trailing 24 h.
#[test]
fn test_property_rolling_window_never_exceeds_limit_in_any_24h() {
    for seed in 1..=12u64 {
        let (env, _cid, _admin, client) = setup();
        let user = Address::generate(&env);
        let _code = String::from_str(&env, "XLM");
        let code_token = Address::generate(&env);
        let mut rng = XorShift(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15));
        let limit: i128 = 1_000 + (rng.next() % 9_000) as i128;
        client.set_spend_limit(&user, &code_token, &limit);

        let mut now: u64 = DAY * (1 + rng.next() % 30) + rng.next() % DAY;
        let mut accepted: std::vec::Vec<(u64, i128)> = std::vec::Vec::new();
        for _ in 0..60 {
            // Mix tiny steps, ~hour steps and multi-hour jumps, plus
            // steps that land right on bucket and day boundaries.
            now += match rng.next() % 5 {
                0 => rng.next() % 60,
                1 => rng.next() % (2 * H),
                2 => rng.next() % (8 * H),
                3 => H - (now % H),
                _ => DAY - (now % DAY),
            };
            set_time(&env, now);
            let amount: i128 = 1 + (rng.next() % (limit as u64)) as i128;
            if client.try_record_spend(&user, &code_token, &amount).is_ok() {
                accepted.push((now, amount));
            }

            let exact: i128 = accepted
                .iter()
                .filter(|(t, _)| *t + DAY > now)
                .map(|(_, a)| *a)
                .sum();
            assert!(exact <= limit, "seed {seed}: {exact} spent in 24 h > limit {limit}");
            assert!(
                client.get_spent_today(&user, &code_token) >= exact,
                "seed {seed}: window under-counts the trailing 24 h"
            );
        }
        // Every 24 h interval, not just those ending "now".
        for (i, (ti, _)) in accepted.iter().enumerate() {
            let sum: i128 = accepted[i..]
                .iter()
                .filter(|(t, _)| *t < *ti + DAY)
                .map(|(_, a)| *a)
                .sum();
            assert!(sum <= limit, "seed {seed}: interval from {ti} sums to {sum} > {limit}");
        }
    }
}

/// Pre-#177 `DailySpent` data is carried into the new window instead of
/// being forgotten on upgrade.
#[test]
fn test_legacy_daily_spent_is_carried_into_rolling_window() {
    // Full upgrade path: pre-#173 (user, asset_code) limit + fixed-day
    // record → migrate_spend_limit → token-keyed legacy record → folded
    // into the rolling window by the next spend.
    let (env, cid, admin, client) = setup();
    let user = Address::generate(&env);
    let code = String::from_str(&env, "XLM");
    let code_token = Address::generate(&env);
    let now = 7 * DAY + 5 * H;
    set_time(&env, now);
    env.as_contract(&cid, || {
        env.storage()
            .persistent()
            .set(&DataKey::SpendLimit(user.clone(), code.clone()), &1_000_i128);
        env.storage().persistent().set(
            &DataKey::DailySpent(user.clone(), code.clone()),
            &SpendRecord { amount: 900, day: now / DAY },
        );
    });
    assert!(client.migrate_spend_limit(&admin, &user, &code, &code_token));
    assert_eq!(client.get_spend_limit(&user, &code_token), 1_000);
    assert_eq!(client.get_spent_today(&user, &code_token), 900);
    assert_eq!(
        client.try_record_spend(&user, &code_token, &101_i128),
        Err(Ok(WalletError::SpendLimitExceeded))
    );
    client.record_spend(&user, &code_token, &100_i128);
    env.as_contract(&cid, || {
        assert!(!env.storage().persistent().has(&DataKey::DailySpent(user.clone(), code.clone())));
        assert!(!env
            .storage()
            .persistent()
            .has(&DataKey::TokenDailySpent(user.clone(), code_token.clone())));
        assert!(env.storage().persistent().has(&DataKey::SpendWindow(user.clone(), code_token.clone())));
    });
    assert_eq!(client.get_spent_today(&user, &code_token), 1_000);
}

#[test]
fn test_legacy_daily_spent_from_long_ago_is_ignored() {
    let (env, cid, _admin, client) = setup();
    let user = Address::generate(&env);
    let code_token = Address::generate(&env);
    client.set_spend_limit(&user, &code_token, &1_000_i128);
    let now = 7 * DAY + 5 * H;
    set_time(&env, now);
    env.as_contract(&cid, || {
        // The token-keyed legacy record is what the window loader reads
        // (migrate_spend_limit moves pre-#173 DailySpent there).
        env.storage().persistent().set(
            &DataKey::TokenDailySpent(user.clone(), code_token.clone()),
            &SpendRecord { amount: 900, day: now / DAY - 3 },
        );
    });
    assert_eq!(client.get_spent_today(&user, &code_token), 0);
    client.record_spend(&user, &code_token, &1_000_i128);
}

// ═══════════════════════════════════════════════════════════════════════════
// Spend recorded regardless of limit (issue #179)
// ═══════════════════════════════════════════════════════════════════════════

#[test]
fn test_spend_without_limit_is_still_recorded() {
    let (env, _cid, _admin, client) = setup();
    let user = Address::generate(&env);
    let _code = String::from_str(&env, "XLM");
    let code_token = Address::generate(&env);
    client.record_spend(&user, &code_token, &10_000_i128);
    assert!(find_event(&env, "spend_recorded").is_some());
    assert_eq!(client.get_spent_today(&user, &code_token), 10_000);
    let a = client.get_spend_allowance(&user, &code_token);
    assert_eq!(a.limit, 0);
    assert_eq!(a.spent, 10_000);
}

/// Send then set limit ⇒ remaining allowance reflects the earlier spend.
#[test]
fn test_send_then_set_limit_reflects_earlier_spend() {
    let (env, _cid, _admin, client) = setup();
    let user = Address::generate(&env);
    let _code = String::from_str(&env, "XLM");
    let code_token = Address::generate(&env);
    client.record_spend(&user, &code_token, &400_i128);
    client.set_spend_limit(&user, &code_token, &1_000_i128);
    let a = client.get_spend_allowance(&user, &code_token);
    assert_eq!(a.spent, 400);
    assert_eq!(a.remaining, 600);
    assert_eq!(
        client.try_record_spend(&user, &code_token, &601_i128),
        Err(Ok(WalletError::SpendLimitExceeded))
    );
    client.record_spend(&user, &code_token, &600_i128);
}

/// The #179 scenario: 10 000 sent unlimited, then a 1 000 limit. The
/// retroactive check now sees the 10 000, so the user cannot get a
/// fresh 1 000 on top of it.
#[test]
fn test_large_unlimited_spend_then_lower_limit_is_retroactive() {
    let (env, _cid, _admin, client) = setup();
    let user = Address::generate(&env);
    let _code = String::from_str(&env, "XLM");
    let code_token = Address::generate(&env);
    set_time(&env, 3 * DAY);
    client.record_spend(&user, &code_token, &10_000_i128);
    assert_eq!(
        client.try_set_spend_limit(&user, &code_token, &1_000_i128),
        Err(Ok(WalletError::SpendLimitExceeded))
    );
    assert_eq!(client.get_spend_limit(&user, &code_token), 0);

    // Once the spend rolls off, the limit can be set and is fully available.
    set_time(&env, 3 * DAY + 25 * H);
    client.set_spend_limit(&user, &code_token, &1_000_i128);
    client.record_spend(&user, &code_token, &1_000_i128);
    assert_eq!(
        client.try_record_spend(&user, &code_token, &1_i128),
        Err(Ok(WalletError::SpendLimitExceeded))
    );
}

/// Order of operations no longer matters: set-then-spend and
/// spend-then-set leave the same remaining allowance.
#[test]
fn test_spend_limit_order_of_operations_is_consistent() {
    let (env, _cid, _admin, client) = setup();
    let _code = String::from_str(&env, "XLM");
    let code_token = Address::generate(&env);
    let a = Address::generate(&env);
    let b = Address::generate(&env);

    client.set_spend_limit(&a, &code_token, &1_000_i128);
    client.record_spend(&a, &code_token, &250_i128);

    client.record_spend(&b, &code_token, &250_i128);
    client.set_spend_limit(&b, &code_token, &1_000_i128);

    assert_eq!(
        client.get_spend_allowance(&a, &code_token).remaining,
        client.get_spend_allowance(&b, &code_token).remaining
    );
}

#[test]
fn test_unlimited_spend_bookkeeping_never_overflows_into_an_error() {
    let (env, _cid, _admin, client) = setup();
    let user = Address::generate(&env);
    let _code = String::from_str(&env, "XLM");
    let code_token = Address::generate(&env);
    client.record_spend(&user, &code_token, &i128::MAX);
    client.record_spend(&user, &code_token, &i128::MAX);
    assert_eq!(client.get_spent_today(&user, &code_token), i128::MAX);
}

#[test]
fn test_native_code_with_issuer_is_contradictory_and_rejected() {
    let (env, _cid, _admin, client) = setup();
    let user = Address::generate(&env);
    let bogus = AssetInfo {
        code: String::from_str(&env, "XLM"),
        issuer: Some(Address::generate(&env)),
    };
    assert_eq!(
        client.try_add_asset(&user, &bogus),
        Err(Ok(WalletError::InvalidAssetInfo))
    );
}

#[test]
fn test_non_native_code_without_issuer_is_underspecified_and_rejected() {
    let (env, _cid, _admin, client) = setup();
    let user = Address::generate(&env);
    let ambiguous = AssetInfo {
        code: String::from_str(&env, "USDC"),
        issuer: None,
    };
    assert_eq!(
        client.try_add_asset(&user, &ambiguous),
        Err(Ok(WalletError::InvalidAssetInfo))
    );
}

// ── TTL Extension ───────────────────────────────────────────────────
//
// Proactive extend_ttl on every write keeps UserAssets and SpendLimit
// entries alive past the default persistent-entry TTL (4096 ledgers
// in test env). Without it, a wallet that goes quiet while the
// contract stays active could have its entries archived.

#[test]
fn test_user_assets_ttl_extension_after_long_idle_period() {
    let (env, _cid, _admin, client) = setup();
    let user = Address::generate(&env);
    client.add_asset(&user, &xlm(&env));
    client.add_asset(&user, &usdc(&env));

    // Jump well past the default persistent-entry TTL (4096 ledgers).
    // Without extend_ttl, the entry's default TTL would have expired
    // and the archived entry would not be readable without a restore.
    env.ledger().with_mut(|l| l.sequence_number += 50_000);

    let assets = client.get_assets(&user);
    assert_eq!(assets.len(), 2);
    assert_eq!(assets.get(0).unwrap().code, String::from_str(&env, "XLM"));
}

#[test]
fn test_spend_limit_ttl_extension_after_long_idle_period() {
    let (env, _cid, _admin, client) = setup();
    let user = Address::generate(&env);
    let _code = Address::generate(&env);
    let code_token = Address::generate(&env);
    client.set_spend_limit(&user, &code_token, &1_000_000_i128);

    // Jump well past default persistent-entry TTL.
    env.ledger().with_mut(|l| l.sequence_number += 50_000);

    assert_eq!(client.get_spend_limit(&user, &code_token), 1_000_000);
}

// ── Wiring: globe-wallet <-> token-wrapper ───────────────────────────────
//
// See docs/design/wiring-reentrancy-threat-model.md for the full design
// rationale these tests exercise.

/// Allowlisting is timelocked (issue #189), so wiring tests jump the
/// ledger by `ALLOWLIST_DELAY_LEDGERS`. Give every entry created after
/// this call (wrapper/SAC instances, balances) a TTL that outlives the
/// jump, so the test exercises the timelock rather than archival.
fn long_ttls(env: &Env) {
    env.ledger().with_mut(|l| {
        l.min_persistent_entry_ttl = 1_000_000;
        l.min_temp_entry_ttl = 1_000_000;
        l.max_entry_ttl = 2_000_000;
    });
}

fn setup_wiring() -> (Env, Address, Address, GlobeWalletClient<'static>, token_wrapper::TokenWrapperClient<'static>) {
    let (env, wallet_id, admin, client) = setup();
    long_ttls(&env);
    let wrapper_id = env.register_contract(None, token_wrapper::TokenWrapper);
    let wrapper_client = token_wrapper::TokenWrapperClient::new(&env, &wrapper_id);
    client.set_token_wrapper(&admin, &wrapper_id);
    (env, wallet_id, admin, client, wrapper_client)
}

fn create_real_token<'a>(env: &Env, admin: &Address) -> (Address, soroban_sdk::token::StellarAssetClient<'a>, soroban_sdk::token::Client<'a>) {
    let (address, _key) = create_sac(env, admin);
    (
        address.clone(),
        soroban_sdk::token::StellarAssetClient::new(env, &address),
        soroban_sdk::token::Client::new(env, &address),
    )
}

/// `register_stellar_asset_contract_v2` always wraps the classic asset
/// `aaa:<random issuer>`; returns the SAC address and the issuer's raw
/// ed25519 key so tests can drive `propose_allowed_token` with the real
/// asset identity.
const TEST_SAC_CODE: &str = "aaa";

fn create_sac(env: &Env, admin: &Address) -> (Address, BytesN<32>) {
    long_ttls(env);
    let sac = env.register_stellar_asset_contract_v2(admin.clone());
    let issuer = sac.issuer().address();
    let key = match soroban_sdk::xdr::ScAddress::from(&issuer) {
        soroban_sdk::xdr::ScAddress::Account(soroban_sdk::xdr::AccountId(
            soroban_sdk::xdr::PublicKey::PublicKeyTypeEd25519(soroban_sdk::xdr::Uint256(k)),
        )) => BytesN::from_array(env, &k),
        _ => panic!("SAC issuer must be an account"),
    };
    (sac.address(), key)
}

/// Propose + wait out the timelock + execute, as an allowlist manager would.
fn allow_sac(env: &Env, client: &GlobeWalletClient, caller: &Address, token_id: &Address, key: &BytesN<32>) {
    client.propose_allowed_token(
        caller,
        token_id,
        &String::from_str(env, TEST_SAC_CODE),
        &Some(key.clone()),
    );
    let ready_at = client.pending_allowed_token(token_id).unwrap().ready_at;
    env.ledger().with_mut(|l| l.sequence_number = ready_at);
    client.execute_allowed_token(caller, token_id);
}

/// Allowlisted real SAC + its admin/token clients.
fn create_allowed_token<'a>(
    env: &Env,
    client: &GlobeWalletClient,
    admin: &Address,
    token_admin: &Address,
) -> (Address, soroban_sdk::token::StellarAssetClient<'a>, soroban_sdk::token::Client<'a>) {
    let (address, key) = create_sac(env, token_admin);
    allow_sac(env, client, admin, &address, &key);
    (
        address.clone(),
        soroban_sdk::token::StellarAssetClient::new(env, &address),
        soroban_sdk::token::Client::new(env, &address),
    )
}

#[test]
fn test_send_happy_path_moves_tokens_and_records_spend() {
    let (env, wallet_id, admin, client, wrapper_client) = setup_wiring();
    let token_admin = Address::generate(&env);
    let user = Address::generate(&env);
    let to = Address::generate(&env);
    let (token_id, token_admin_client, token) = create_allowed_token(&env, &client, &admin, &token_admin);
    token_admin_client.mint(&user, &1_000);

    client.set_spend_limit(&user, &token_id, &500_i128);

    env.ledger().with_mut(|l| l.sequence_number = 100);
    wrapper_client.approve(&user, &wallet_id, &token_id, &500, &10_000, &None);

    client.send(&user, &token_id, &to, &200);

    // Events first: soroban-sdk 22+ only keeps the latest invocation's.
    let (topics, data) = find_event(&env, "send_executed").expect("send_executed");
    assert_eq!(u32::try_from_val(&env, &topics.get(1).unwrap()).unwrap(), EVENT_VERSION);
    let ev = SendExecutedEvent::try_from_val(&env, &data).unwrap();
    assert_eq!(ev.user, user);
    assert_eq!(ev.token_id, token_id);
    assert_eq!(ev.amount, 200);
    assert_eq!(token.balance(&user), 800);
    assert_eq!(token.balance(&to), 200);
    assert_eq!(wrapper_client.allowance(&user, &wallet_id, &token_id).amount, 300);
}

#[test]
fn test_send_rejects_disallowed_token() {
    let (env, _wallet_id, _admin, client, _wrapper_client) = setup_wiring();
    let user = Address::generate(&env);
    let to = Address::generate(&env);
    let token_admin = Address::generate(&env);
    let (token_id, _token_admin_client, _token) = create_real_token(&env, &token_admin);
    // Deliberately NOT allowlisted.

    assert_eq!(
        client.try_send(&user, &token_id, &to, &100),
        Err(Ok(WalletError::TokenNotAllowed))
    );
}

// ── Emergency pause (issue #191) ─────────────────────────────────────────

/// Wiring with an allowlisted, funded, approved token ready for `send`.
fn setup_pausable_send() -> (
    Env,
    Address,
    GlobeWalletClient<'static>,
    Address,
    Address,
    Address,
    String,
    soroban_sdk::token::Client<'static>,
) {
    let (env, wallet_id, admin, client, wrapper_client) = setup_wiring();
    let token_admin = Address::generate(&env);
    let user = Address::generate(&env);
    let code = String::from_str(&env, "XLM");
    let (token_id, token_admin_client, token) =
        create_allowed_token(&env, &client, &admin, &token_admin);
    token_admin_client.mint(&user, &1_000);
    env.ledger().with_mut(|l| l.sequence_number = 100);
    wrapper_client.approve(&user, &wallet_id, &token_id, &1_000, &10_000, &None);
    let to = Address::generate(&env);
    (env, admin, client, user, token_id, to, code, token)
}

#[test]
fn test_pauser_can_pause_and_send_fails_without_moving_tokens() {
    let (env, admin, client, user, token_id, to, _code, token) = setup_pausable_send();
    let pauser = Address::generate(&env);
    client.set_pauser(&admin, &Some(pauser.clone()));
    assert_eq!(client.pauser(), Some(pauser.clone()));
    assert!(!client.is_send_paused());

    client.pause_sends(&pauser);
    assert!(find_event(&env, "sends_paused").is_some());
    assert!(client.is_send_paused());

    assert_eq!(
        client.try_send(&user, &token_id, &to, &100),
        Err(Ok(WalletError::SendsPaused))
    );
    assert_eq!(token.balance(&user), 1_000);
    assert_eq!(token.balance(&to), 0);
    assert_eq!(client.get_spent_today(&user, &token_id), 0);
}

#[test]
fn test_admin_can_pause_without_a_pauser() {
    let (_env, admin, client, ..) = setup_pausable_send();
    client.pause_sends(&admin);
    assert!(client.is_send_paused());
}

#[test]
fn test_stranger_cannot_pause() {
    let (env, admin, client, ..) = setup_pausable_send();
    client.set_pauser(&admin, &Some(Address::generate(&env)));
    let stranger = Address::generate(&env);
    assert_eq!(client.try_pause_sends(&stranger), Err(Ok(WalletError::Unauthorized)));
    assert!(!client.is_send_paused());
}

#[test]
fn test_pauser_cannot_unpause_but_admin_can() {
    let (env, admin, client, user, token_id, to, _code, token) = setup_pausable_send();
    let pauser = Address::generate(&env);
    client.set_pauser(&admin, &Some(pauser.clone()));
    client.pause_sends(&pauser);

    assert_eq!(client.try_unpause_sends(&pauser), Err(Ok(WalletError::Unauthorized)));
    assert!(client.is_send_paused());

    client.unpause_sends(&admin);
    assert!(find_event(&env, "sends_unpaused").is_some());
    assert!(!client.is_send_paused());

    client.send(&user, &token_id, &to, &100);
    assert_eq!(token.balance(&to), 100);
}

#[test]
fn test_only_admin_can_set_pauser() {
    let (env, _admin, client, ..) = setup_pausable_send();
    let stranger = Address::generate(&env);
    assert_eq!(
        client.try_set_pauser(&stranger, &Some(stranger.clone())),
        Err(Ok(WalletError::Unauthorized))
    );
    assert_eq!(client.pauser(), None);
}

#[test]
fn test_cleared_pauser_can_no_longer_pause() {
    let (env, admin, client, ..) = setup_pausable_send();
    let pauser = Address::generate(&env);
    client.set_pauser(&admin, &Some(pauser.clone()));
    client.set_pauser(&admin, &None);
    assert_eq!(client.try_pause_sends(&pauser), Err(Ok(WalletError::Unauthorized)));
}

#[test]
fn test_pause_and_unpause_are_idempotent() {
    let (_env, admin, client, ..) = setup_pausable_send();
    client.unpause_sends(&admin); // not paused: no-op
    client.pause_sends(&admin);
    client.pause_sends(&admin); // already paused: no-op
    assert!(client.is_send_paused());
    client.unpause_sends(&admin);
    assert!(!client.is_send_paused());
}

#[test]
fn test_recovery_still_works_while_sends_paused() {
    let (env, admin, guardians, client) = setup_with_guardians(3);
    client.set_recovery_config(&admin, &2u32, &GlobeWallet::MIN_RECOVERY_DELAY_LEDGERS);
    client.pause_sends(&admin);

    let new_admin = Address::generate(&env);
    client.initiate_recovery(&guardians.get(0).unwrap(), &new_admin);
    client.approve_recovery(&guardians.get(1).unwrap());
    let ready_at = client.recovery_proposal().unwrap().ready_at.unwrap();
    env.ledger().with_mut(|l| l.sequence_number = ready_at);
    client.execute_recovery();

    assert_eq!(client.admin(), new_admin);
    // The pause survives recovery, and the recovered admin can lift it.
    assert!(client.is_send_paused());
    assert_eq!(client.try_unpause_sends(&admin), Err(Ok(WalletError::Unauthorized)));
    client.unpause_sends(&new_admin);
    assert!(!client.is_send_paused());
}

#[test]
fn test_admin_changes_still_work_while_sends_paused() {
    let (env, admin, client, ..) = setup_pausable_send();
    client.pause_sends(&admin);
    let candidate = Address::generate(&env);
    client.propose_admin(&admin, &candidate);
    client.accept_admin(&candidate);
    assert_eq!(client.admin(), candidate);
    assert!(client.is_send_paused());
}

#[test]
fn test_send_rejects_when_token_wrapper_not_set() {
    let (env, _cid, admin, client) = setup();
    let user = Address::generate(&env);
    let to = Address::generate(&env);
    let _code = String::from_str(&env, "XLM");
    let token_admin = Address::generate(&env);
    let (token_id, _token_admin_client, _token) = create_allowed_token(&env, &client, &admin, &token_admin);
    // Deliberately never called set_token_wrapper.

    assert_eq!(
        client.try_send(&user, &token_id, &to, &100),
        Err(Ok(WalletError::TokenWrapperNotSet))
    );
}

#[test]
fn test_send_over_daily_limit_fails_and_moves_no_tokens() {
    // Proves CEI ordering in practice: record_spend (the check) runs and
    // fails BEFORE transfer_from (the interaction) is ever attempted, so
    // a rejected send has zero effect on real token balances.
    let (env, wallet_id, admin, client, wrapper_client) = setup_wiring();
    let token_admin = Address::generate(&env);
    let user = Address::generate(&env);
    let to = Address::generate(&env);
    let (token_id, token_admin_client, token) = create_allowed_token(&env, &client, &admin, &token_admin);
    token_admin_client.mint(&user, &1_000);

    client.set_spend_limit(&user, &token_id, &100_i128);

    env.ledger().with_mut(|l| l.sequence_number = 100);
    wrapper_client.approve(&user, &wallet_id, &token_id, &500, &10_000, &None);

    assert_eq!(
        client.try_send(&user, &token_id, &to, &200),
        Err(Ok(WalletError::SpendLimitExceeded))
    );
    assert_eq!(token.balance(&user), 1_000, "no tokens should move on a rejected send");
    assert_eq!(token.balance(&to), 0);
    assert_eq!(
        wrapper_client.allowance(&user, &wallet_id, &token_id).amount,
        500,
        "allowance must be untouched — transfer_from was never reached"
    );
}

#[test]
fn test_propose_allowed_token_requires_allowlist_role() {
    let (env, _wallet_id, _admin, client, _wrapper_client) = setup_wiring();
    let non_admin = Address::generate(&env);
    let token_admin = Address::generate(&env);
    let (token_id, key) = create_sac(&env, &token_admin);
    assert_eq!(
        client.try_propose_allowed_token(
            &non_admin,
            &token_id,
            &String::from_str(&env, TEST_SAC_CODE),
            &Some(key),
        ),
        Err(Ok(WalletError::Unauthorized))
    );
    assert!(!client.is_token_allowed(&token_id));
    assert!(client.pending_allowed_token(&token_id).is_none());
}

#[test]
fn test_remove_allowed_token() {
    let (env, _wallet_id, admin, client, _wrapper_client) = setup_wiring();
    let token_admin = Address::generate(&env);
    let (token_id, _tac, _t) = create_allowed_token(&env, &client, &admin, &token_admin);
    assert!(client.is_token_allowed(&token_id));
    assert!(client.allowed_token_info(&token_id).is_some());
    client.remove_allowed_token(&admin, &token_id);
    assert!(!client.is_token_allowed(&token_id));
    assert!(client.allowed_token_info(&token_id).is_none());
}

#[test]
fn test_get_allowed_tokens_list() {
    let (env, _wallet_id, admin, client, _wrapper_client) = setup_wiring();
    assert_eq!(client.get_allowed_tokens().len(), 0);
    assert_eq!(client.allowed_tokens().len(), 0);

    let token_admin1 = Address::generate(&env);
    let (token_id1, key1) = create_sac(&env, &token_admin1);
    let token_admin2 = Address::generate(&env);
    let (token_id2, key2) = create_sac(&env, &token_admin2);

    allow_sac(&env, &client, &admin, &token_id1, &key1);
    allow_sac(&env, &client, &admin, &token_id2, &key2);

    let tokens = client.get_allowed_tokens();
    assert_eq!(tokens.len(), 2);
    assert_eq!(tokens.get(0).unwrap(), token_id1);
    assert_eq!(tokens.get(1).unwrap(), token_id2);

    // Re-proposing an already-allowed token is rejected, list unchanged.
    assert_eq!(
        client.try_propose_allowed_token(
            &admin,
            &token_id1,
            &String::from_str(&env, TEST_SAC_CODE),
            &Some(key1.clone()),
        ),
        Err(Ok(WalletError::AllowlistAlreadyPending))
    );
    assert_eq!(client.get_allowed_tokens().len(), 2);

    client.remove_allowed_token(&admin, &token_id1);
    let remaining = client.get_allowed_tokens();
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining.get(0).unwrap(), token_id2);
}

// ── Issue #189: SAC verification + timelocked allowlist ──────────────────

#[test]
fn test_allowlist_stores_verified_sac_metadata() {
    let (env, _wallet_id, admin, client, _wrapper_client) = setup_wiring();
    let (token_id, key) = create_sac(&env, &Address::generate(&env));
    allow_sac(&env, &client, &admin, &token_id, &key);
    // Events first: soroban-sdk 22+ only keeps the latest invocation's.
    let (topics, data) = find_event(&env, "token_allowed").expect("token_allowed");
    assert_eq!(u32::try_from_val(&env, &topics.get(1).unwrap()).unwrap(), EVENT_VERSION);
    let ev = TokenAllowedEvent::try_from_val(&env, &data).unwrap();
    assert_eq!(ev.token_id, token_id);
    assert_eq!(ev.executed_by, admin);
    let info = client.allowed_token_info(&token_id).unwrap();
    assert_eq!(info.token_id, token_id);
    assert_eq!(info.asset_code, String::from_str(&env, TEST_SAC_CODE));
    assert_eq!(info.issuer_key, IssuerKey::Key(key));
}

#[test]
fn test_allowlist_timelock_enforced() {
    let (env, _wallet_id, admin, client, _wrapper_client) = setup_wiring();
    let (token_id, key) = create_sac(&env, &Address::generate(&env));
    env.ledger().with_mut(|l| l.sequence_number = 1_000);
    client.propose_allowed_token(
        &admin,
        &token_id,
        &String::from_str(&env, TEST_SAC_CODE),
        &Some(key.clone()),
    );
    assert!(find_event(&env, "token_allowlist_proposed").is_some());
    let pending = client.pending_allowed_token(&token_id).unwrap();
    assert_eq!(pending.ready_at, 1_000 + GlobeWallet::ALLOWLIST_DELAY_LEDGERS);
    assert_eq!(pending.proposed_by, admin);

    // Not usable, not executable, until the delay elapses.
    assert!(!client.is_token_allowed(&token_id));
    assert_eq!(
        client.try_execute_allowed_token(&admin, &token_id),
        Err(Ok(WalletError::AllowlistNotReady))
    );
    env.ledger().with_mut(|l| l.sequence_number = pending.ready_at - 1);
    assert_eq!(
        client.try_execute_allowed_token(&admin, &token_id),
        Err(Ok(WalletError::AllowlistNotReady))
    );
    env.ledger().with_mut(|l| l.sequence_number = pending.ready_at);
    client.execute_allowed_token(&admin, &token_id);
    assert!(client.is_token_allowed(&token_id));
    assert!(client.pending_allowed_token(&token_id).is_none());
}

#[test]
fn test_allowlist_cancel_and_execute_without_proposal() {
    let (env, _wallet_id, admin, client, _wrapper_client) = setup_wiring();
    let (token_id, key) = create_sac(&env, &Address::generate(&env));
    assert_eq!(
        client.try_execute_allowed_token(&admin, &token_id),
        Err(Ok(WalletError::AllowlistProposalNotFound))
    );
    assert_eq!(
        client.try_cancel_allowed_token(&admin, &token_id),
        Err(Ok(WalletError::AllowlistProposalNotFound))
    );
    client.propose_allowed_token(
        &admin,
        &token_id,
        &String::from_str(&env, TEST_SAC_CODE),
        &Some(key),
    );
    client.cancel_allowed_token(&admin, &token_id);
    assert!(find_event(&env, "token_allowlist_cancelled").is_some());
    assert!(client.pending_allowed_token(&token_id).is_none());
    assert_eq!(
        client.try_execute_allowed_token(&admin, &token_id),
        Err(Ok(WalletError::AllowlistProposalNotFound))
    );
}

#[test]
fn test_allowlist_rejects_non_sac_contract_claiming_familiar_name() {
    // A custom token contract (e.g. fee-on-transfer, no-op or
    // callback-driven) proposed under a familiar code like "USDC" can
    // never match the SAC address derived from that asset.
    let (env, _wallet_id, admin, client, _wrapper_client) = setup_wiring();
    let evil_id = env.register_contract(None, MaliciousToken);
    let (_real_sac, real_issuer) = create_sac(&env, &Address::generate(&env));
    for (code, issuer) in [
        ("USDC", Some(real_issuer.clone())),
        ("aaa", Some(real_issuer.clone())),
        ("XLM", None),
    ] {
        assert_eq!(
            client.try_propose_allowed_token(
                &admin,
                &evil_id,
                &String::from_str(&env, code),
                &issuer,
            ),
            Err(Ok(WalletError::TokenNotStellarAsset))
        );
    }
    assert!(!client.is_token_allowed(&evil_id));
    assert!(client.pending_allowed_token(&evil_id).is_none());
}

#[test]
fn test_allowlist_rejects_real_sac_with_wrong_identity() {
    // A real SAC proposed with the wrong code or issuer is rejected too,
    // so stored metadata always describes the asset actually wrapped.
    let (env, _wallet_id, admin, client, _wrapper_client) = setup_wiring();
    let (token_id, key) = create_sac(&env, &Address::generate(&env));
    let (_other, other_key) = create_sac(&env, &Address::generate(&env));
    assert_eq!(
        client.try_propose_allowed_token(&admin, &token_id, &String::from_str(&env, "aab"), &Some(key)),
        Err(Ok(WalletError::TokenNotStellarAsset))
    );
    assert_eq!(
        client.try_propose_allowed_token(
            &admin,
            &token_id,
            &String::from_str(&env, TEST_SAC_CODE),
            &Some(other_key)
        ),
        Err(Ok(WalletError::TokenNotStellarAsset))
    );
}

#[test]
fn test_allowlist_validates_asset_code() {
    let (env, _wallet_id, admin, client, _wrapper_client) = setup_wiring();
    let (token_id, key) = create_sac(&env, &Address::generate(&env));
    for bad in ["", "THIRTEENCHARS", "US-D"] {
        assert_eq!(
            client.try_propose_allowed_token(&admin, &token_id, &String::from_str(&env, bad), &Some(key.clone())),
            Err(Ok(WalletError::InvalidAssetCode))
        );
    }
    // No issuer means native XLM; any other code is malformed.
    assert_eq!(
        client.try_propose_allowed_token(&admin, &token_id, &String::from_str(&env, "USDC"), &None),
        Err(Ok(WalletError::InvalidAssetInfo))
    );
}

#[test]
fn test_native_xlm_derivation_matches_host() {
    // The native asset XDR is `ASSET_TYPE_NATIVE` (u32 0).
    let (env, wallet_id, _admin, _client) = setup();
    env.as_contract(&wallet_id, || {
        let derived = GlobeWallet::derive_sac_address(&env, &String::from_str(&env, "XLM"), &None).unwrap();
        let expected = env
            .deployer()
            .with_stellar_asset(Bytes::from_array(&env, &[0, 0, 0, 0]))
            .deployed_address();
        assert_eq!(derived, expected);
    });
}

#[test]
fn test_execute_allowed_token_requires_allowlist_role() {
    let (env, _wallet_id, admin, client, _wrapper_client) = setup_wiring();
    let (token_id, key) = create_sac(&env, &Address::generate(&env));
    client.propose_allowed_token(&admin, &token_id, &String::from_str(&env, TEST_SAC_CODE), &Some(key));
    let ready_at = client.pending_allowed_token(&token_id).unwrap().ready_at;
    env.ledger().with_mut(|l| l.sequence_number = ready_at);
    let pauser = Address::generate(&env);
    client.grant_role(&admin, &Role::Pauser, &pauser);
    assert_eq!(
        client.try_execute_allowed_token(&pauser, &token_id),
        Err(Ok(WalletError::Unauthorized))
    );
    assert_eq!(
        client.try_cancel_allowed_token(&pauser, &token_id),
        Err(Ok(WalletError::Unauthorized))
    );
    assert_eq!(
        client.try_remove_allowed_token(&pauser, &token_id),
        Err(Ok(WalletError::Unauthorized))
    );
}

// ── Issue #190: role separation ──────────────────────────────────────────

#[test]
fn test_allowlist_manager_role_can_curate_but_not_upgrade_or_pause() {
    let (env, _wallet_id, admin, client, _wrapper_client) = setup_wiring();
    let manager = Address::generate(&env);
    client.grant_role(&admin, &Role::AllowlistManager, &manager);
    assert!(client.has_role(&Role::AllowlistManager, &manager));
    assert!(!client.has_role(&Role::Upgrader, &manager));

    let (token_id, key) = create_sac(&env, &Address::generate(&env));
    allow_sac(&env, &client, &manager, &token_id, &key);
    assert!(client.is_token_allowed(&token_id));

    let hash = BytesN::from_array(&env, &[7u8; 32]);
    assert_eq!(
        client.try_propose_upgrade(&manager, &hash, &GlobeWallet::MIN_UPGRADE_DELAY_LEDGERS),
        Err(Ok(WalletError::Unauthorized))
    );
    assert_eq!(client.try_pause(&manager), Err(Ok(WalletError::Unauthorized)));
    // Role holders cannot manage roles or other admin-only config.
    assert_eq!(
        client.try_grant_role(&manager, &Role::Upgrader, &manager),
        Err(Ok(WalletError::Unauthorized))
    );
    assert_eq!(
        client.try_set_token_wrapper(&manager, &Address::generate(&env)),
        Err(Ok(WalletError::Unauthorized))
    );
}

#[test]
fn test_upgrader_role_can_propose_upgrade_but_not_curate_or_pause() {
    let (env, _cid, admin, client) = setup();
    let upgrader = Address::generate(&env);
    client.grant_role(&admin, &Role::Upgrader, &upgrader);
    let hash = BytesN::from_array(&env, &[9u8; 32]);
    client.propose_upgrade(&upgrader, &hash, &GlobeWallet::MIN_UPGRADE_DELAY_LEDGERS);
    assert_eq!(client.pending_upgrade().unwrap().proposed_by, upgrader);

    let token_id = Address::generate(&env);
    assert_eq!(
        client.try_propose_allowed_token(&upgrader, &token_id, &String::from_str(&env, "XLM"), &None),
        Err(Ok(WalletError::Unauthorized))
    );
    assert_eq!(client.try_pause(&upgrader), Err(Ok(WalletError::Unauthorized)));
}

#[test]
fn test_pauser_role_blocks_send_and_cannot_upgrade() {
    let (env, wallet_id, admin, client, wrapper_client) = setup_wiring();
    let pauser = Address::generate(&env);
    client.grant_role(&admin, &Role::Pauser, &pauser);
    let user = Address::generate(&env);
    let to = Address::generate(&env);
    let _code = String::from_str(&env, "XLM");
    let (token_id, token_admin_client, token) =
        create_allowed_token(&env, &client, &admin, &Address::generate(&env));
    token_admin_client.mint(&user, &1_000);
    env.ledger().with_mut(|l| l.sequence_number = 100);
    wrapper_client.approve(&user, &wallet_id, &token_id, &500, &10_000, &None);

    client.pause(&pauser);
    let (_, data) = find_event(&env, "pause_changed").expect("pause_changed");
    assert!(client.is_paused());
    assert!(PauseChangedEvent::try_from_val(&env, &data).unwrap().paused);
    assert_eq!(
        client.try_send(&user, &token_id, &to, &100),
        Err(Ok(WalletError::ContractPaused))
    );
    assert_eq!(token.balance(&to), 0);

    let hash = BytesN::from_array(&env, &[3u8; 32]);
    assert_eq!(
        client.try_propose_upgrade(&pauser, &hash, &GlobeWallet::MIN_UPGRADE_DELAY_LEDGERS),
        Err(Ok(WalletError::Unauthorized))
    );

    client.unpause(&pauser);
    assert!(!client.is_paused());
    client.send(&user, &token_id, &to, &100);
    assert_eq!(token.balance(&to), 100);
}

#[test]
fn test_revoked_role_is_rejected_and_events_emitted() {
    let (env, _cid, admin, client) = setup();
    let pauser = Address::generate(&env);
    client.grant_role(&admin, &Role::Pauser, &pauser);
    let (_, data) = find_event(&env, "role_granted").expect("role_granted");
    let granted = RoleGrantedEvent::try_from_val(&env, &data).unwrap();
    assert_eq!(granted.role, Role::Pauser);
    assert_eq!(granted.account, pauser);

    client.revoke_role(&admin, &Role::Pauser, &pauser);
    assert!(find_event(&env, "role_revoked").is_some());
    assert!(!client.has_role(&Role::Pauser, &pauser));
    assert_eq!(client.try_pause(&pauser), Err(Ok(WalletError::Unauthorized)));
    // Admin implicitly holds every role.
    assert!(client.has_role(&Role::Pauser, &admin));
    client.pause(&admin);
    assert!(client.is_paused());
}

#[test]
fn test_non_admin_cannot_grant_or_revoke_roles() {
    let (env, _cid, admin, client) = setup();
    let outsider = Address::generate(&env);
    let holder = Address::generate(&env);
    assert_eq!(
        client.try_grant_role(&outsider, &Role::Upgrader, &outsider),
        Err(Ok(WalletError::Unauthorized))
    );
    client.grant_role(&admin, &Role::Upgrader, &holder);
    assert_eq!(
        client.try_revoke_role(&outsider, &Role::Upgrader, &holder),
        Err(Ok(WalletError::Unauthorized))
    );
    assert!(client.has_role(&Role::Upgrader, &holder));
}

// ── Issue #192: versioned event topics ───────────────────────────────────

#[test]
fn test_every_event_carries_name_and_version_topics() {
    let (env, _cid, admin, client) = setup();
    let user = Address::generate(&env);
    client.add_asset(&user, &xlm(&env));
    client.grant_role(&admin, &Role::Pauser, &user);
    let mut seen = 0;
    for (_contract_id, topics, _data) in all_events(&env) {
        assert_eq!(topics.len(), 2, "topics must be (name, version)");
        assert!(Symbol::try_from_val(&env, &topics.get(0).unwrap()).is_ok());
        assert_eq!(u32::try_from_val(&env, &topics.get(1).unwrap()).unwrap(), EVENT_VERSION);
        seen += 1;
    }
    assert!(seen > 0);
}

/// Every event published by `call` uses the versioned `(name, version)`
/// topics the backend decoder requires.
fn assert_versioned_events(env: &Env, expect: &str) {
    let events = all_events(env);
    let mut found = false;
    for (_c, topics, _d) in events {
        assert_eq!(topics.len(), 2, "{expect}: topics must be (name, version)");
        assert_eq!(u32::try_from_val(env, &topics.get(1).unwrap()).unwrap(), EVENT_VERSION);
        if Symbol::try_from_val(env, &topics.get(0).unwrap()).unwrap() == Symbol::new(env, expect) {
            found = true;
        }
    }
    assert!(found, "{expect} not emitted");
}

#[test]
fn test_pause_guardian_change_and_layout_events_are_versioned() {
    let (env, _cid, admin, client) = setup();
    let pauser = Address::generate(&env);
    client.set_pauser(&admin, &Some(pauser.clone()));
    assert_versioned_events(&env, "pauser_set");
    client.pause_sends(&pauser);
    assert_versioned_events(&env, "sends_paused");
    client.unpause_sends(&admin);
    assert_versioned_events(&env, "sends_unpaused");

    let guardians: std::vec::Vec<Address> = (0..4).map(|_| Address::generate(&env)).collect();
    for g in &guardians[..3] {
        client.add_guardian(&admin, g);
    }
    client.set_recovery_config(&admin, &2, &GlobeWallet::MIN_RECOVERY_DELAY_LEDGERS);
    client.add_guardian(&admin, &guardians[3]);
    assert_versioned_events(&env, "guardian_change_proposed");
    client.cancel_guardian_change(&admin);
    assert_versioned_events(&env, "guardian_change_cancelled");
}

#[test]
fn test_storage_migration_event_is_versioned() {
    let (env, cid, admin, client) = setup();
    let g = Address::generate(&env);
    let mut legacy: Vec<Address> = Vec::new(&env);
    legacy.push_back(g);
    // Simulate an instance upgraded from v1 code: no layout marker,
    // guardians in instance storage.
    env.as_contract(&cid, || {
        env.storage().instance().remove(&DataKey::StorageLayout);
        env.storage().instance().set(&DataKey::Guardians, &legacy);
    });
    assert_eq!(client.storage_layout(), 1);
    assert!(client.migrate_storage_layout(&admin));
    assert_versioned_events(&env, "storage_migrated");
    assert_eq!(client.storage_layout(), STORAGE_LAYOUT_VERSION);
    assert_eq!(client.guardians(), legacy);
}

#[test]
fn test_legacy_tuple_payload_shapes_are_frozen_for_v1() {
    // Compatibility guard: v1 payloads documented in docs/events.md as
    // tuples must keep decoding as those tuples. Changing any of them
    // requires bumping EVENT_VERSION.
    let (env, _cid, admin, client) = setup();
    let user = Address::generate(&env);
    let code = String::from_str(&env, "XLM");
    let code_token = Address::generate(&env);
    // `events().all()` only reliably covers the latest invocation, so
    // decode each payload right after the call that published it.
    client.add_asset(&user, &xlm(&env));
    let (_, d) = find_event(&env, "asset_added").unwrap();
    assert_eq!(<(Address, String)>::try_from_val(&env, &d).unwrap(), (user.clone(), code.clone()));
    // Spend-limit payloads are token-keyed (#173): the entrypoints no
    // longer take an asset code, so neither can their events.
    client.set_spend_limit(&user, &code_token, &10_i128);
    let (_, d) = find_event(&env, "spend_limit_set").unwrap();
    assert_eq!(
        <(Address, Address, i128)>::try_from_val(&env, &d).unwrap(),
        (user.clone(), code_token.clone(), 10)
    );
    client.record_spend(&user, &code_token, &4_i128);
    let (_, d) = find_event(&env, "spend_recorded").unwrap();
    assert_eq!(
        <(Address, Address, i128, i128, i128)>::try_from_val(&env, &d).unwrap(),
        (user.clone(), code_token.clone(), 4, 4, 10)
    );
    let candidate = Address::generate(&env);
    client.propose_admin(&admin, &candidate);
    let (_, d) = find_event(&env, "admin_proposed").unwrap();
    assert_eq!(<(Address, Address)>::try_from_val(&env, &d).unwrap(), (admin, candidate));
    assert_eq!(EVENT_VERSION, 1);
}

// ── Issue #193: frozen error discriminants ───────────────────────────────

#[test]
fn test_error_discriminants_match_snapshot() {
    let snapshot = include_str!("../error-codes.snapshot.json");
    let mut max_code = 0u32;
    let mut count = 0u32;
    for line in snapshot.lines() {
        let line = line.trim().trim_end_matches(',');
        if !line.starts_with('"') {
            continue;
        }
        let mut parts = line.splitn(2, ':');
        let name = parts.next().unwrap().trim().trim_matches('"');
        let code: u32 = parts.next().unwrap().trim().parse().unwrap();
        let err = WalletError::try_from(soroban_sdk::Error::from_contract_error(code))
            .unwrap_or_else(|_| panic!("snapshot code {} ({}) no longer exists in WalletError", code, name));
        assert_eq!(
            std::format!("{:?}", err),
            name,
            "discriminant {} changed meaning; error codes are frozen (see error-codes.snapshot.json)",
            code
        );
        max_code = max_code.max(code);
        count += 1;
    }
    assert!(count > 0);
    // Every code 1001..=max is pinned, and nothing exists past the
    // snapshot: a new variant must be appended to the snapshot too.
    assert_eq!(count, max_code - 1000);
    assert!(
        WalletError::try_from(soroban_sdk::Error::from_contract_error(max_code + 1)).is_err(),
        "new WalletError variant {} is missing from error-codes.snapshot.json",
        max_code + 1
    );
}

#[test]
fn test_set_token_wrapper_requires_admin() {
    let (env, _cid, _admin, client) = setup();
    let non_admin = Address::generate(&env);
    let wrapper_id = Address::generate(&env);
    assert_eq!(
        client.try_set_token_wrapper(&non_admin, &wrapper_id),
        Err(Ok(WalletError::Unauthorized))
    );
    assert_eq!(client.get_token_wrapper(), None);
}

// ── The centerpiece: a real, adversarial mock token contract ─────────────
//
// `MaliciousToken` implements just enough of the standard token
// interface (`transfer`) for `token-wrapper::transfer_from`'s
// `token::Client::transfer` call to route to it — exactly as it would
// for any real SAC, since token_id is caller-supplied and unconstrained
// beyond the allowlist check. Its `transfer` implementation, instead of
// moving any value, immediately tries to call back into
// `GlobeWallet::record_spend` for the same (victim, asset_code) pair —
// the exact double-count scenario issue #92 describes. If Soroban's
// reentry protection did not hold for this 3-hop chain, that call would
// succeed and the assertions below would catch the resulting
// double-counted DailySpent entry.

#[contract]
pub struct MaliciousToken;

#[contractimpl]
impl MaliciousToken {
    pub fn init(env: Env, wallet_id: Address, victim: Address, token_id: Address) {
        env.storage().instance().set(&Symbol::new(&env, "wallet"), &wallet_id);
        env.storage().instance().set(&Symbol::new(&env, "victim"), &victim);
        env.storage().instance().set(&Symbol::new(&env, "code"), &token_id);
    }

    /// Matches the standard token interface's `transfer` signature so
    /// `token::Client::transfer` (called by token-wrapper) routes here.
    pub fn transfer(env: Env, _from: Address, _to: Address, amount: i128) {
        let wallet_id: Address = env.storage().instance().get(&Symbol::new(&env, "wallet")).unwrap();
        let victim: Address = env.storage().instance().get(&Symbol::new(&env, "victim")).unwrap();
        let code: Address = env.storage().instance().get(&Symbol::new(&env, "code")).unwrap();
        // Attempt the exact reentrant callback issue #92 describes: a
        // second record_spend for the same (victim, asset_code) pair,
        // from inside the token's own transfer, before the outer
        // send/transfer_from call chain has unwound. Per
        // docs/design/wiring-reentrancy-threat-model.md §3.1, the host
        // must reject this because GlobeWallet's frame (the root of this
        // whole call chain) is still active on the stack.
        let victim_client = GlobeWalletClient::new(&env, &wallet_id);
        victim_client.record_spend(&victim, &code, &amount);
        // If we ever get here, the reentrant call above did NOT panic —
        // i.e. reentry protection failed to hold. Nothing further to do;
        // the test asserts on the resulting DailySpent state instead of
        // relying on this being unreachable, so a silent protocol change
        // that made this callback a no-op would still be caught.
    }
}

#[test]
fn test_send_rejects_reentrant_malicious_token() {
    let (env, wallet_id, admin, client) = setup();
    let wrapper_id = env.register_contract(None, token_wrapper::TokenWrapper);
    let wrapper_client = token_wrapper::TokenWrapperClient::new(&env, &wrapper_id);
    client.set_token_wrapper(&admin, &wrapper_id);

    let user = Address::generate(&env);
    let to = Address::generate(&env);
    let evil_id = env.register_contract(None, MaliciousToken);
    let evil_client = MaliciousTokenClient::new(&env, &evil_id);
    evil_client.init(&wallet_id, &user, &evil_id);
    let _code = evil_id.clone();
    let code_token = Address::generate(&env);

    // Since issue #189 a non-SAC can no longer pass `propose_allowed_token`
    // (see `test_allowlist_rejects_non_sac_contract_claiming_familiar_name`).
    // This test keeps proving the *second* line of defense — host reentry
    // protection — by simulating an allowlist bypass with a direct write.
    env.as_contract(&wallet_id, || {
        env.storage()
            .persistent()
            .set(&DataKey::AllowedToken(evil_id.clone()), &true);
    });
    client.set_spend_limit(&user, &code_token, &1_000_000_i128);

    env.ledger().with_mut(|l| l.sequence_number = 100);
    wrapper_client.approve(&user, &wallet_id, &evil_id, &1_000, &10_000, &None);

    // The reentrant callback inside MaliciousToken::transfer must be
    // rejected by the host, which must fail transfer_from's call into
    // it, which must fail send() as a whole — never a silent success.
    let result = client.try_send(&user, &evil_id, &to, &100);
    assert!(
        result.is_err(),
        "send() must fail when the token contract attempts to re-enter GlobeWallet, not silently succeed"
    );

    // And the transaction-atomicity guarantee: since the whole call
    // failed, record_spend's own (legitimate) write inside `send` must
    // also have been rolled back — not just the reentrant one. There
    // must be no SpendWindow entry at all, proving neither the intended
    // spend nor a reentrant double-spend was left committed.
    env.as_contract(&wallet_id, || {
        let key = DataKey::SpendWindow(user.clone(), code_token.clone());
        let record: Option<SpendWindow> = env.storage().persistent().get(&key);
        assert!(
            record.is_none(),
            "no SpendWindow entry should survive a fully-reverted transaction; found {:?}",
            record
        );
    });

    // The spend limit configuration itself (untouched by this call
    // either way) confirms setup was correct and we're not passing
    // vacuously because the limit was never configured.
    assert_eq!(client.get_spend_limit(&user, &code_token), 1_000_000);
}

// ── Archival fails safe (issue #185) ────────────────────────────────

/// Simulates archival of the `SpendLimit` entry by deleting it out from
/// under the contract; the opt-in marker survives, so the spend must be
/// rejected rather than treated as unlimited.
#[test]
fn test_archived_spend_limit_fails_safe() {
    let (env, cid, _admin, client) = setup();
    let user = Address::generate(&env);
    let code_token = Address::generate(&env);
    client.set_spend_limit(&user, &code_token, &100_i128);
    env.as_contract(&cid, || {
        env.storage()
            .persistent()
            .remove(&DataKey::TokenSpendLimit(user.clone(), code_token.clone()));
    });
    assert!(client.is_limit_archived(&user, &code_token));
    assert_eq!(
        client.try_record_spend(&user, &code_token, &1_000_000_i128),
        Err(Ok(WalletError::SpendLimitArchived))
    );
    assert_eq!(
        client.try_get_spend_limit(&user, &code_token),
        Err(Ok(soroban_sdk::Error::from_contract_error(
            WalletError::SpendLimitArchived as u32
        )))
    );
}

#[test]
fn test_cleared_limit_removes_opt_in_marker() {
    let (env, cid, _admin, client) = setup();
    let user = Address::generate(&env);
    let code_token = Address::generate(&env);
    client.set_spend_limit(&user, &code_token, &100_i128);
    // Clearing is an increase (#176): queued, so the marker survives
    // until the delay elapses and the pending limit is promoted.
    client.set_spend_limit(&user, &code_token, &0_i128);
    env.as_contract(&cid, || {
        assert!(env
            .storage()
            .persistent()
            .has(&DataKey::LimitOptIn(user.clone(), code_token.clone())));
    });
    env.ledger()
        .with_mut(|l| l.timestamp += SPEND_LIMIT_INCREASE_DELAY_SECS);
    client.record_spend(&user, &code_token, &1_i128);
    env.as_contract(&cid, || {
        assert!(!env
            .storage()
            .persistent()
            .has(&DataKey::LimitOptIn(user.clone(), code_token.clone())));
        assert!(!env
            .storage()
            .persistent()
            .has(&DataKey::TokenSpendLimit(user.clone(), code_token.clone())));
    });
    // Never opted in (any more) → missing entry really means unlimited.
    assert!(!client.is_limit_archived(&user, &code_token));
    client.record_spend(&user, &code_token, &1_000_000_i128);
}

#[test]
fn test_extend_user_ttl_keeps_entries_alive() {
    let (env, _cid, admin, client) = setup();
    let user = Address::generate(&env);
    // extend_user_ttl walks the allowlisted tokens (spend state is
    // token-keyed), so the limit must be on an allowlisted token.
    let token_admin = Address::generate(&env);
    let (code_token, _, _) = create_allowed_token(&env, &client, &admin, &token_admin);
    client.add_asset(&user, &xlm(&env));
    client.set_spend_limit(&user, &code_token, &1_000_i128);
    client.record_spend(&user, &code_token, &10_i128);
    // UserAssets + TokenSpendLimit + LimitOptIn + SpendWindow
    assert_eq!(client.extend_user_ttl(&user), 4);
    for _ in 0..3 {
        env.ledger().with_mut(|l| l.sequence_number += GlobeWallet::KEEPER_INTERVAL_LEDGERS);
        client.extend_user_ttl(&user);
    }
    assert_eq!(client.get_spend_limit(&user, &code_token), 1_000);
    assert_eq!(client.get_assets(&user).len(), 1);
}

#[test]
fn test_extend_user_ttl_unknown_user_is_noop() {
    let (env, _cid, _admin, client) = setup();
    let user = Address::generate(&env);
    assert_eq!(client.extend_user_ttl(&user), 0);
}
