//! Tests for the passkey account (issue #371).
//!
//! Fixtures are WebAuthn assertions in the exact wire format an
//! authenticator returns from `navigator.credentials.get()`:
//! `authenticator_data = rpIdHash(32) || flags(1) || signCount(4, BE)` and
//! `client_data_json` with `type`/`challenge`/`origin`, signed with ECDSA
//! P-256 over `authenticator_data || sha256(client_data_json)`. The signing
//! key is a fixed test scalar so the vectors are deterministic (RFC 6979).
extern crate std;

use super::*;
use p256::ecdsa::{signature::hazmat::PrehashSigner, Signature, SigningKey};
use sha2_shim::sha256;
use soroban_sdk::{
    auth::{Context, ContractContext},
    testutils::{Address as _, Ledger},
    Address, IntoVal,
};
use std::{format, string::String, vec::Vec as StdVec};

/// Tiny SHA-256 through the Soroban host so the test needs no extra crate.
mod sha2_shim {
    use soroban_sdk::{Bytes, Env};
    pub fn sha256(env: &Env, data: &[u8]) -> [u8; 32] {
        env.crypto().sha256(&Bytes::from_slice(env, data)).to_array()
    }
}

const ORIGIN: &str = "https://wallet.globe.example";

struct Authenticator {
    key: SigningKey,
    id: [u8; 16],
}

impl Authenticator {
    fn new(seed: u8) -> Self {
        let mut scalar = [0u8; 32];
        scalar[31] = seed;
        scalar[0] = 0x11;
        Self {
            key: SigningKey::from_slice(&scalar).unwrap(),
            id: [seed; 16],
        }
    }

    fn id(&self, env: &Env) -> Bytes {
        Bytes::from_slice(env, &self.id)
    }

    fn public_key(&self, env: &Env) -> BytesN<65> {
        let point = self.key.verifying_key().to_sec1_point(false);
        let mut raw = [0u8; 65];
        raw.copy_from_slice(point.as_bytes());
        BytesN::from_array(env, &raw)
    }

    fn auth_data(env: &Env, flags: u8, counter: u32) -> StdVec<u8> {
        let mut ad = StdVec::new();
        ad.extend_from_slice(&sha256(env, b"wallet.globe.example"));
        ad.push(flags);
        ad.extend_from_slice(&counter.to_be_bytes());
        ad
    }

    fn client_data(ty: &str, challenge: &str) -> String {
        format!(
            "{{\"type\":\"{ty}\",\"challenge\":\"{challenge}\",\"origin\":\"{ORIGIN}\",\"crossOrigin\":false}}"
        )
    }

    /// Low-S signature over authenticator_data || sha256(client_data_json).
    fn sign_raw(&self, env: &Env, ad: &[u8], cdj: &[u8]) -> [u8; 64] {
        let mut msg = ad.to_vec();
        msg.extend_from_slice(&sha256(env, cdj));
        let digest = sha256(env, &msg);
        let sig: Signature = self.key.sign_prehash(&digest).unwrap();
        let sig = sig.normalize_s();
        let mut out = [0u8; 64];
        out.copy_from_slice(&sig.to_bytes());
        out
    }

    fn assertion(&self, env: &Env, payload: &[u8; 32], flags: u8, counter: u32) -> WebAuthnSignature {
        let challenge = std::str::from_utf8(&base64url_32(payload)).unwrap().to_owned();
        let cdj = Self::client_data("webauthn.get", &challenge);
        self.assertion_with(env, flags, counter, cdj.as_bytes())
    }

    fn assertion_with(&self, env: &Env, flags: u8, counter: u32, cdj: &[u8]) -> WebAuthnSignature {
        let ad = Self::auth_data(env, flags, counter);
        let sig = self.sign_raw(env, &ad, cdj);
        WebAuthnSignature {
            id: self.id(env),
            authenticator_data: Bytes::from_slice(env, &ad),
            client_data_json: Bytes::from_slice(env, cdj),
            signature: BytesN::from_array(env, &sig),
        }
    }
}

const UP_UV: u8 = FLAG_USER_PRESENT | FLAG_USER_VERIFIED;

fn setup() -> (Env, Address, PasskeyAccountClient<'static>, Authenticator) {
    let env = Env::default();
    env.mock_all_auths();
    let id = env.register(PasskeyAccount, ());
    let client = PasskeyAccountClient::new(&env, &id);
    let admin = Authenticator::new(1);
    client.init(&admin.id(&env), &admin.public_key(&env));
    (env, id, client, admin)
}

fn other_contract_ctx(env: &Env) -> soroban_sdk::Vec<Context> {
    soroban_sdk::vec![
        env,
        Context::Contract(ContractContext {
            contract: Address::generate(env),
            fn_name: Symbol::new(env, "transfer"),
            args: soroban_sdk::vec![env],
        }),
    ]
}

fn self_ctx(env: &Env, me: &Address) -> soroban_sdk::Vec<Context> {
    soroban_sdk::vec![
        env,
        Context::Contract(ContractContext {
            contract: me.clone(),
            fn_name: Symbol::new(env, "add_signer"),
            args: soroban_sdk::vec![env],
        }),
    ]
}

fn check(
    env: &Env,
    account: &Address,
    payload: &[u8; 32],
    sig: &WebAuthnSignature,
    ctx: &soroban_sdk::Vec<Context>,
) -> Result<(), Result<PasskeyError, soroban_sdk::InvokeError>> {
    env.try_invoke_contract_check_auth::<PasskeyError>(
        account,
        &BytesN::from_array(env, payload),
        sig.clone().into_val(env),
        ctx,
    )
}

/// n - s, i.e. the high-S twin of a low-S signature.
fn to_high_s(sig: &[u8; 64]) -> [u8; 64] {
    let mut out = *sig;
    let mut borrow = 0i16;
    for i in (0..32).rev() {
        let mut d = P256_N[i] as i16 - sig[32 + i] as i16 - borrow;
        borrow = if d < 0 { d += 256; 1 } else { 0 };
        out[32 + i] = d as u8;
    }
    out
}

// ── __check_auth ─────────────────────────────────────────────────────────────

#[test]
fn valid_assertion_is_accepted_and_counter_advances() {
    let (env, account, client, admin) = setup();
    let payload = [7u8; 32];
    let sig = admin.assertion(&env, &payload, UP_UV, 5);
    assert_eq!(check(&env, &account, &payload, &sig, &self_ctx(&env, &account)), Ok(()));
    assert_eq!(client.get_signer(&admin.id(&env)).unwrap().counter, 5);
}

#[test]
fn high_s_signature_is_normalized_and_accepted() {
    let (env, account, _client, admin) = setup();
    let payload = [8u8; 32];
    let mut sig = admin.assertion(&env, &payload, UP_UV, 0);
    let high = to_high_s(&sig.signature.to_array());
    assert_ne!(high, sig.signature.to_array());
    sig.signature = BytesN::from_array(&env, &high);
    assert_eq!(check(&env, &account, &payload, &sig, &other_contract_ctx(&env)), Ok(()));
}

#[test]
fn wrong_challenge_is_rejected() {
    let (env, account, _client, admin) = setup();
    let sig = admin.assertion(&env, &[1u8; 32], UP_UV, 0);
    assert_eq!(
        check(&env, &account, &[2u8; 32], &sig, &other_contract_ctx(&env)),
        Err(Ok(PasskeyError::ChallengeMismatch))
    );
}

#[test]
fn wrong_ceremony_type_is_rejected() {
    let (env, account, _client, admin) = setup();
    let payload = [3u8; 32];
    let challenge = std::str::from_utf8(&base64url_32(&payload)).unwrap().to_owned();
    let cdj = Authenticator::client_data("webauthn.create", &challenge);
    let sig = admin.assertion_with(&env, UP_UV, 0, cdj.as_bytes());
    assert_eq!(
        check(&env, &account, &payload, &sig, &other_contract_ctx(&env)),
        Err(Ok(PasskeyError::InvalidClientData))
    );
}

#[test]
fn tampered_client_data_fails_signature_check() {
    let (env, account, _client, admin) = setup();
    let payload = [4u8; 32];
    let mut sig = admin.assertion(&env, &payload, UP_UV, 0);
    // Keep type and challenge valid but change the origin after signing.
    let challenge = std::str::from_utf8(&base64url_32(&payload)).unwrap().to_owned();
    let forged = Authenticator::client_data("webauthn.get", &challenge)
        .replace(ORIGIN, "https://evil.example");
    sig.client_data_json = Bytes::from_slice(&env, forged.as_bytes());
    assert!(check(&env, &account, &payload, &sig, &other_contract_ctx(&env)).is_err());
}

#[test]
fn tampered_authenticator_data_fails_signature_check() {
    let (env, account, _client, admin) = setup();
    let payload = [5u8; 32];
    let mut sig = admin.assertion(&env, &payload, UP_UV, 0);
    let mut ad = Authenticator::auth_data(&env, UP_UV, 0);
    ad[0] ^= 0xFF; // different rpIdHash than the one signed
    sig.authenticator_data = Bytes::from_slice(&env, &ad);
    assert!(check(&env, &account, &payload, &sig, &other_contract_ctx(&env)).is_err());
}

#[test]
fn signature_from_unregistered_key_is_rejected() {
    let (env, account, _client, admin) = setup();
    let payload = [6u8; 32];
    let impostor = Authenticator::new(9);
    let mut sig = impostor.assertion(&env, &payload, UP_UV, 0);
    sig.id = admin.id(&env);
    assert!(check(&env, &account, &payload, &sig, &other_contract_ctx(&env)).is_err());
}

#[test]
fn unknown_credential_id_is_rejected() {
    let (env, account, _client, _admin) = setup();
    let payload = [6u8; 32];
    let sig = Authenticator::new(9).assertion(&env, &payload, UP_UV, 0);
    assert_eq!(
        check(&env, &account, &payload, &sig, &other_contract_ctx(&env)),
        Err(Ok(PasskeyError::SignerNotFound))
    );
}

#[test]
fn user_presence_and_admin_verification_are_required() {
    let (env, account, _client, admin) = setup();
    let payload = [10u8; 32];
    let sig = admin.assertion(&env, &payload, FLAG_USER_VERIFIED, 0);
    assert_eq!(
        check(&env, &account, &payload, &sig, &other_contract_ctx(&env)),
        Err(Ok(PasskeyError::UserNotPresent))
    );
    let sig = admin.assertion(&env, &payload, FLAG_USER_PRESENT, 0);
    assert_eq!(
        check(&env, &account, &payload, &sig, &other_contract_ctx(&env)),
        Err(Ok(PasskeyError::UserNotVerified))
    );
}

#[test]
fn replayed_counter_is_rejected() {
    let (env, account, _client, admin) = setup();
    let ctx = other_contract_ctx(&env);
    let p1 = [11u8; 32];
    assert_eq!(check(&env, &account, &p1, &admin.assertion(&env, &p1, UP_UV, 3), &ctx), Ok(()));
    let p2 = [12u8; 32];
    assert_eq!(
        check(&env, &account, &p2, &admin.assertion(&env, &p2, UP_UV, 3), &ctx),
        Err(Ok(PasskeyError::CounterNotIncreased))
    );
}

#[test]
fn malformed_authenticator_data_is_rejected() {
    let (env, account, _client, admin) = setup();
    let payload = [13u8; 32];
    let mut sig = admin.assertion(&env, &payload, UP_UV, 0);
    sig.authenticator_data = Bytes::from_slice(&env, &[0u8; 36]);
    assert_eq!(
        check(&env, &account, &payload, &sig, &other_contract_ctx(&env)),
        Err(Ok(PasskeyError::InvalidAuthenticatorData))
    );
}

#[test]
fn session_signer_cannot_authorize_self_calls_and_expires() {
    let (env, account, client, _admin) = setup();
    env.ledger().set_timestamp(1_000);
    let session = Authenticator::new(2);
    client.add_signer(&session.id(&env), &session.public_key(&env), &SignerRole::Session, &2_000);

    let payload = [14u8; 32];
    // Session signers only need user presence.
    let sig = session.assertion(&env, &payload, FLAG_USER_PRESENT, 0);
    assert_eq!(check(&env, &account, &payload, &sig, &other_contract_ctx(&env)), Ok(()));
    assert_eq!(
        check(&env, &account, &payload, &sig, &self_ctx(&env, &account)),
        Err(Ok(PasskeyError::AdminRequired))
    );

    env.ledger().set_timestamp(2_000);
    assert_eq!(
        check(&env, &account, &payload, &sig, &other_contract_ctx(&env)),
        Err(Ok(PasskeyError::SignerExpired))
    );
}

// ── Signer management ────────────────────────────────────────────────────────

#[test]
fn init_is_once_only() {
    let (env, _account, client, admin) = setup();
    assert_eq!(
        client.try_init(&admin.id(&env), &admin.public_key(&env)),
        Err(Ok(PasskeyError::AlreadyInitialized))
    );
}

#[test]
fn add_and_remove_signers_with_last_admin_protection() {
    let (env, _account, client, admin) = setup();
    assert_eq!(client.admin_count(), 1);
    assert_eq!(
        client.try_remove_signer(&admin.id(&env)),
        Err(Ok(PasskeyError::LastAdmin))
    );

    let second = Authenticator::new(3);
    client.add_signer(&second.id(&env), &second.public_key(&env), &SignerRole::Admin, &0);
    assert_eq!(client.admin_count(), 2);
    assert_eq!(
        client.try_add_signer(&second.id(&env), &second.public_key(&env), &SignerRole::Admin, &0),
        Err(Ok(PasskeyError::SignerAlreadyExists))
    );

    client.remove_signer(&admin.id(&env));
    assert_eq!(client.admin_count(), 1);
    assert!(client.get_signer(&admin.id(&env)).is_none());
    assert_eq!(
        client.try_remove_signer(&second.id(&env)),
        Err(Ok(PasskeyError::LastAdmin))
    );
    assert_eq!(
        client.try_remove_signer(&admin.id(&env)),
        Err(Ok(PasskeyError::SignerNotFound))
    );
}

#[test]
fn signer_input_validation() {
    let (env, _account, client, _admin) = setup();
    let s = Authenticator::new(4);
    let mut bad_pk = s.public_key(&env).to_array();
    bad_pk[0] = 0x02;
    assert_eq!(
        client.try_add_signer(&s.id(&env), &BytesN::from_array(&env, &bad_pk), &SignerRole::Admin, &0),
        Err(Ok(PasskeyError::InvalidPublicKey))
    );
    assert_eq!(
        client.try_add_signer(&Bytes::new(&env), &s.public_key(&env), &SignerRole::Admin, &0),
        Err(Ok(PasskeyError::InvalidCredentialId))
    );
    env.ledger().set_timestamp(500);
    assert_eq!(
        client.try_add_signer(&s.id(&env), &s.public_key(&env), &SignerRole::Session, &500),
        Err(Ok(PasskeyError::InvalidExpiry))
    );
}

#[test]
fn uninitialized_account_rejects_signer_changes() {
    let env = Env::default();
    env.mock_all_auths();
    let id = env.register(PasskeyAccount, ());
    let client = PasskeyAccountClient::new(&env, &id);
    let s = Authenticator::new(5);
    assert_eq!(
        client.try_add_signer(&s.id(&env), &s.public_key(&env), &SignerRole::Admin, &0),
        Err(Ok(PasskeyError::NotInitialized))
    );
}

// ── Pure helpers ─────────────────────────────────────────────────────────────

#[test]
fn base64url_matches_rfc4648_vector() {
    // base64url(0x00..0x1f) without padding.
    let mut input = [0u8; 32];
    for (i, b) in input.iter_mut().enumerate() {
        *b = i as u8;
    }
    assert_eq!(
        &base64url_32(&input),
        b"AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8"
    );
    assert_eq!(&base64url_32(&[0xFF; 32]), b"__________________________________________8");
}

#[test]
fn normalize_s_maps_high_s_to_low_s_and_keeps_low_s() {
    let env = Env::default();
    let admin = Authenticator::new(1);
    let low = admin.sign_raw(&env, b"ad", b"cd");
    let high = to_high_s(&low);
    assert_eq!(normalize_s(&env, &BytesN::from_array(&env, &high)).to_array(), low);
    assert_eq!(normalize_s(&env, &BytesN::from_array(&env, &low)).to_array(), low);
}

#[test]
fn check_client_data_edge_cases() {
    let env = Env::default();
    let payload = [0xABu8; 32];
    let challenge = std::str::from_utf8(&base64url_32(&payload)).unwrap().to_owned();
    let ok = Authenticator::client_data("webauthn.get", &challenge);
    assert_eq!(check_client_data(&Bytes::from_slice(&env, ok.as_bytes()), &payload), Ok(()));
    // Challenge with trailing characters is not a match.
    let longer = ok.replace(&challenge, &format!("{challenge}AA"));
    assert_eq!(
        check_client_data(&Bytes::from_slice(&env, longer.as_bytes()), &payload),
        Err(PasskeyError::ChallengeMismatch)
    );
    assert_eq!(
        check_client_data(&Bytes::new(&env), &payload),
        Err(PasskeyError::InvalidClientData)
    );
    let huge = [b' '; (MAX_CLIENT_DATA_LEN + 1) as usize];
    assert_eq!(
        check_client_data(&Bytes::from_slice(&env, &huge), &payload),
        Err(PasskeyError::InvalidClientData)
    );
    let no_challenge = "{\"type\":\"webauthn.get\"}";
    assert_eq!(
        check_client_data(&Bytes::from_slice(&env, no_challenge.as_bytes()), &payload),
        Err(PasskeyError::InvalidClientData)
    );
}
