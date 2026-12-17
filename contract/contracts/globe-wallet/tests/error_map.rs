//! Issue #374 — pin which `WalletError` codes each public entry point can
//! return.
//!
//! Clients map error codes to UI copy per call (e.g. `send` →
//! `SpendLimitExceeded`). `error-codes.snapshot.json` freezes the code
//! numbers; this test freezes the *function → errors* map so a change in
//! which errors a function can surface is a reviewed diff, not a surprise.
//!
//! The map is derived statically from `src/lib.rs`: every
//! `WalletError::Variant` referenced in a function of `impl GlobeWallet`,
//! plus (transitively) those of every `Self::helper(..)` it calls. It is an
//! over-approximation — a listed error is *reachable*, not guaranteed.
//!
//! On an intentional change regenerate the snapshot and commit it:
//!
//! ```text
//! UPDATE_ERROR_MAP=1 cargo test -p globe-wallet --test error_map
//! ```

use std::collections::{BTreeMap, BTreeSet};

const LIB_RS: &str = include_str!("../src/lib.rs");
const FUNCTION_ERRORS: &str = include_str!("../function-errors.snapshot.json");
const ERROR_CODES: &str = include_str!("../error-codes.snapshot.json");

fn ident_prefix(s: &str) -> &str {
    let end = s
        .find(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
        .unwrap_or(s.len());
    &s[..end]
}

/// All `<prefix><Ident>` occurrences in `line`. With `call`, the identifier
/// must be followed by `(`.
fn idents_after<'a>(line: &'a str, prefix: &str, call: bool) -> Vec<&'a str> {
    let mut out = Vec::new();
    let mut rest = line;
    while let Some(i) = rest.find(prefix) {
        rest = &rest[i + prefix.len()..];
        let id = ident_prefix(rest);
        if id.is_empty() {
            continue;
        }
        if call && !rest[id.len()..].starts_with('(') {
            continue;
        }
        out.push(id);
    }
    out
}

/// Render the function → errors map exactly as stored in the snapshot.
fn generate_map() -> String {
    let start = LIB_RS
        .find("#[contractimpl]\nimpl GlobeWallet {")
        .expect("contractimpl block not found");
    let end = LIB_RS
        .find("\n#[cfg(test)]\nmod tests")
        .expect("test module not found");
    let body = &LIB_RS[start..end];

    let mut errors: BTreeMap<&str, BTreeSet<&str>> = BTreeMap::new();
    let mut calls: BTreeMap<&str, BTreeSet<&str>> = BTreeMap::new();
    let mut public: BTreeSet<&str> = BTreeSet::new();
    let mut current: Option<&str> = None;

    for line in body.lines() {
        let decl = if let Some(rest) = line.strip_prefix("    pub fn ") {
            Some((rest, true))
        } else {
            line.strip_prefix("    fn ").map(|rest| (rest, false))
        };
        if let Some((rest, is_pub)) = decl {
            let name = ident_prefix(rest);
            current = Some(name);
            errors.entry(name).or_default();
            calls.entry(name).or_default();
            if is_pub {
                public.insert(name);
            }
        }
        let Some(name) = current else { continue };
        if line.trim_start().starts_with("//") {
            continue;
        }
        for e in idents_after(line, "WalletError::", false) {
            if e.starts_with(|c: char| c.is_ascii_uppercase()) {
                errors.get_mut(name).unwrap().insert(e);
            }
        }
        for c in idents_after(line, "Self::", true) {
            calls.get_mut(name).unwrap().insert(c);
        }
    }

    let reachable = |f: &str| -> BTreeSet<&str> {
        let mut seen = BTreeSet::new();
        let mut out = BTreeSet::new();
        let mut stack = vec![f];
        while let Some(g) = stack.pop() {
            if !errors.contains_key(g) || !seen.insert(g) {
                continue;
            }
            out.extend(errors[g].iter().copied());
            stack.extend(calls[g].iter().copied());
        }
        out
    };

    let names: Vec<&str> = public.into_iter().collect();
    let mut s = String::from("{\n");
    for (i, name) in names.iter().enumerate() {
        let errs: Vec<String> = reachable(name).iter().map(|e| format!("\"{e}\"")).collect();
        let comma = if i + 1 < names.len() { "," } else { "" };
        s.push_str(&format!("  \"{name}\": [{}]{comma}\n", errs.join(", ")));
    }
    s.push_str("}\n");
    s
}

#[test]
fn function_error_map_matches_snapshot() {
    let generated = generate_map();
    if std::env::var_os("UPDATE_ERROR_MAP").is_some() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/function-errors.snapshot.json");
        std::fs::write(path, &generated).expect("write function-errors.snapshot.json");
        return;
    }
    assert_eq!(
        FUNCTION_ERRORS.replace("\r\n", "\n"),
        generated,
        "the errors a public function can return changed; review the diff and \
         regenerate with UPDATE_ERROR_MAP=1 cargo test -p globe-wallet --test error_map"
    );
}

#[test]
fn every_mapped_error_has_a_frozen_code() {
    for line in FUNCTION_ERRORS.lines() {
        let Some((_, errs)) = line.split_once(':') else { continue };
        for e in idents_after(errs, "\"", false) {
            assert!(
                ERROR_CODES.contains(&format!("\"{e}\":")),
                "{e} is returned by a public function but missing from error-codes.snapshot.json"
            );
        }
    }
}
