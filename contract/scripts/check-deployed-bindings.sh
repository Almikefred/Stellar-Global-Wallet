#!/usr/bin/env bash
#
# Verify that packages/bindings/globe-wallet matches the globe-wallet
# contract deployed on <network> (issue #380).
#
# 1. Reads the contract id and expected wasm hash from
#    contract/deployments/<network>.json.
# 2. Fetches the live wasm with `stellar contract fetch` and checks its
#    sha256 against the manifest (catches an un-recorded redeploy/upgrade).
# 3. Generates TypeScript bindings from the live wasm into a temp dir and
#    diffs them against the committed src/ (catches stale bindings).
#
# Usage: contract/scripts/check-deployed-bindings.sh [network]   (default: testnet)
# Exit codes: 0 in sync, 1 drift detected, 2 setup error.

set -euo pipefail

NETWORK="${1:-testnet}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONTRACT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
REPO_ROOT="$(cd "${CONTRACT_DIR}/.." && pwd)"
MANIFEST="${CONTRACT_DIR}/deployments/${NETWORK}.json"
BINDINGS_DIR="${REPO_ROOT}/packages/bindings/globe-wallet"

for bin in stellar jq sha256sum; do
  command -v "$bin" >/dev/null 2>&1 || { echo "error: '$bin' not found on PATH" >&2; exit 2; }
done
[[ -f "$MANIFEST" ]] || { echo "error: no deployment manifest at $MANIFEST" >&2; exit 2; }

CONTRACT_ID="$(jq -r '.contracts.globeWallet // empty' "$MANIFEST")"
EXPECTED_HASH="$(jq -r '.wasmHashes.globeWallet // empty' "$MANIFEST")"
RPC_URL="$(jq -r '.rpcUrl // empty' "$MANIFEST")"
PASSPHRASE="$(jq -r '.networkPassphrase // empty' "$MANIFEST")"
if [[ -z "$CONTRACT_ID" || -z "$RPC_URL" || -z "$PASSPHRASE" ]]; then
  echo "error: $MANIFEST is missing contracts.globeWallet, rpcUrl or networkPassphrase" >&2
  exit 2
fi

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

echo "==> Fetching deployed globe-wallet wasm ($CONTRACT_ID on $NETWORK)"
stellar contract fetch \
  --id "$CONTRACT_ID" \
  --rpc-url "$RPC_URL" \
  --network-passphrase "$PASSPHRASE" \
  --out-file "$WORK/deployed.wasm"

DRIFT=0
ACTUAL_HASH="$(sha256sum "$WORK/deployed.wasm" | cut -d' ' -f1)"
if [[ -n "$EXPECTED_HASH" && "$ACTUAL_HASH" != "$EXPECTED_HASH" ]]; then
  echo "error: deployed wasm hash $ACTUAL_HASH does not match $MANIFEST ($EXPECTED_HASH)." >&2
  echo "       The contract was upgraded without updating the deployment manifest." >&2
  DRIFT=1
fi

echo "==> Generating bindings from deployed wasm"
stellar contract bindings typescript \
  --wasm "$WORK/deployed.wasm" \
  --output-dir "$WORK/bindings" \
  --overwrite >/dev/null

if ! diff -ru "$BINDINGS_DIR/src" "$WORK/bindings/src"; then
  echo "error: packages/bindings/globe-wallet does not match the contract deployed on $NETWORK." >&2
  echo "       Either redeploy (contract/scripts/deploy.sh) or regenerate bindings from the deployed build." >&2
  DRIFT=1
fi

if [[ "$DRIFT" -eq 0 ]]; then
  echo "==> Bindings match the deployed contract on $NETWORK"
fi
exit "$DRIFT"
