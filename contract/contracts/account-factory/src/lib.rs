#![no_std]

//! # account-factory
//!
//! Deploys one `smart-account` per user at a deterministic address
//! (issue #180). Salt = `sha256(user_id)`, so the backend can compute a
//! user's wallet address before it exists (see
//! `backend/src/services/contracts/smartAccount.ts`).
//!
//! Creation is admin-gated: if anyone could deploy for any `user_id`, a
//! squatter could claim a victim's deterministic address with their own
//! signer. The factory also owns the per-wallet upgrade policy: an account
//! deployed here only accepts WASM hashes listed by `is_wasm_approved`, and
//! the factory itself refuses to deploy a WASM whose approval was revoked.
//!
//! The admin and initial account WASM are bound in `__constructor` (issue
//! #364), atomically with deployment: there is no public `initialize` that a
//! third party could front-run between deploy and setup.

use smart_account::SmartAccountClient;
use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, Address, Bytes, BytesN, Env, Symbol,
};

#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub enum DataKey {
    Admin,
    /// WASM hash new accounts are deployed from.
    AccountWasm,
    /// Persistent: WASM hashes accounts may upgrade to.
    ApprovedWasm(BytesN<32>),
    /// Persistent: deployed account per salt.
    Account(BytesN<32>),
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum FactoryError {
    AlreadyInitialized = 1,
    NotInitialized = 2,
    Unauthorized = 3,
    AccountExists = 4,
    EmptyUserId = 5,
    /// The configured account WASM is not (or no longer) approved.
    WasmNotApproved = 6,
}

const LEDGERS_PER_DAY: u32 = 17_280;
const TTL_THRESHOLD: u32 = LEDGERS_PER_DAY * 7;
const TTL_EXTEND_TO: u32 = LEDGERS_PER_DAY * 30;

#[contract]
pub struct AccountFactory;

#[contractimpl]
impl AccountFactory {
    /// Bind the admin and the initial account WASM at deploy time (#364).
    ///
    /// Soroban runs `__constructor` exactly once, in the same transaction
    /// that creates the contract, so nobody can claim the admin role in a
    /// window between deployment and initialisation.
    pub fn __constructor(env: Env, admin: Address, account_wasm: BytesN<32>) {
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage().instance().set(&DataKey::AccountWasm, &account_wasm);
        Self::set_approved(&env, &account_wasm, true);
        Self::bump(&env);
        env.events()
            .publish((Symbol::new(&env, "factory_initialized"),), (admin, account_wasm));
    }

    pub fn admin(env: Env) -> Result<Address, FactoryError> {
        env.storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(FactoryError::NotInitialized)
    }

    /// Salt for a user id: `sha256(user_id)`.
    pub fn salt(env: Env, user_id: Bytes) -> BytesN<32> {
        env.crypto().sha256(&user_id).to_bytes()
    }

    /// Deterministic address of `user_id`'s account (deployed or not).
    pub fn account_address(env: Env, user_id: Bytes) -> Address {
        let salt = Self::salt(env.clone(), user_id);
        env.deployer().with_current_contract(salt).deployed_address()
    }

    /// Deploy and initialise `user_id`'s account with one root signer.
    pub fn create_account(env: Env, user_id: Bytes, signer: BytesN<32>) -> Result<Address, FactoryError> {
        let admin = Self::admin(env.clone())?;
        admin.require_auth();
        if user_id.is_empty() {
            return Err(FactoryError::EmptyUserId);
        }
        let salt = Self::salt(env.clone(), user_id);
        let key = DataKey::Account(salt.clone());
        if env.storage().persistent().has(&key) {
            return Err(FactoryError::AccountExists);
        }
        let wasm: BytesN<32> = env
            .storage()
            .instance()
            .get(&DataKey::AccountWasm)
            .ok_or(FactoryError::NotInitialized)?;
        if !Self::is_wasm_approved(env.clone(), wasm.clone()) {
            return Err(FactoryError::WasmNotApproved);
        }
        let address = env.deployer().with_current_contract(salt).deploy(wasm);
        SmartAccountClient::new(&env, &address).init(&signer, &Some(env.current_contract_address()));
        env.storage().persistent().set(&key, &address);
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        Self::bump(&env);
        env.events()
            .publish((Symbol::new(&env, "account_created"),), (address.clone(), signer));
        Ok(address)
    }

    /// Change the WASM new accounts are deployed from (also approves it).
    pub fn set_account_wasm(env: Env, wasm: BytesN<32>) -> Result<(), FactoryError> {
        Self::require_admin(&env)?;
        env.storage().instance().set(&DataKey::AccountWasm, &wasm);
        Self::set_approved(&env, &wasm, true);
        env.events()
            .publish((Symbol::new(&env, "account_wasm_set"),), wasm);
        Ok(())
    }

    pub fn approve_wasm(env: Env, wasm: BytesN<32>) -> Result<(), FactoryError> {
        Self::require_admin(&env)?;
        Self::set_approved(&env, &wasm, true);
        env.events().publish((Symbol::new(&env, "wasm_approved"),), wasm);
        Ok(())
    }

    pub fn revoke_wasm(env: Env, wasm: BytesN<32>) -> Result<(), FactoryError> {
        Self::require_admin(&env)?;
        Self::set_approved(&env, &wasm, false);
        env.events().publish((Symbol::new(&env, "wasm_revoked"),), wasm);
        Ok(())
    }

    pub fn is_wasm_approved(env: Env, wasm: BytesN<32>) -> bool {
        env.storage().persistent().has(&DataKey::ApprovedWasm(wasm))
    }

    fn require_admin(env: &Env) -> Result<(), FactoryError> {
        let admin = Self::admin(env.clone())?;
        admin.require_auth();
        Ok(())
    }

    fn set_approved(env: &Env, wasm: &BytesN<32>, approved: bool) {
        let key = DataKey::ApprovedWasm(wasm.clone());
        if approved {
            env.storage().persistent().set(&key, &true);
            env.storage()
                .persistent()
                .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        } else {
            env.storage().persistent().remove(&key);
        }
    }

    fn bump(env: &Env) {
        env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::{
        testutils::{Address as _, Ledger as _},
        Bytes, BytesN, Env, IntoVal, Val, Vec,
    };

    fn wasm(env: &Env, b: u8) -> BytesN<32> {
        BytesN::from_array(env, &[b; 32])
    }

    fn setup() -> (Env, Address, AccountFactoryClient<'static>) {
        let env = Env::default();
        env.mock_all_auths();
        let admin = Address::generate(&env);
        let id = env.register(AccountFactory, (admin.clone(), wasm(&env, 1)));
        let client = AccountFactoryClient::new(&env, &id);
        (env, admin, client)
    }

    #[test]
    fn constructor_binds_admin_atomically_with_deploy() {
        let (env, admin, client) = setup();
        assert_eq!(client.admin(), admin);
        assert!(client.is_wasm_approved(&wasm(&env, 1)));
    }

    #[test]
    fn no_public_initialize_to_front_run() {
        let (env, _admin, client) = setup();
        let attacker = Address::generate(&env);
        let args: Vec<Val> = (attacker.clone(), wasm(&env, 3)).into_val(&env);
        let res = env.try_invoke_contract::<(), soroban_sdk::Error>(
            &client.address,
            &Symbol::new(&env, "initialize"),
            args,
        );
        assert!(res.is_err(), "initialize must not exist");
        assert_ne!(client.admin(), attacker);
    }

    #[test]
    fn constructor_cannot_be_called_again() {
        let (env, _admin, client) = setup();
        let attacker = Address::generate(&env);
        let args: Vec<Val> = (attacker.clone(), wasm(&env, 3)).into_val(&env);
        let res = env.try_invoke_contract::<(), soroban_sdk::Error>(
            &client.address,
            &Symbol::new(&env, "__constructor"),
            args,
        );
        assert!(res.is_err(), "__constructor must only run at deployment");
        assert_ne!(client.admin(), attacker);
    }

    #[test]
    fn address_is_deterministic_per_user_id() {
        let (env, _admin, client) = setup();
        let alice = Bytes::from_slice(&env, b"user-alice");
        let alice_again = Bytes::from_slice(&env, b"user-alice");
        let bob = Bytes::from_slice(&env, b"user-bob");
        assert_eq!(client.account_address(&alice), client.account_address(&alice_again));
        assert_ne!(client.account_address(&alice), client.account_address(&bob));
        assert_eq!(client.salt(&alice), env.crypto().sha256(&alice).to_bytes());
    }

    #[test]
    fn address_differs_per_factory() {
        let (env, admin, client) = setup();
        let other_id = env.register(AccountFactory, (admin, wasm(&env, 1)));
        let other = AccountFactoryClient::new(&env, &other_id);
        let alice = Bytes::from_slice(&env, b"user-alice");
        assert_ne!(client.account_address(&alice), other.account_address(&alice));
    }

    /// Parity vector with the JS SDK (#372). Computed with
    /// `@stellar/stellar-sdk`:
    ///
    /// ```js
    /// const factory = StrKey.encodeContract(Buffer.alloc(32, 7));
    /// const preimage = xdr.HashIdPreimage.envelopeTypeContractId(
    ///   new xdr.HashIdPreimageContractId({
    ///     networkId: hash(Buffer.from(Networks.TESTNET)),
    ///     contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
    ///       new xdr.ContractIdPreimageFromAddress({
    ///         address: Address.fromString(factory).toScAddress(),
    ///         salt: hash(Buffer.from("user-alice")),
    ///       })),
    ///   }));
    /// StrKey.encodeContract(hash(preimage.toXDR()));
    /// ```
    #[test]
    fn address_matches_js_sdk_vector() {
        let env = Env::default();
        // sha256("Test SDF Network ; September 2015")
        env.ledger().set_network_id([
            0xce, 0xe0, 0x30, 0x2d, 0x59, 0x84, 0x4d, 0x32, 0xbd, 0xca, 0x91, 0x5c, 0x82, 0x03,
            0xdd, 0x44, 0xb3, 0x3f, 0xbb, 0x7e, 0xdc, 0x19, 0x05, 0x1e, 0xa3, 0x7a, 0xbe, 0xdf,
            0x28, 0xec, 0xd4, 0x72,
        ]);
        let factory = Address::from_str(
            &env,
            "CADQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQP5KR",
        );
        env.register_at(&factory, AccountFactory, (Address::generate(&env), wasm(&env, 1)));
        let client = AccountFactoryClient::new(&env, &factory);
        assert_eq!(
            client.account_address(&Bytes::from_slice(&env, b"user-alice")),
            Address::from_str(&env, "CB3SXMRCFNZKUCV75RAQLHM37GKHGO7URC3CGDSV74JBMPUX6WKWVMAJ"),
        );
    }

    #[test]
    fn initial_wasm_is_approved_and_revocable() {
        let (env, _admin, client) = setup();
        let w1 = wasm(&env, 1);
        let w2 = wasm(&env, 2);
        assert!(client.is_wasm_approved(&w1));
        assert!(!client.is_wasm_approved(&w2));
        client.approve_wasm(&w2);
        assert!(client.is_wasm_approved(&w2));
        client.revoke_wasm(&w2);
        assert!(!client.is_wasm_approved(&w2));
    }

    #[test]
    fn set_account_wasm_approves_it() {
        let (env, _admin, client) = setup();
        client.set_account_wasm(&wasm(&env, 4));
        assert!(client.is_wasm_approved(&wasm(&env, 4)));
    }

    #[test]
    fn revoked_wasm_cannot_deploy() {
        let (env, _admin, client) = setup();
        client.revoke_wasm(&wasm(&env, 1));
        assert_eq!(
            client.try_create_account(
                &Bytes::from_slice(&env, b"user-alice"),
                &BytesN::from_array(&env, &[9; 32])
            ),
            Err(Ok(FactoryError::WasmNotApproved))
        );
    }

    #[test]
    fn empty_user_id_rejected() {
        let (env, _admin, client) = setup();
        assert_eq!(
            client.try_create_account(&Bytes::new(&env), &BytesN::from_array(&env, &[9; 32])),
            Err(Ok(FactoryError::EmptyUserId))
        );
    }

    #[test]
    #[should_panic]
    fn approve_wasm_requires_admin_auth() {
        let env = Env::default();
        let id = env.register(AccountFactory, (Address::generate(&env), wasm(&env, 1)));
        let client = AccountFactoryClient::new(&env, &id);
        // No mocked auth.
        client.approve_wasm(&wasm(&env, 2));
    }

    #[test]
    #[should_panic]
    fn revoke_wasm_requires_admin_auth() {
        let env = Env::default();
        let id = env.register(AccountFactory, (Address::generate(&env), wasm(&env, 1)));
        let client = AccountFactoryClient::new(&env, &id);
        client.revoke_wasm(&wasm(&env, 1));
    }

    #[test]
    #[should_panic]
    fn create_account_requires_admin_auth() {
        let env = Env::default();
        let id = env.register(AccountFactory, (Address::generate(&env), wasm(&env, 1)));
        let client = AccountFactoryClient::new(&env, &id);
        client.create_account(&Bytes::from_slice(&env, b"u"), &BytesN::from_array(&env, &[9; 32]));
    }
}
