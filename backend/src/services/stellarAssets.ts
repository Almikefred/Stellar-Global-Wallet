/**
 * Pure asset/account helpers shared by the stellar*Ops modules: asset string
 * parsing and formatting, SEP-29 memo checks, trustline lookup, signer-option
 * payloads, and path validation. No Horizon I/O happens here.
 */
import * as StellarSdk from "@stellar/stellar-sdk";
import { AppError, ValidationError } from "../errors/appError";
import { isGAddress as _isGAddress } from "../utils/stellarAddress";
import { validatePathAssets } from "../validation/stellarAsset";
import { MemoRequiredError } from "./stellarErrors";
import {
  DEFAULT_UPSTREAM_MAX_RESPONSE_BYTES,
  UpstreamValidationError,
  validateHorizonAccountBalances,
  ValidatedHorizonBalanceLine,
} from "./upstreamValidation";

export function assertGAddress(value: string, field: string): void {
  if (!_isGAddress(value)) {
    throw new AppError(`${field} must be a valid Stellar account address`, {
      code: "VALIDATION_ERROR",
      status: 400,
      details: { field },
    });
  }
}

export function assertAssetString(value: string, field: string): void {
  if (value === "XLM" || value === "native") return;
  const [code, issuer] = value.split(":");
  if (!code || !issuer || !_isGAddress(issuer)) {
    throw new AppError(`${field} must be "XLM" or "CODE:ISSUER"`, {
      code: "VALIDATION_ERROR",
      status: 400,
      details: { field },
    });
  }
}

export function assetToString(asset: { asset_type?: string; asset_code?: string; asset_issuer?: string }): string {
  if (asset.asset_type === "native") return "XLM";
  return `${asset.asset_code}:${asset.asset_issuer}`;
}

export function parseAsset(assetStr: string | undefined): StellarSdk.Asset {
  if (!assetStr || assetStr === "XLM" || assetStr === "native") return StellarSdk.Asset.native();
  const [code, issuer] = assetStr.split(":");
  return new StellarSdk.Asset(code, issuer);
}

/** SEP-29: refuse to build or send to a memo-required destination without a memo. */
export function assertMemoProvided(destinationPublicKey: string, requiresMemo: boolean, memo: string | undefined): void {
  if (requiresMemo && !memo) {
    throw new MemoRequiredError(
      `The destination account ${destinationPublicKey} requires a memo for transactions. ` +
        "Please provide a memo to avoid losing funds. (SEP-29)"
    );
  }
}

/** SEP-29: `config.memo_required` data entry set to "1" (base64 "MQ=="). */
export function accountRequiresMemo(account: StellarSdk.Horizon.AccountResponse): boolean {
  const data = (account as unknown as { data_attr?: unknown }).data_attr;
  if (data === undefined) return false;
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new UpstreamValidationError("horizon", "loadAccount.data_attr", [
      {
        path: "data_attr",
        message: "data_attr must be a string map",
        code: "invalid_type",
      },
    ]);
  }
  const memoFlag = (data as Record<string, unknown>)["config.memo_required"];
  if (memoFlag !== undefined && typeof memoFlag !== "string") {
    throw new UpstreamValidationError("horizon", "loadAccount.data_attr", [
      {
        path: "data_attr.config.memo_required",
        message: "config.memo_required must be a base64 string",
        code: "invalid_type",
      },
    ]);
  }
  return memoFlag === "MQ==";
}

export type CreditBalanceLine = Extract<
  ValidatedHorizonBalanceLine,
  { asset_type: "credit_alphanum4" | "credit_alphanum12" }
>;

/** setOptions signer payload that removes (weight 0) a Horizon signer of any key type. */
export function removeSignerOption(signer: { key: string; type: string }) {
  if (signer.type === "sha256_hash") {
    return { sha256Hash: Buffer.from(StellarSdk.StrKey.decodeSha256Hash(signer.key)), weight: 0 };
  }
  if (signer.type === "preauth_tx") {
    return { preAuthTx: Buffer.from(StellarSdk.StrKey.decodePreAuthTx(signer.key)), weight: 0 };
  }
  return { ed25519PublicKey: signer.key, weight: 0 };
}

export function findTrustline(
  account: StellarSdk.Horizon.AccountResponse,
  asset: StellarSdk.Asset,
  maxBytes = DEFAULT_UPSTREAM_MAX_RESPONSE_BYTES
): CreditBalanceLine | undefined {
  const balances = validateHorizonAccountBalances(account, maxBytes);
  return balances.find(
    (b): b is CreditBalanceLine =>
      (b.asset_type === "credit_alphanum4" || b.asset_type === "credit_alphanum12") &&
      b.asset_code === asset.getCode() &&
      b.asset_issuer === asset.getIssuer()
  );
}

export function parsePathAssets(path: string[] | undefined): StellarSdk.Asset[] {
  let pathAssets: string[];

  try {
    pathAssets = validatePathAssets(path);
  } catch (error) {
    throw new ValidationError([
      {
        location: "body",
        message: error instanceof Error ? error.message : "Invalid path",
        path: "path",
        value: path,
      },
    ]);
  }

  return pathAssets.map((asset) => parseAsset(asset));
}
