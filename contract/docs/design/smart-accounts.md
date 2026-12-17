# Per-user smart wallets and session keys (issues #180, #182)

## Why

`globe-wallet` is one shared contract with one `Admin`. Guardians rotate that
admin. End users are plain `G...` addresses with spend-limit *bookkeeping*,
so a user who loses a key cannot recover, and limits are only advisory.
Recovery and limits only protect a user when the user's address is a
contract whose `__check_auth` the wallet controls.

## Contracts

* **`contracts/smart-account`**: Soroban custom account, one per user.
  * Signers: ed25519 keys, M-of-N `threshold`, verified with the host
    `ed25519_verify`. Signatures must be sorted by key with no duplicates.
  * Spend policy *inside* `__check_auth`: every `transfer` / `approve` /
    `burn` context on a token where `from == account` counts against that
    token's daily cap (UTC day). Tightening a cap is immediate. Raising or
    removing one is queued for `LIMIT_INCREASE_DELAY` (24 h), so a stolen key
    cannot lift the cap and drain the wallet in one transaction.
  * Recovery: guardians (any address, including other smart accounts) run
    `initiate_recovery` → `approve_recovery` → wait `delay_seconds` (≥ 24 h) →
    `execute_recovery` (anyone). That replaces **all** signers with the new
    key, resets threshold to 1 and revokes every session key. The account
    can `cancel_recovery` while it still holds a key.
  * Session keys (#182): `SessionKey { public_key, allowed_contracts,
    allowed_fns, token_caps, expires_at }`. In `__check_auth` a session
    signature must be the only signature. Every context must be a contract
    call, never the account itself, inside the allow-lists. Each token
    movement must fit the key's lifetime cap (`SessionSpent`). Tokens not in
    `token_caps` cannot be moved. The account daily cap still applies on
    top. Expiry is at most 30 days. `revoke_session_key` / `session_keys` /
    `session_spent` cover revocation and listing.
  * Upgrade policy per wallet: `upgrade(hash)` needs account auth and, for
    factory-deployed accounts, `factory.is_wasm_approved(hash)`.
* **`contracts/account-factory`**: `create_account(user_id, signer)`
  deploys at `deployed_address(salt = sha256(user_id))` and calls `init` in
  the same transaction, so `init` cannot be front-run. It is admin-gated,
  otherwise anyone could squat a victim's deterministic address.
  `account_address(user_id)` predicts the address. It also holds the
  approved-WASM list.
* **`globe-wallet`** keeps the shared allowlist/config role (allowed tokens,
  token-wrapper, asset metadata). Its admin recovery is unchanged.

## Policy model (#373)

### Auth flow

Soroban calls `__check_auth(payload, signatures, contexts)` once per
authorization tree that names the account. It runs in this order and stops
at the first error:

1. **Pick the mode** from the *first* signature's public key. If a
   `Session(public_key)` record exists the call is in session-key mode,
   otherwise in root-signer mode.
2. **Session-key mode**: exactly one signature (`SessionMixedSignatures`),
   `now < expires_at` (`SessionExpired`), ed25519 signature valid (host
   traps otherwise), then every context must pass the session scope:
   * must be a contract call, never the account itself (`SessionScopeViolation`);
   * contract in `allowed_contracts` unless that list is empty (= any);
   * function in `allowed_fns` unless that list is empty (= any);
   * a SEP-41 spend (below) of a token missing from `token_caps`, or one that
     would push `SessionSpent(key, token)` over its cap, fails with
     `SessionCapExceeded`. The cap is a **lifetime** cap for the key.
3. **Root-signer mode**: signatures sorted strictly ascending by key
   (`BadSignatureOrder`, which also rejects duplicates), every key a current
   signer (`UnknownSigner`), each signature valid, and at least `threshold`
   signatures (`ThresholdNotMet`).
4. **Spend policy (both modes)**: every context that is a SEP-41
   `transfer(from, ..)`, `approve(from, ..)` or `burn(from, ..)` with
   `from == account` is a spend. Negative amounts fail (`InvalidAmount`).
   All spends of a token in one payload are added together and checked
   against that token's daily cap (`SpendLimitExceeded`); no cap (0) means
   unmetered. A matured pending cap increase is applied first.

### Policies and combinations

| Signer | Policy | Behaviour | Test (`smart-account/src/test.rs`) |
|---|---|---|---|
| root 1-of-1 | no cap | any amount, nothing recorded | `policy_root_no_limit_is_unmetered` |
| root | daily cap, transfer | capped per UTC day, resets next day | `daily_limit_enforced_in_check_auth` |
| root | daily cap, approve / burn | count like transfers | `policy_root_approve_and_burn_count_against_daily_limit` |
| root | daily cap, many contexts | summed within one payload | `policy_root_contexts_in_one_payload_are_summed` |
| root | caps on two tokens | independent per token | `policy_root_limits_are_per_token` |
| root | transfer *to* the account | not a spend | `transfer_from_someone_else_is_not_counted` |
| root | negative amount | rejected | `policy_root_negative_spend_amount_rejected` |
| root | raise cap | timelocked 24 h; lowering immediate | `raising_limit_is_timelocked` |
| root M-of-N | threshold | fewer than M rejected | `multisig_threshold_enforced` |
| root M-of-N | signature order | unsorted / duplicate rejected | `policy_multisig_signatures_sorted_and_unique` |
| root M-of-N | daily cap | multisig does not bypass the cap | `policy_multisig_still_bound_by_daily_limit` |
| root | unknown / forged / no signature | rejected | `unknown_signer_rejected`, `forged_signature_rejected`, `empty_signatures_rejected` |
| session | in scope, under cap | allowed, lifetime spend recorded | `session_key_within_scope_authorizes` |
| session | over lifetime cap | rejected, also on later days | `session_key_over_cap_rejected`, `policy_session_cap_is_lifetime_not_daily` |
| session | token not in `token_caps` | cannot move it | `policy_session_uncapped_token_cannot_move` |
| session | contract / fn outside allow-list | rejected | `session_key_non_allowed_contract_rejected`, `session_key_non_allowed_function_rejected` |
| session | empty allow-lists | any contract/fn except the account | `policy_session_wildcard_scope_any_contract_but_account`, `session_key_cannot_manage_account` |
| session | mixed with root signature | rejected | `policy_session_signature_must_be_alone` |
| session | expired / revoked | rejected / treated as unknown signer | `session_key_expired_rejected`, `revoked_session_key_falls_back_to_unknown_signer` |
| session + daily cap | both apply | account cap still enforced | `session_key_still_bound_by_daily_limit` |
| guardians | recovery | replaces signers, threshold 1, revokes sessions | `lost_key_recovered_by_guardians`, `recovery_revokes_sessions` |

### Resource budget

`check_auth_resource_budget` measures `__check_auth` with the host budget
for the heaviest shapes: root 1-of-1 with one transfer, root 3-of-3 with
four capped transfers, and a wildcard session key with four capped
transfers. It asserts each stays under **10% of the 100M-instruction
per-transaction CPU limit**, and prints the measured CPU/memory
(`cargo test -p smart-account check_auth_resource_budget -- --nocapture`).
Cost grows linearly with signature count (one `ed25519_verify` each,
bounded by `MAX_SIGNERS` = 10) and with metered contexts (one cap
read/write each). Session keys add one `SessionSpent` read/write per spend.

## Threat model

| Threat | Mitigation |
|---|---|
| Root key stolen | daily caps in `__check_auth`; raising caps is timelocked; guardians recover |
| Root key lost | guardian M-of-N + timelock replaces signers |
| Malicious guardians | timelock ≥ 24 h, account can cancel; guardian removal drops their approval |
| Session key stolen | scoped contracts/fns, lifetime caps, expiry ≤ 30 d, revocable, cannot touch the account |
| Signature replay / duplicate signer | host-provided payload includes nonce; sorted unique signatures |
| Address squatting | factory creation admin-gated; deterministic salt |
| Malicious upgrade | upgrade needs account auth + factory approval |

## Failure modes

* Unrecognised token interfaces (non-SEP-41 spend functions) are not
  metered by caps. Session keys can still be blocked from them with
  `allowed_fns`.
* Caps are per token contract, in the token's smallest unit.
* If every guardian is lost as well as every key, funds are unrecoverable.

## Migration for existing users

1. Backend computes `account_address(user_id)` and calls `create_account`
   with the user's current ed25519 key as root signer.
2. Per tracked asset: copy the user's `globe-wallet` `SpendLimit(user, code)`
   to `smart-account.set_spend_limit(token, limit)`. A first limit is
   immediate. Then transfer the balances to the new address.
3. Guardians are invited to the account (`add_guardian`) and
   `set_recovery_config` is set. `globe-wallet` per-user entries can then
   be removed with `remove_asset`.

## Backend

Deferred to a follow-up PR. That PR adds a backend helper to predict
`account_address`, validate and encode session-key records, and sign Soroban
auth entries for contract-account credentials, plus the matching
`packages/sdk` validators and OpenAPI routes.

## Deferred (tracked follow-ups)

* Passkey (secp256r1 / WebAuthn) signers. The data model is ready
  (`Signature` can gain a variant), but WebAuthn client-data parsing is
  out of scope here.
* Backend/SDK support and HTTP routes for creating accounts and session
  keys. These need a factory deployment and config.
* Local-quickstart end-to-end run. The unit tests cover the same flow
  (create, set limit, lose key, recover, send within limit).
