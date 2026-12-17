/**
 * WASM upload pre-check for contract upgrades (#366).
 *
 * `execute_upgrade` calls `update_current_contract_wasm`, which traps the
 * host (no typed error) when the hash was never uploaded to this network.
 * Soroban exposes no on-chain "is this hash registered" query, so the check
 * happens off-chain: the backend looks up the `ContractCode` ledger entry via
 * RPC `getLedgerEntries` and refuses to build propose/execute transactions
 * for a hash that is not on the ledger.
 *
 * Residual risk: the code entry can be archived (TTL expiry) between
 * proposal and execution. The execute builder re-checks, and the upgrade
 * watcher re-checks every pending proposal, but a transaction built and
 * signed out-of-band can still trap at execution time.
 */
import * as StellarSdk from "@stellar/stellar-sdk";
import { config } from "../../config";

export type WasmUploadChecker = (wasmHashHex: string) => Promise<boolean>;

export function contractCodeLedgerKey(wasmHashHex: string): StellarSdk.xdr.LedgerKey {
  return StellarSdk.xdr.LedgerKey.contractCode(
    new StellarSdk.xdr.LedgerKeyContractCode({ hash: Buffer.from(wasmHashHex, "hex") })
  );
}

export function createRpcWasmUploadChecker(
  rpcUrl: string = config.SOROBAN_RPC_URL
): WasmUploadChecker {
  let server: StellarSdk.rpc.Server | undefined;
  return async (wasmHashHex) => {
    server ??= new StellarSdk.rpc.Server(rpcUrl, { allowHttp: rpcUrl.startsWith("http://") });
    const res = await server.getLedgerEntries(contractCodeLedgerKey(wasmHashHex));
    return res.entries.length > 0;
  };
}

let defaultChecker: WasmUploadChecker | undefined;

export function getDefaultWasmUploadChecker(): WasmUploadChecker {
  defaultChecker ??= createRpcWasmUploadChecker();
  return defaultChecker;
}
