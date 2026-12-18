/**
 * Horizon read operations for StellarService: account/balance lookups,
 * transaction and payment history pages, path finding, and the shared
 * account/fee loaders the build modules reuse. Functions take the service
 * as their first argument so the public API stays on StellarService.
 */
import * as StellarSdk from "@stellar/stellar-sdk";
import { NotFoundError } from "../errors/appError";
import type { TransactionDetail, TransactionSummary } from "@stellar-global-wallet/types";
import {
  explorerTxUrl,
  HorizonTransactionLike,
  HorizonOperationLike,
  mapOperationToHistoryItem,
  stroopsToXlm,
} from "./transactionHistory";
import {
  isUpstreamValidationFailure,
  validateHorizonAccount,
  validateHorizonAccountBalances,
  validateHorizonAccountThresholds,
  validateHorizonBaseFee,
  validateHorizonOperationsPage,
  validateHorizonPathsPage,
  validateHorizonTransactionDetail,
  validateHorizonTransactionsPage,
} from "./upstreamValidation";
import { accountRequiresMemo, parseAsset } from "./stellarAssets";
import {
  hasResponseStatus,
  translateHorizonTransportError,
} from "./stellarErrorMapping";
import { SourceAccountNotFoundError } from "./stellarErrors";
import type { StellarService } from "./stellar";

export async function getAccount(svc: StellarService, publicKey: string) {
  try {
    return validateHorizonAccount(
      await svc.server.loadAccount(publicKey),
      svc.maxResponseBytes
    );
  } catch (err) {
    if (hasResponseStatus(err, 404)) {
      throw new NotFoundError(`Account ${publicKey} was not found on Horizon`, "ACCOUNT_NOT_FOUND");
    }
    throw translateHorizonTransportError(err);
  }
}

/** Like `getAccount`, but resolves to `null` instead of throwing on 404. */
export async function loadAccountOrNull(
  svc: StellarService,
  publicKey: string
): Promise<StellarSdk.Horizon.AccountResponse | null> {
  try {
    return validateHorizonAccount(
      await svc.server.loadAccount(publicKey),
      svc.maxResponseBytes
    );
  } catch (err) {
    if (hasResponseStatus(err, 404)) return null;
    throw translateHorizonTransportError(err);
  }
}

export async function getBalances(
  svc: StellarService,
  publicKey: string
): Promise<Record<string, string>> {
  const account = await getAccount(svc, publicKey);
  const balances = validateHorizonAccountBalances(account, svc.maxResponseBytes);
  const result: Record<string, string> = {};
  for (const b of balances) {
    if (b.asset_type === "native") result["XLM"] = b.balance;
    else if (b.asset_type === "credit_alphanum4" || b.asset_type === "credit_alphanum12") {
      result[b.asset_code] = b.balance;
    }
  }
  return result;
}

export async function getTransactions(
  svc: StellarService,
  publicKey: string,
  optionsOrLimit?: { limit?: number; cursor?: string } | number
): Promise<
  | {
      transactions: TransactionSummary[];
      next: string | undefined;
      hasMore: boolean;
    }
  | TransactionSummary[]
> {
  let limit = 20;
  let cursor: string | undefined;
  if (typeof optionsOrLimit === "number") {
    limit = optionsOrLimit;
  } else if (typeof optionsOrLimit === "object" && optionsOrLimit !== null) {
    limit = optionsOrLimit.limit ?? 20;
    cursor = optionsOrLimit.cursor;
  }

  let builder = svc.server
    .transactions()
    .forAccount(publicKey)
    .limit(limit)
    .order("desc");
  if (cursor) {
    builder = builder.cursor(cursor);
  }
  const records = validateHorizonTransactionsPage(
    await builder.call(),
    svc.maxResponseBytes
  );
  const transactions: TransactionSummary[] = records.records.map((tx) => ({
    id: tx.id,
    hash: tx.hash,
    ledger: tx.ledger_attr,
    created_at: tx.created_at,
    operation_count: tx.operation_count,
    memo: tx.memo,
  }));
  const lastRecord = records.records[records.records.length - 1];
  const result = {
    transactions,
    next: lastRecord ? lastRecord.paging_token : undefined,
    hasMore: records.records.length === limit,
  };

  if (typeof optionsOrLimit === "number") {
    return transactions;
  }
  return result;
}

/**
 * One transaction by hash with its decoded operations (#60). Operation
 * `direction`/`counterparty` are computed relative to `perspective`
 * (defaults to the transaction's source account).
 */
export async function getTransactionDetail(
  svc: StellarService,
  hash: string,
  perspective?: string
): Promise<TransactionDetail> {
  let tx: StellarSdk.Horizon.ServerApi.TransactionRecord;
  try {
    tx = validateHorizonTransactionDetail(
      await svc.server.transactions().transaction(hash).call(),
      svc.maxResponseBytes
    );
  } catch (err) {
    if (hasResponseStatus(err, 404)) {
      throw new NotFoundError(`Transaction ${hash} was not found on Horizon`, "TRANSACTION_NOT_FOUND");
    }
    throw err;
  }

  // A transaction has at most 100 operations, so one 200-record page
  // always covers it.
  const opsRecords = validateHorizonOperationsPage(
    await svc.server
      .operations()
      .forTransaction(hash)
      .includeFailed(true)
      .limit(200)
      .call(),
    svc.maxResponseBytes
  );

  const viewer = perspective ?? tx.source_account;
  const txLike = tx as unknown as HorizonTransactionLike;
  return {
    hash: tx.hash,
    ledger: tx.ledger_attr,
    createdAt: tx.created_at,
    successful: tx.successful,
    sourceAccount: tx.source_account,
    feeAccount: tx.fee_account,
    fee: stroopsToXlm(tx.fee_charged),
    maxFee: stroopsToXlm(tx.max_fee),
    memo: tx.memo ?? null,
    memoType: tx.memo_type,
    operationCount: tx.operation_count,
    perspective: viewer,
    operations: opsRecords.map((op) =>
      mapOperationToHistoryItem(op as unknown as HorizonOperationLike, txLike, viewer)
    ),
    explorerUrl: explorerTxUrl(svc.networkPassphrase, tx.hash),
  };
}

/**
 * Check whether a destination account requires a memo (SEP-29).
 * Accounts signal memo requirements by storing a data entry with the key
 * "config.memo_required" set to the value "MQ==". This is the standard
 * on-chain mechanism used by exchanges and custodial wallets.
 */
export async function destinationRequiresMemo(
  svc: StellarService,
  publicKey: string
): Promise<boolean> {
  try {
    const account = await getAccount(svc, publicKey);
    return accountRequiresMemo(account);
  } catch (err) {
    if (isUpstreamValidationFailure(err)) {
      throw err;
    }
    // If the account doesn't exist on the network, we can't check —
    // let the send proceed and Horizon will reject if needed.
    return false;
  }
}

/** Current per-operation fee from Horizon, falling back to the protocol minimum if unreachable. */
export async function currentBaseFee(svc: StellarService): Promise<string> {
  try {
    const fee = validateHorizonBaseFee(
      await svc.server.fetchBaseFee(),
      svc.maxResponseBytes
    );
    return String(fee);
  } catch (err) {
    if (isUpstreamValidationFailure(err)) {
      throw err;
    }
    return StellarSdk.BASE_FEE;
  }
}

/** Loads the source account for a build, or throws SOURCE_ACCOUNT_NOT_FOUND if it isn't funded. */
export async function loadSourceAccount(
  svc: StellarService,
  sourcePublicKey: string
): Promise<StellarSdk.Account> {
  const account = await loadAccountOrNull(svc, sourcePublicKey);
  if (!account) throw new SourceAccountNotFoundError(sourcePublicKey);
  return new StellarSdk.Account(account.accountId(), account.sequenceNumber());
}

/**
 * Returns threshold information for the given account so callers can
 * determine how many additional signers are required before a
 * multi-sig transaction can be submitted.
 */
export async function getAccountThresholds(
  svc: StellarService,
  publicKey: string
): Promise<{
  lowThreshold: number;
  mediumThreshold: number;
  highThreshold: number;
  signers: Array<{ key: string; weight: number }>;
}> {
  const account = await getAccount(svc, publicKey);
  const validated = validateHorizonAccountThresholds(account, svc.maxResponseBytes);
  return {
    lowThreshold: validated.thresholds.low_threshold,
    mediumThreshold: validated.thresholds.med_threshold,
    highThreshold: validated.thresholds.high_threshold,
    signers: (validated.signers ?? []).map((s) => ({ key: s.key, weight: s.weight })),
  };
}

// ---------------------------------------------------------------------------
//  Issue #7 helper – Horizon path-finding
// ---------------------------------------------------------------------------
// Uses the flat `strictSendPaths(sourceAsset, sourceAmount, destination)` /
// `strictReceivePaths(source, destinationAsset, destinationAmount)` methods
// on `Horizon.Server` (issue #70) — there is no chained `.paths().strictSend()`
// builder in @stellar/stellar-sdk.
// ---------------------------------------------------------------------------

export async function findStrictSendPaths(
  svc: StellarService,
  params: {
    sourceAmount: string;
    sourceAsset?: string;
    destinationAsset: string;
    destinationPublicKey?: string;
  }
): Promise<unknown[]> {
  const { sourceAmount, sourceAsset, destinationAsset, destinationPublicKey } = params;
  const srcAsset = sourceAsset ? parseAsset(sourceAsset) : StellarSdk.Asset.native();
  const destAst = parseAsset(destinationAsset);
  const destination = destinationPublicKey ?? [destAst];

  const query = svc.server.strictSendPaths(srcAsset, sourceAmount, destination).limit(5);

  return validateHorizonPathsPage(
    await query.call(),
    "strictSendPaths",
    svc.maxResponseBytes
  );
}

export async function findStrictReceivePaths(
  svc: StellarService,
  params: {
    destinationAmount: string;
    destinationAsset: string;
    sourceAsset?: string;
    destinationPublicKey?: string;
  }
): Promise<unknown[]> {
  const { destinationAmount, destinationAsset, sourceAsset, destinationPublicKey } = params;
  const destAst = parseAsset(destinationAsset);
  const srcAsset = sourceAsset ? parseAsset(sourceAsset) : StellarSdk.Asset.native();
  const source = destinationPublicKey ?? [srcAsset];

  const query = svc.server.strictReceivePaths(source, destAst, destinationAmount).limit(5);

  return validateHorizonPathsPage(
    await query.call(),
    "strictReceivePaths",
    svc.maxResponseBytes
  );
}
