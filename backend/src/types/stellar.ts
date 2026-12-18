import type * as StellarSdk from "@stellar/stellar-sdk";
import type { UnsignedTransactionInfo } from "../services/transactionEnvelope";
import type { PaymentFlag } from "../services/paymentFlags";
import type { PaymentDirection } from "../services/paymentFilters";

/**
 * One payment-shaped item in an account's activity feed (#105). Backed by
 * Horizon's `/payments` endpoint (operation records), joined with their
 * parent transaction so `memo` comes back in the same request instead of
 * one extra Horizon call per item.
 *
 * `amount`/`asset_*`/`from`/`to` are only present for operation types that
 * actually carry a single asset amount (payments and path payments); other
 * activity (e.g. `create_account`) still shows up so the feed is complete,
 * just without those fields and without "dust"/"unknown_asset" flags,
 * which need an amount+asset to evaluate.
 */
export interface PaymentHistoryItem {
  id: string;
  type: string;
  transactionHash: string;
  createdAt: string;
  from: string | undefined;
  to: string | undefined;
  amount: string | undefined;
  assetType: string | undefined;
  assetCode: string | undefined;
  assetIssuer: string | undefined;
  memo: string | undefined;
  flags: PaymentFlag[];
  /** Horizon paging token for this record; pass it back as `cursor`. */
  pagingToken?: string;
  /** Relative to the requested account. */
  direction?: PaymentDirection;
  memoType?: string;
  /** Fee the parent transaction paid, in stroops. */
  feeCharged?: string;
  successful?: boolean;
  ledger?: number;
  /** Path payments: what the sender spent. */
  sourceAmount?: string;
  sourceAssetType?: string;
  sourceAssetCode?: string;
  sourceAssetIssuer?: string;
}

/** Which operation the send/build path chose for a destination (#65). */
export type SendOperationType = "payment" | "createAccount";

/** Unsigned path payment plus what the swap screen shows before the user signs. */
export interface PathPaymentBuild extends UnsignedTransactionInfo {
  /** Amounts in the send / receive asset, as 7-decimal strings. */
  expectedSend: string;
  expectedReceive: string;
  /** Strict-send only: the least the destination will receive (`destMin`). */
  minReceive?: string;
  /** Strict-receive only: the most the source will spend (`sendMax`). */
  maxSend?: string;
  slippageBps: number;
  path: string[];
}

/** One pre-signing warning returned by `precheckSend` (#64). */
export interface SendPrecheckWarning {
  code:
    | "DESTINATION_IS_SOURCE"
    | "SOURCE_NOT_FUNDED"
    | "DESTINATION_NOT_FUNDED"
    | "DESTINATION_WILL_BE_CREATED"
    | "NO_TRUSTLINE"
    | "TRUSTLINE_NOT_AUTHORIZED"
    | "MEMO_REQUIRED"
    | "AMOUNT_EXCEEDS_SPENDABLE";
  message: string;
  /** True when submitting as-is would certainly fail or lose funds. */
  blocking: boolean;
}

export interface SendPrecheckResult {
  warnings: SendPrecheckWarning[];
  /** True when any warning is blocking — clients should not offer "Sign". */
  blocking: boolean;
  /** Operation the build endpoints would use for this destination. */
  operationType: SendOperationType;
  /** Source's spendable balance of `asset`, or undefined if the source is unfunded. */
  spendable: string | undefined;
}

/** Raw Horizon `/payments` record plus its joined parent transaction (#62). */
export interface PaymentExportRecord {
  op: StellarSdk.Horizon.ServerApi.OperationRecord;
  transaction: StellarSdk.Horizon.ServerApi.TransactionRecord | undefined;
}

/** One operation in a close-account build, for display before signing. */
export interface CloseAccountOperationSummary {
  type:
    | "cancelOffer"
    | "revokeSponsorship"
    | "convertBalance"
    | "sendBalance"
    | "removeTrustline"
    | "removeSigner"
    | "removeData"
    | "accountMerge";
  asset?: string;
  amount?: string;
  offerId?: string;
  selling?: string;
  buying?: string;
  expectedXlm?: string;
  minXlm?: string;
  signer?: string;
  name?: string;
  sponsor?: string;
  destination?: string;
}

export interface CloseAccountBuild extends UnsignedTransactionInfo {
  operations: CloseAccountOperationSummary[];
  operationCount: number;
}

export interface CloseAccountBlockingCondition {
  code: "BALANCE_NOT_DRAINED" | "SPONSORED_TRUSTLINE" | "NO_PATH";
  message: string;
}

export interface CloseAccountSimulation {
  available: boolean;
  successful?: boolean;
}

export interface CloseAccountDryRun {
  xdr: string;
  networkPassphrase: string;
  operations: CloseAccountOperationSummary[];
  operationCount: number;
  reserveRecovered: string;
  estimatedReserve: string;
  blocking: CloseAccountBlockingCondition[];
  canClose: boolean;
  simulation?: CloseAccountSimulation;
}

export interface ClaimableBalanceInfo {
  id: string;
  asset: string;
  amount: string;
  sponsor?: string;
  lastModifiedLedger: number;
  claimants: Array<{ destination: string; predicate: unknown }>;
  claimableNow: boolean;
  claimableAfter?: string;
  claimableBefore?: string;
}

export interface ClaimableBalanceList {
  balances: ClaimableBalanceInfo[];
  evaluatedAt: string;
  /** Paging token for the next page, or null on the last page. */
  next: string | null;
  hasMore: boolean;
}

export interface ClaimClaimableBalanceBuild extends UnsignedTransactionInfo {
  balanceId: string;
  asset: string;
  amount: string;
  createdTrustline: boolean;
}
