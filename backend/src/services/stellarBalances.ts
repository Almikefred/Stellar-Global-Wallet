/**
 * Balance math for the Stellar service: minimum starting balance, base
 * reserve, and the spendable-balance calculation shared by the payment
 * precheck and the trustline builder.
 */
import * as StellarSdk from "@stellar/stellar-sdk";
import { fromStroops, toStroops } from "../utils/stroops";
import {
  DEFAULT_UPSTREAM_MAX_RESPONSE_BYTES,
  validateHorizonAccountReserves,
  ValidatedHorizonBalanceLine,
} from "./upstreamValidation";
import { findTrustline } from "./stellarAssets";

/**
 * Minimum starting balance for a brand-new account: the base reserve (0.5
 * XLM) x 2 base entries. `createAccount` with less than this fails on-chain
 * with `op_low_reserve` (#65).
 */
export const MIN_STARTING_BALANCE = "1";

/** Base reserve per ledger entry, in XLM. */
export const BASE_RESERVE = "0.5";

/** Upper bound on a fee-bump's per-operation fee (1 XLM) — guards against typos. */
export const MAX_FEE_BUMP_STROOPS_PER_OP = 10_000_000;

/**
 * What the account can actually send of `asset`, or undefined if it holds no
 * such balance. For XLM: balance - minimum reserve - selling liabilities -
 * one base fee. For issued assets: balance - selling liabilities. An issuer
 * sending its own asset has unlimited supply, so it returns its own cap.
 */
export function spendableBalance(
  account: StellarSdk.Horizon.AccountResponse,
  asset: StellarSdk.Asset,
  maxBytes = DEFAULT_UPSTREAM_MAX_RESPONSE_BYTES
): string | undefined {
  const resolvedAccountId =
    typeof account.accountId === "function" ? account.accountId() : account.account_id;
  if (!asset.isNative() && asset.getIssuer() === resolvedAccountId) {
    return "922337203685.4775807";
  }

  if (asset.isNative()) {
    const validated = validateHorizonAccountReserves(account, maxBytes);
    const native = validated.balances.find(
      (b): b is Extract<ValidatedHorizonBalanceLine, { asset_type: "native" }> =>
        b.asset_type === "native"
    );
    if (!native) return undefined;
    const entries =
      2n +
      BigInt(validated.subentry_count) +
      BigInt(validated.num_sponsoring ?? 0) -
      BigInt(validated.num_sponsored ?? 0);
    const reserve = entries * toStroops(BASE_RESERVE);
    const liabilities = toStroops(native.selling_liabilities ?? "0");
    const available =
      toStroops(native.balance) - reserve - liabilities - BigInt(StellarSdk.BASE_FEE);
    return fromStroops(available > 0n ? available : 0n);
  }

  const line = findTrustline(account, asset, maxBytes);
  if (!line) return undefined;
  const available = toStroops(line.balance) - toStroops(line.selling_liabilities ?? "0");
  return fromStroops(available > 0n ? available : 0n);
}
