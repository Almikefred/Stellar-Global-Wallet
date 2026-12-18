/**
 * Activity-feed read operations for StellarService: the payments feed with
 * suspicious-payment heuristics (#105), the operation-level history with
 * filters (#59/#61), and the paged CSV-export iterator (#62). Functions take
 * the service as their first argument so the public API stays on
 * StellarService.
 */
import * as StellarSdk from "@stellar/stellar-sdk";
import { NotFoundError, ValidationError } from "../errors/appError";
import { config } from "../config";
import type { PaymentHistoryItem, PaymentExportRecord } from "../types/stellar";
import {
  hasPaymentFilters,
  paymentDirection,
  scanPayments,
  type PaymentFilters,
} from "./paymentFilters";
import {
  scanHistory,
  HistoryFilters,
  HistoryItem,
  HistoryPage,
  HorizonOperationLike,
  HorizonTransactionLike,
  mapOperationToHistoryItem,
} from "./transactionHistory";
import { assetKey, computePaymentFlags, parseVerifiedAssetsList } from "./paymentFlags";
import { getVerifiedAssets } from "./verifiedAssets";
import {
  isUpstreamValidationFailure,
  validateHorizonJoinedTransaction,
  validateHorizonOperationsPage,
  validateHorizonPaymentsPage,
} from "./upstreamValidation";
import { hasResponseStatus } from "./stellarErrorMapping";
import type { StellarService } from "./stellar";

/**
 * Account activity feed with suspicious-payment heuristics applied (#105).
 *
 * Backed by Horizon's `/payments` endpoint rather than `/transactions`:
 * payments carry `amount`/`asset_*`/`from`/`to` directly, which is what
 * the dust/unknown-asset heuristics need and what `getTransactions`'s
 * transaction-level records don't have. `.join("transactions")` pulls
 * each operation's parent transaction (for `memo`) into the same Horizon
 * request instead of one extra round trip per item.
 */
export async function getPaymentHistory(
  svc: StellarService,
  publicKey: string,
  options?: { limit?: number; cursor?: string; filters?: PaymentFilters }
): Promise<{
  payments: PaymentHistoryItem[];
  next: string | undefined;
  hasMore: boolean;
  scanCapped?: boolean;
}> {
  const limit = options?.limit ?? 20;
  const cursor = options?.cursor;

  if (hasPaymentFilters(options?.filters)) {
    const result = await scanPayments((c, size) => fetchPaymentPage(svc, publicKey, c, size), {
      account: publicKey,
      limit,
      cursor,
      filters: options!.filters!,
      scanCap: config.HISTORY_SCAN_CAP,
    });
    return { payments: result.items, next: result.next, hasMore: result.hasMore, scanCapped: result.scanCapped };
  }

  const payments = await fetchPaymentPage(svc, publicKey, cursor, limit);
  const last = payments[payments.length - 1];
  return {
    payments,
    next: last ? last.pagingToken : undefined,
    hasMore: payments.length === limit,
  };
}

/** One page of Horizon /payments for `publicKey`, mapped with full details. */
async function fetchPaymentPage(
  svc: StellarService,
  publicKey: string,
  cursor: string | undefined,
  limit: number
): Promise<PaymentHistoryItem[]> {
  let builder = svc.server
    .payments()
    .forAccount(publicKey)
    .join("transactions")
    .limit(limit)
    .order("desc");
  if (cursor) {
    builder = builder.cursor(cursor);
  }
  const records = validateHorizonPaymentsPage(
    await builder.call(),
    svc.maxResponseBytes
  );

  const dustThreshold = config.SPAM_DUST_THRESHOLD;
  // Curated list (#54) plus any per-deployment VERIFIED_ASSETS additions.
  const verifiedAssets = new Set([
    ...getVerifiedAssets().map((a) => assetKey(a.code, a.issuer)),
    ...parseVerifiedAssetsList(config.VERIFIED_ASSETS),
  ]);

  return Promise.all(
    records.map(async (op) => {
      const raw = op as unknown as Record<string, string | undefined>;
      // Every payment-like operation is normalised to from/to/amount/asset:
      // create_account (funder -> account, starting_balance in XLM) and
      // account_merge (account -> into) carry those under other names.
      let from = raw.from;
      let to = raw.to;
      let amount = raw.amount;
      let assetType = raw.asset_type;
      let assetCode = raw.asset_code;
      let assetIssuer = raw.asset_issuer;
      if (op.type === "create_account") {
        from = raw.funder;
        to = raw.account;
        amount = raw.starting_balance;
        assetType = "native";
      } else if (op.type === "account_merge") {
        from = raw.account;
        to = raw.into;
        assetType = "native";
      }

      // Joined above, so this resolves from the already-fetched response
      // rather than making a second Horizon request per item.
      let memo: string | undefined;
      let memoType: string | undefined;
      let fee: string | undefined;
      let successful: boolean | undefined;
      let ledger: number | undefined;
      try {
        const transaction = validateHorizonJoinedTransaction(
          await op.transaction(),
          svc.maxResponseBytes
        ) as unknown as {
          memo?: string;
          memo_type?: string;
          fee_charged?: string | number;
          successful?: boolean;
          ledger_attr?: number;
          ledger?: number;
        };
        memo = transaction.memo;
        memoType = transaction.memo_type;
        fee = transaction.fee_charged !== undefined ? String(transaction.fee_charged) : undefined;
        successful = transaction.successful;
        ledger = transaction.ledger_attr ?? (typeof transaction.ledger === "number" ? transaction.ledger : undefined);
      } catch (err) {
        if (isUpstreamValidationFailure(err)) {
          throw err;
        }
        console.warn(`[stellar] failed to read joined transaction for operation ${op.id}: ${err}`);
      }

      const flags = computePaymentFlags(
        { amount, assetType, assetCode, assetIssuer, memo },
        { dustThreshold, verifiedAssets }
      );

      const item: PaymentHistoryItem = {
        id: op.id,
        pagingToken: op.paging_token,
        type: op.type,
        transactionHash: op.transaction_hash,
        createdAt: op.created_at,
        from,
        to,
        amount,
        assetType,
        assetCode,
        assetIssuer,
        memo,
        flags,
        direction: paymentDirection({ from, to }, publicKey),
      };
      if (memoType !== undefined) item.memoType = memoType;
      if (fee !== undefined) item.feeCharged = fee;
      if (successful !== undefined) item.successful = successful;
      if (ledger !== undefined) item.ledger = ledger;
      if (raw.source_amount !== undefined) {
        item.sourceAmount = raw.source_amount;
        item.sourceAssetType = raw.source_asset_type;
        item.sourceAssetCode = raw.source_asset_code;
        item.sourceAssetIssuer = raw.source_asset_issuer;
      }
      return item;
    })
  );
}

/**
 * Display-ready, operation-level history (#59) with optional filters (#61).
 *
 * Backed by Horizon's `/accounts/:id/operations` with
 * `join=transactions` (so memo/fee/op-count arrive in the same request)
 * and `include_failed=true` (so failed transactions show up with
 * `successful: false` instead of silently disappearing). See
 * `scanHistory` for how filters interact with pagination and the scan cap.
 */
export async function getHistory(
  svc: StellarService,
  publicKey: string,
  options: { limit?: number; cursor?: string; filters?: HistoryFilters } = {}
): Promise<HistoryPage> {
  return scanHistory(
    (cursor, pageSize) => fetchHistoryPage(svc, publicKey, cursor, pageSize),
    {
      limit: options.limit ?? 20,
      cursor: options.cursor,
      filters: options.filters,
      scanCap: config.HISTORY_SCAN_CAP,
    }
  );
}

async function fetchHistoryPage(
  svc: StellarService,
  publicKey: string,
  cursor: string | undefined,
  pageSize: number
): Promise<HistoryItem[]> {
  let builder = svc.server
    .operations()
    .forAccount(publicKey)
    .join("transactions")
    .includeFailed(true)
    .limit(pageSize)
    .order("desc");
  if (cursor) {
    builder = builder.cursor(cursor);
  }

  let records: StellarSdk.Horizon.ServerApi.OperationRecord[];
  try {
    records = validateHorizonOperationsPage(
      await builder.call(),
      svc.maxResponseBytes
    );
  } catch (err) {
    if (hasResponseStatus(err, 404)) {
      throw new NotFoundError(`Account ${publicKey} was not found on Horizon`, "ACCOUNT_NOT_FOUND");
    }
    if (hasResponseStatus(err, 400) && cursor) {
      throw new ValidationError([
        { location: "query", message: "cursor is not a valid history cursor", path: "cursor", value: cursor },
      ]);
    }
    throw err;
  }

  return Promise.all(
    records.map(async (op) => {
      // Joined above, so this resolves from the already-fetched response
      // rather than making a second Horizon request per item.
      let tx: HorizonTransactionLike | undefined;
      try {
        tx = validateHorizonJoinedTransaction(
          await op.transaction(),
          svc.maxResponseBytes
        ) as unknown as HorizonTransactionLike;
      } catch (err) {
        if (isUpstreamValidationFailure(err)) {
          throw err;
        }
        console.warn(`[stellar] failed to read joined transaction for operation ${op.id}: ${err}`);
      }
      return mapOperationToHistoryItem(op as unknown as HorizonOperationLike, tx, publicKey);
    })
  );
}

// ---------------------------------------------------------------------------
//  Issue #62 – Paged payment iterator for CSV export
// ---------------------------------------------------------------------------
// Yields one Horizon page at a time (newest first) so the caller can stream
// rows out and drop each page before fetching the next — memory stays
// bounded by `pageSize` no matter how large the export is. Stops once the
// page reaches records older than `from`; records newer than `to` are
// skipped (Horizon's /payments has no date filter, only cursors).
// ---------------------------------------------------------------------------

export async function* iteratePaymentsForExport(
  svc: StellarService,
  publicKey: string,
  options: { from: Date; to: Date; pageSize?: number }
): AsyncGenerator<PaymentExportRecord[]> {
  const pageSize = options.pageSize ?? 200;
  const fromMs = options.from.getTime();
  const toMs = options.to.getTime();
  let cursor: string | undefined;

  for (;;) {
    let builder = svc.server
      .payments()
      .forAccount(publicKey)
      .join("transactions")
      .limit(pageSize)
      .order("desc");
    if (cursor) builder = builder.cursor(cursor);

    const records = validateHorizonPaymentsPage(
      await builder.call(),
      svc.maxResponseBytes
    );
    if (records.length === 0) return;

    const batch: PaymentExportRecord[] = [];
    let reachedStart = false;
    for (const op of records) {
      const createdMs = Date.parse(op.created_at);
      if (createdMs > toMs) continue;
      if (createdMs < fromMs) {
        reachedStart = true;
        break;
      }
      let transaction: StellarSdk.Horizon.ServerApi.TransactionRecord | undefined;
      try {
        transaction = validateHorizonJoinedTransaction(
          await op.transaction(),
          svc.maxResponseBytes
        );
      } catch (err) {
        if (isUpstreamValidationFailure(err)) {
          throw err;
        }
        console.warn(`[stellar] failed to read joined transaction for operation ${op.id}: ${err}`);
      }
      batch.push({ op, transaction });
    }

    if (batch.length > 0) yield batch;
    if (reachedStart || records.length < pageSize) return;
    cursor = records[records.length - 1].paging_token;
  }
}
