import * as StellarSdk from "@stellar/stellar-sdk";
import { AppError, HorizonError, NotFoundError, ValidationError } from "../errors/appError";
import { isGAddress as _isGAddress } from "../utils/stellarAddress";
import { config } from "../config";
import { validatePathAssets } from "../validation/stellarAsset";
import { AccountLock, InProcessAccountLock } from "./locks/accountLock";
import {
  DestinationNotFundedError,
  DestinationTrustlineError,
  MemoRequiredError,
  NonRetryableHorizonError,
  PathExpiredError,
  SequenceConflictError,
  SourceAccountNotFoundError,
  TransactionAlreadySubmittedError,
  TransactionExpiredError,
} from "./stellarErrors";
import {
  assertNotExpired,
  baseAccountId,
  BUILD_TIMEOUT_SECONDS,
  describeUnsignedTransaction,
  ParsedSignedTransaction,
  parseSignedTransaction,
  SubmitSignedPending,
  SubmitSignedResult,
  UnsignedTransactionInfo,
} from "./transactionEnvelope";
import type { TransactionDetail, TransactionSummary } from "@stellar-global-wallet/types";
import { fromStroops, toStroops } from "../utils/stroops";
import type { SubmissionTracker, SubmittedEnvelope } from "./submissionTracker";
import {
  hasPaymentFilters,
  paymentDirection,
  scanPayments,
  type PaymentDirection,
  type PaymentFilters,
} from "./paymentFilters";
import { isGAddress } from "../utils/stellarAddress";
import { DEFAULT_SLIPPAGE_BPS, maxSendAfterSlippage, minReceiveAfterSlippage } from "../utils/slippage";
import { assetKey, computePaymentFlags, parseVerifiedAssetsList, PaymentFlag } from "./paymentFlags";
import {
  explorerTxUrl,
  HistoryFilters,
  HistoryItem,
  HistoryPage,
  HorizonOperationLike,
  HorizonTransactionLike,
  mapOperationToHistoryItem,
  scanHistory,
  stroopsToXlm,
} from "./transactionHistory";
import { getVerifiedAssets } from "./verifiedAssets";
import { BuildIntent, BuiltTransactionRegistry } from "./builtTransactions";
import {
  DEFAULT_UPSTREAM_MAX_RESPONSE_BYTES,
  installUpstreamHttpGuards,
  isUpstreamValidationFailure,
  UpstreamValidationError,
  ValidatedHorizonBalanceLine,
  validateHorizonAccount,
  validateHorizonAccountBalances,
  validateHorizonAccountReserves,
  validateHorizonAccountThresholds,
  validateHorizonBaseFee,
  validateHorizonJoinedTransaction,
  validateHorizonOperationsPage,
  validateHorizonPathsPage,
  validateHorizonPaymentsPage,
  validateHorizonSubmitResponse,
  validateHorizonTransactionDetail,
  validateHorizonTransactionLookup,
  validateHorizonTransactionsPage,
} from "./upstreamValidation";

// Re-exported for backward compatibility — this used to be declared locally
// here. The canonical definition now lives in packages/types (issue #107)
// so it can be shared with future SDK/client packages.
export type { TransactionSummary };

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

/**
 * Minimum starting balance for a brand-new account: the base reserve (0.5
 * XLM) x 2 base entries. `createAccount` with less than this fails on-chain
 * with `op_low_reserve` (#65).
 */
export const MIN_STARTING_BALANCE = "1";

/** Base reserve per ledger entry, in XLM. */
const BASE_RESERVE = "0.5";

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

/** Maximum number of tx_bad_seq retries before giving up. */
const MAX_SEQ_RETRIES = 3;

/** Upper bound on a fee-bump's per-operation fee (1 XLM) — guards against typos. */
export const MAX_FEE_BUMP_STROOPS_PER_OP = 10_000_000;

/** How many ms to pause between retries (exponential back-off seed). */
const RETRY_BASE_DELAY_MS = 200;

/** Path payment result codes that mean "the quote no longer holds" rather than a deterministic failure. */
const PATH_EXPIRED_OPERATION_CODES = ["op_too_few_offers", "op_under_dest_min", "op_over_source_max"];

export interface StellarServiceOptions {
  horizonUrl?: string;
  networkPassphrase?: string;
  /** Cap on Horizon response bodies (defaults to HORIZON_MAX_RESPONSE_BYTES). */
  maxResponseBytes?: number;
}

export class StellarService {
  private server: StellarSdk.Horizon.Server;
  private networkPassphrase: string;
  private readonly accountLock: AccountLock;
  /**
   * #194 — when set, every build is recorded and `submitSigned` refuses
   * envelopes that don't match a recorded build. Production wiring
   * (index.ts) always sets it; unit tests that don't care leave it null.
   */
  private readonly builtTxs: BuiltTransactionRegistry | null;
  private readonly maxResponseBytes: number;
  private tracker: SubmissionTracker | null = null;

  constructor(
    accountLock: AccountLock = new InProcessAccountLock(),
    builtTxs: BuiltTransactionRegistry | null = null,
    options: StellarServiceOptions = {}
  ) {
    const horizonUrl = options.horizonUrl ?? config.HORIZON_URL;
    this.networkPassphrase = options.networkPassphrase ?? config.NETWORK_PASSPHRASE;
    this.server = new StellarSdk.Horizon.Server(horizonUrl, {
      allowHttp: horizonUrl.startsWith("http://"),
    });
    this.maxResponseBytes =
      options.maxResponseBytes ?? config.HORIZON_MAX_RESPONSE_BYTES;
    this.accountLock = accountLock;
    this.builtTxs = builtTxs;
    installUpstreamHttpGuards(
      "horizon",
      (this.server as unknown as { httpClient?: unknown }).httpClient,
      this.maxResponseBytes
    );
  }

  /** Record an unsigned transaction a build endpoint is about to return (#194). */
  protected async recordBuilt(tx: StellarSdk.Transaction, intent: BuildIntent): Promise<void> {
    if (this.builtTxs) await this.builtTxs.record(tx, intent);
  }

  generateKeypair(): StellarSdk.Keypair {
    return StellarSdk.Keypair.random();
  }

  async getAccount(publicKey: string) {
    try {
      return validateHorizonAccount(
        await this.server.loadAccount(publicKey),
        this.maxResponseBytes
      );
    } catch (err) {
      if (hasResponseStatus(err, 404)) {
        throw new NotFoundError(`Account ${publicKey} was not found on Horizon`, "ACCOUNT_NOT_FOUND");
      }
      throw translateHorizonTransportError(err);
    }
  }

  /** Like `getAccount`, but resolves to `null` instead of throwing on 404. */
  async loadAccountOrNull(publicKey: string): Promise<StellarSdk.Horizon.AccountResponse | null> {
    try {
      return validateHorizonAccount(
        await this.server.loadAccount(publicKey),
        this.maxResponseBytes
      );
    } catch (err) {
      if (hasResponseStatus(err, 404)) return null;
      throw translateHorizonTransportError(err);
    }
  }

  /**
   * Builds an unsigned changeTrust transaction and reports its reserve impact.
   * The spendable balance uses the same reserve/liability calculation as the
   * payment precheck and includes one transaction fee.
   */
  async buildTrustlineTransaction(params: {
    account: string;
    asset: { code: string; issuer: string };
    limit?: string;
  }): Promise<{
    xdr: string;
    networkPassphrase: string;
    reserveDelta: "0.5" | "-0.5" | "0";
    spendableXlmAfter: string;
  }> {
    const { account: accountId, asset: assetInfo } = params;
    const limit = params.limit ?? "922337203685.4775807";

    if (
      !/^[A-Za-z0-9]{1,12}$/.test(assetInfo.code) ||
      assetInfo.code.toUpperCase() === "XLM" ||
      !isGAddress(assetInfo.issuer) ||
      !/^\d+(?:\.\d{1,7})?$/.test(limit)
    ) {
      throw new AppError("Trustline details are invalid", {
        code: "VALIDATION_ERROR",
        status: 400,
      });
    }

    const limitStroops = BigInt(toStroops(limit));
    const isRemoval = limitStroops === 0n;
    if ((!isRemoval && limitStroops <= 0n) || limitStroops > 9223372036854775807n) {
      throw new AppError("Trustline limit is outside the supported range", {
        code: "VALIDATION_ERROR",
        status: 400,
      });
    }

    if (assetInfo.issuer === accountId) {
      throw new AppError("An account cannot create a trustline to itself", {
        code: "VALIDATION_ERROR",
        status: 400,
      });
    }

    if (!(await this.loadAccountOrNull(assetInfo.issuer))) {
      throw new NotFoundError("The asset issuer account was not found", "ASSET_ISSUER_NOT_FOUND");
    }

    const sourceAccount = await this.getAccount(accountId);
    const validatedSource = validateHorizonAccountReserves(sourceAccount, this.maxResponseBytes);
    const asset = new StellarSdk.Asset(assetInfo.code, assetInfo.issuer);
    const trustline = validatedSource.balances.find(
      (
        balance
      ): balance is Extract<
        ValidatedHorizonBalanceLine,
        { asset_type: "credit_alphanum4" | "credit_alphanum12" }
      > =>
        (balance.asset_type === "credit_alphanum4" ||
          balance.asset_type === "credit_alphanum12") &&
        balance.asset_code === assetInfo.code &&
        balance.asset_issuer === assetInfo.issuer
    );

    if (isRemoval && !trustline) {
      throw new NotFoundError("The account does not have this trustline", "TRUSTLINE_NOT_FOUND");
    }
    if (isRemoval && trustline && BigInt(toStroops(trustline.balance)) > 0n) {
      throw new AppError("The trustline must have a zero balance before removal", {
        code: "TRUSTLINE_HAS_BALANCE",
        status: 409,
      });
    }

    const currentSpendable = BigInt(
      toStroops(
        spendableBalance(sourceAccount, StellarSdk.Asset.native(), this.maxResponseBytes) ?? "0"
      )
    );
    const removalReleasesReserve =
      isRemoval && (!trustline?.sponsor || trustline.sponsor === accountId);
    const reserveDelta = removalReleasesReserve ? -5000000n : trustline ? 0n : 5000000n;
    const spendableAfter = currentSpendable - reserveDelta;
    if (spendableAfter < 0n) {
      throw new AppError("The account does not have enough XLM for the trustline reserve", {
        code: "INSUFFICIENT_RESERVE",
        status: 422,
      });
    }

    const transaction = new StellarSdk.TransactionBuilder(sourceAccount, {
      fee: StellarSdk.BASE_FEE,
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(StellarSdk.Operation.changeTrust({ asset, limit: isRemoval ? "0" : limit }))
      .setTimeout(180)
      .build();
    await this.recordBuilt(transaction, {
      kind: "trustline",
      params: { account: accountId, asset: `${assetInfo.code}:${assetInfo.issuer}`, limit: isRemoval ? "0" : limit },
    });

    return {
      xdr: transaction.toXDR(),
      networkPassphrase: this.networkPassphrase,
      reserveDelta: reserveDelta === 0n ? "0" : isRemoval ? "-0.5" : "0.5",
      spendableXlmAfter: fromStroops(spendableAfter),
    };
  }

  async getBalances(publicKey: string): Promise<Record<string, string>> {
    const account = await this.getAccount(publicKey);
    const balances = validateHorizonAccountBalances(account, this.maxResponseBytes);
    const result: Record<string, string> = {};
    for (const b of balances) {
      if (b.asset_type === "native") result["XLM"] = b.balance;
      else if (b.asset_type === "credit_alphanum4" || b.asset_type === "credit_alphanum12") {
        result[b.asset_code] = b.balance;
      }
    }
    return result;
  }

  async getTransactions(
    publicKey: string,
    options?: { limit?: number; cursor?: string }
  ): Promise<{
    transactions: TransactionSummary[];
    next: string | undefined;
    hasMore: boolean;
  }>;
  async getTransactions(publicKey: string, limit: number): Promise<TransactionSummary[]>;
  async getTransactions(
    publicKey: string,
    optionsOrLimit?: { limit?: number; cursor?: string } | number
  ) {
    let limit = 20;
    let cursor: string | undefined;
    if (typeof optionsOrLimit === "number") {
      limit = optionsOrLimit;
    } else if (typeof optionsOrLimit === "object" && optionsOrLimit !== null) {
      limit = optionsOrLimit.limit ?? 20;
      cursor = optionsOrLimit.cursor;
    }

    let builder = this.server
      .transactions()
      .forAccount(publicKey)
      .limit(limit)
      .order("desc");
    if (cursor) {
      builder = builder.cursor(cursor);
    }
    const records = validateHorizonTransactionsPage(
      await builder.call(),
      this.maxResponseBytes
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
   * Account activity feed with suspicious-payment heuristics applied (#105).
   *
   * Backed by Horizon's `/payments` endpoint rather than `/transactions`:
   * payments carry `amount`/`asset_*`/`from`/`to` directly, which is what
   * the dust/unknown-asset heuristics need and what `getTransactions`'s
   * transaction-level records don't have. `.join("transactions")` pulls
   * each operation's parent transaction (for `memo`) into the same Horizon
   * request instead of one extra round trip per item.
   */
  async getPaymentHistory(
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
      const result = await scanPayments((c, size) => this.fetchPaymentPage(publicKey, c, size), {
        account: publicKey,
        limit,
        cursor,
        filters: options!.filters!,
        scanCap: config.HISTORY_SCAN_CAP,
      });
      return { payments: result.items, next: result.next, hasMore: result.hasMore, scanCapped: result.scanCapped };
    }

    const payments = await this.fetchPaymentPage(publicKey, cursor, limit);
    const last = payments[payments.length - 1];
    return {
      payments,
      next: last ? last.pagingToken : undefined,
      hasMore: payments.length === limit,
    };
  }

  /** One page of Horizon /payments for `publicKey`, mapped with full details. */
  private async fetchPaymentPage(
    publicKey: string,
    cursor: string | undefined,
    limit: number
  ): Promise<PaymentHistoryItem[]> {
    let builder = this.server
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
      this.maxResponseBytes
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
            this.maxResponseBytes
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
  async getHistory(
    publicKey: string,
    options: { limit?: number; cursor?: string; filters?: HistoryFilters } = {}
  ): Promise<HistoryPage> {
    return scanHistory(
      (cursor, pageSize) => this.fetchHistoryPage(publicKey, cursor, pageSize),
      {
        limit: options.limit ?? 20,
        cursor: options.cursor,
        filters: options.filters,
        scanCap: config.HISTORY_SCAN_CAP,
      }
    );
  }

  private async fetchHistoryPage(
    publicKey: string,
    cursor: string | undefined,
    pageSize: number
  ): Promise<HistoryItem[]> {
    let builder = this.server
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
        this.maxResponseBytes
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
            this.maxResponseBytes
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

  /**
   * One transaction by hash with its decoded operations (#60). Operation
   * `direction`/`counterparty` are computed relative to `perspective`
   * (defaults to the transaction's source account).
   */
  async getTransactionDetail(hash: string, perspective?: string): Promise<TransactionDetail> {
    let tx: StellarSdk.Horizon.ServerApi.TransactionRecord;
    try {
      tx = validateHorizonTransactionDetail(
        await this.server.transactions().transaction(hash).call(),
        this.maxResponseBytes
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
      await this.server
        .operations()
        .forTransaction(hash)
        .includeFailed(true)
        .limit(200)
        .call(),
      this.maxResponseBytes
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
      explorerUrl: explorerTxUrl(this.networkPassphrase, tx.hash),
    };
  }

  /**
   * Check whether a destination account requires a memo (SEP-29).
   * Accounts signal memo requirements by storing a data entry with the key
   * "config.memo_required" set to the value "MQ==". This is the standard
   * on-chain mechanism used by exchanges and custodial wallets.
   */
  async destinationRequiresMemo(publicKey: string): Promise<boolean> {
    try {
      const account = await this.getAccount(publicKey);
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
  // ---------------------------------------------------------------------------
  //  Issue #9 – Automatic resubmission after tx_bad_seq
  // ---------------------------------------------------------------------------
  // When Horizon rejects a submission with tx_bad_seq the source account's
  // sequence number moved between read and submission.  Rather than surfacing
  // a raw error we re-fetch the account, rebuild the transaction from the
  // fresh sequence number and try again – bounded to MAX_SEQ_RETRIES attempts
  // with exponential back-off.  Any *other* Horizon result code (e.g.
  // op_underfunded) is never retried because it indicates a deterministic
  // failure that a fresh sequence number cannot fix.
  // ---------------------------------------------------------------------------

  private async submitWithSeqRetry(
    sourcePublicKey: string,
    sourceKeypair: StellarSdk.Keypair,
    methodName: string,
    buildTransactionBuilder: (
      account: ConstructorParameters<typeof StellarSdk.TransactionBuilder>[0]
    ) => StellarSdk.TransactionBuilder
  ) {
    return this.accountLock.withLock(sourcePublicKey, async () => {
      let lastAttemptError: unknown;
      for (let attempt = 0; attempt <= MAX_SEQ_RETRIES; attempt++) {
        if (attempt > 0) {
          const delay = RETRY_BASE_DELAY_MS * Math.pow(2, attempt - 1);
          const prefix = methodName === "sendPayment" ? "" : `${methodName} `;
          const suffix = methodName === "sendPayment" ? " before resubmit" : "";
          console.log(
            `[stellar] ${prefix}tx_bad_seq retry ${attempt}/${MAX_SEQ_RETRIES} ` +
              `for ${sourcePublicKey} — waiting ${delay}ms${suffix}`
          );
          await new Promise((r) => setTimeout(r, delay));
        }

        const sourceAccount = await this.getAccount(sourcePublicKey);
        const builder = buildTransactionBuilder(sourceAccount);
        const tx = builder.build();
        tx.sign(sourceKeypair);

        try {
          const result = validateHorizonSubmitResponse(
            await this.server.submitTransaction(tx),
            this.maxResponseBytes
          );
          if (attempt > 0) {
            const prefix = methodName === "sendPayment" ? "" : `${methodName} `;
            console.log(
              `[stellar] ${prefix}tx_bad_seq retry ${attempt}/${MAX_SEQ_RETRIES} ` +
                `succeeded for ${sourcePublicKey}`
            );
          }
          return result;
        } catch (err) {
          if (isTxBadSeq(err) && attempt < MAX_SEQ_RETRIES) {
            lastAttemptError = err;
            continue;
          }
          throw translateSubmissionError(err, sourcePublicKey);
        }
      }
      throw translateSubmissionError(lastAttemptError, sourcePublicKey);
    });
  }

  async sendPayment(params: {
    sourceSecretKey: string;
    destinationPublicKey: string;
    amount: string;
    asset?: string;
    memo?: string;
  }) {
    const { sourceSecretKey, destinationPublicKey, amount, asset, memo } = params;
    const sourceKeypair = StellarSdk.Keypair.fromSecret(sourceSecretKey);
    const sourcePublicKey = sourceKeypair.publicKey();

    // SEP-29: check whether the destination account requires a memo before
    // building the transaction. This prevents accidental fund loss when
    // sending to custodial/exchange accounts that rely on the memo to
    // credit the deposit.
    assertMemoProvided(
      destinationPublicKey,
      await this.destinationRequiresMemo(destinationPublicKey),
      memo
    );

    // #65 — an unfunded destination needs createAccount, not payment.
    const { operation } = await this.resolveSendOperation(destinationPublicKey, asset, amount);

    // Two concurrent sends from the same source account both read the same
    // starting sequence number and race on submission: the loser gets a
    // bare Horizon tx_bad_seq. Serializing per source account here — load
    // account, build, sign, submit as one atomic unit of work — means each
    // submission always starts from the sequence number left behind by the
    // previous one instead of a stale read. See docs/concurrency.md for
    // why this only holds within a single process and what closes the gap
    // across multiple instances.
    return this.submitWithSeqRetry(
      sourcePublicKey,
      sourceKeypair,
      "sendPayment",
      (sourceAccount) => {
        const builder = new StellarSdk.TransactionBuilder(sourceAccount, {
          fee: StellarSdk.BASE_FEE,
          networkPassphrase: this.networkPassphrase,
        })
          .addOperation(operation)
          .setTimeout(30);
        if (memo) builder.addMemo(StellarSdk.Memo.text(memo));
        return builder;
      }
    );
  }

  // ---------------------------------------------------------------------------
  //  Issue #65 – createAccount for unfunded destinations
  // ---------------------------------------------------------------------------
  // A classic `payment` to an account that doesn't exist fails on-chain with
  // `op_no_destination` (after the fee is charged). The only way to send to a
  // new address is `createAccount`, which can only carry native XLM and needs
  // at least MIN_STARTING_BALANCE. The build/send paths call this to pick the
  // right operation automatically; anything else is rejected up-front with
  // DESTINATION_NOT_FUNDED instead of a wasted fee.
  // ---------------------------------------------------------------------------

  async resolveSendOperation(
    destinationPublicKey: string,
    asset: string | undefined,
    amount: string
  ): Promise<{ operation: StellarSdk.xdr.Operation; operationType: SendOperationType }> {
    const stellarAsset = parseAsset(asset);
    const destination = await this.loadAccountOrNull(destinationPublicKey);

    if (destination) {
      return {
        operationType: "payment",
        operation: StellarSdk.Operation.payment({
          destination: destinationPublicKey,
          asset: stellarAsset,
          amount,
        }),
      };
    }

    if (!stellarAsset.isNative()) {
      throw new DestinationNotFundedError(
        `Destination account ${destinationPublicKey} does not exist. Only XLM can be sent to a ` +
          `new account (at least ${MIN_STARTING_BALANCE} XLM, via createAccount).`,
        {
          reason: "NON_NATIVE_ASSET",
          destination: destinationPublicKey,
          minimumStartingBalance: MIN_STARTING_BALANCE,
        }
      );
    }

    if (toStroops(amount) < toStroops(MIN_STARTING_BALANCE)) {
      throw new DestinationNotFundedError(
        `Destination account ${destinationPublicKey} does not exist. Creating it requires a ` +
          `starting balance of at least ${MIN_STARTING_BALANCE} XLM.`,
        {
          reason: "BELOW_MINIMUM_STARTING_BALANCE",
          destination: destinationPublicKey,
          minimumStartingBalance: MIN_STARTING_BALANCE,
        }
      );
    }

    return {
      operationType: "createAccount",
      operation: StellarSdk.Operation.createAccount({
        destination: destinationPublicKey,
        startingBalance: amount,
      }),
    };
  }

  // ---------------------------------------------------------------------------
  //  Issue #1 – Unsigned payment XDR for client-side signing
  // ---------------------------------------------------------------------------
  // Non-custodial counterpart to `sendPayment`: runs the same destination
  // checks (SEP-29 memo, createAccount for unfunded destinations) but only
  // returns the unsigned envelope. Nothing is submitted, so no lock is taken
  // and no sequence number is reserved — two builds in a row return the same
  // sequence; whichever is signed and submitted first wins.
  // ---------------------------------------------------------------------------

  async buildPayment(params: {
    sourcePublicKey: string;
    destinationPublicKey: string;
    amount: string;
    asset?: string;
    memo?: string;
  }): Promise<UnsignedTransactionInfo & { operationType: SendOperationType }> {
    const { sourcePublicKey, destinationPublicKey, amount, asset, memo } = params;
    const sourceAccount = await this.loadSourceAccount(sourcePublicKey);

    // Lookups run against the underlying G... account when the destination
    // is muxed; only the payment operation carries the M... address.
    const baseDestination = baseAccountId(destinationPublicKey);
    assertMemoProvided(baseDestination, await this.destinationRequiresMemo(baseDestination), memo);

    const resolved = await this.resolveSendOperation(baseDestination, asset, amount);
    const operation =
      resolved.operationType === "payment" && baseDestination !== destinationPublicKey
        ? StellarSdk.Operation.payment({
            destination: destinationPublicKey,
            asset: parseAsset(asset),
            amount,
          })
        : resolved.operation;

    const builder = new StellarSdk.TransactionBuilder(sourceAccount, {
      fee: await this.currentBaseFee(),
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(operation)
      .setTimeout(BUILD_TIMEOUT_SECONDS);
    if (memo) builder.addMemo(StellarSdk.Memo.text(memo));

    const tx = builder.build();
    await this.recordBuilt(tx, {
      kind: "payment",
      params: {
        sourcePublicKey,
        destinationPublicKey,
        amount,
        asset: asset ?? "XLM",
        operationType: resolved.operationType,
        ...(memo ? { memo } : {}),
      },
    });
    return {
      ...describeUnsignedTransaction(tx, this.networkPassphrase),
      operationType: resolved.operationType,
    };
  }

  // ---------------------------------------------------------------------------
  //  Issue #2 – Submit a client-signed envelope
  // ---------------------------------------------------------------------------
  // The client signed a specific sequence number, so unlike `sendPayment` this
  // never re-signs or retries with a fresh sequence: a failure is reported and
  // the client rebuilds. Plain and fee-bump envelopes are both accepted.
  // ---------------------------------------------------------------------------

  /** Parses and sanity-checks a signed envelope (see `parseSignedTransaction`) against this network. */
  parseSignedTransaction(signedXdr: string): ParsedSignedTransaction {
    return parseSignedTransaction(signedXdr, this.networkPassphrase);
  }

  async submitSigned(params: { signedXdr: string }): Promise<SubmitSignedResult | SubmitSignedPending> {
    const parsed = this.parseSignedTransaction(params.signedXdr);
    // #194 — only relay what this API built (exact hash match).
    if (this.builtTxs) await this.builtTxs.verify(parsed);
    assertNotExpired(parsed.transaction);
    return this.relayParsed(parsed);
  }

  /**
   * Wire the async submission tracker: every relayed envelope is recorded
   * in transaction_status (see services/submissionTracker.ts).
   */
  setSubmissionTracker(tracker: SubmissionTracker | null): void {
    this.tracker = tracker;
  }

  /** Ledger lookup for the tracker: null while Horizon doesn't know the hash. */
  async lookupTransactionOutcome(hash: string): Promise<{ successful: boolean; ledger: number } | null> {
    try {
      const raw = await this.server.transactions().transaction(hash).call();
      validateHorizonTransactionLookup(raw, this.maxResponseBytes);
      const record = raw as unknown as { successful: boolean; ledger_attr?: number; ledger?: number };
      return { successful: record.successful, ledger: Number(record.ledger_attr ?? record.ledger ?? 0) };
    } catch (err) {
      if (hasResponseStatus(err, 404)) return null;
      throw err;
    }
  }

  /** Submit an already parsed and vetted envelope, recording its status. */
  protected async relayParsed(parsed: ParsedSignedTransaction): Promise<SubmitSignedResult | SubmitSignedPending> {
    const envelope = describeEnvelope(parsed);
    await this.tracker?.submitting(envelope);

    try {
      const response = validateHorizonSubmitResponse(
        await this.server.submitTransaction(parsed.transaction),
        this.maxResponseBytes
      );
      await this.tracker?.settled(envelope, {
        status: response.successful ? "success" : "failed",
        ledger: response.ledger,
      });
      return { hash: response.hash, ledger: response.ledger, successful: response.successful };
    } catch (err) {
      // A gateway timeout says nothing about whether the transaction landed.
      if (hasResponseStatus(err, 504)) {
        await this.tracker?.settled(envelope, { status: "pending" });
        return { hash: parsed.hash, status: "pending" };
      }
      const translated = await this.translateSignedSubmissionError(err, parsed);
      await this.tracker?.settled(envelope, {
        status: "failed",
        errorMessage: (translated as Error)?.message,
        resultCodes: resultCodesOf(err),
      });
      throw translated;
    }
  }

  private async translateSignedSubmissionError(err: unknown, parsed: ParsedSignedTransaction): Promise<unknown> {
    const resultCodes = (
      err as { response?: { extras?: { result_codes?: { transaction?: string; operations?: string[] } } } } | undefined
    )?.response?.extras?.result_codes;
    const txCode = resultCodes?.transaction;

    // The SDK runs its own SEP-29 check before sending; surface it as the same
    // error /send and the build routes use instead of a 500.
    if (err instanceof StellarSdk.AccountRequiresMemoError) {
      return new MemoRequiredError(
        `The destination account ${err.accountId} requires a memo for transactions. ` +
          "Build the transaction again with a memo to avoid losing funds. (SEP-29)"
      );
    }
    if (err instanceof StellarSdk.BadResponseError) {
      if (resultCodes?.operations?.some((code) => PATH_EXPIRED_OPERATION_CODES.includes(code))) {
        return new PathExpiredError(resultCodes);
      }
      if (txCode === "tx_too_late") {
        return new TransactionExpiredError("The transaction expired before it reached the network. Build a new one and sign it again.");
      }
      // Re-sending an envelope that already landed fails with tx_bad_seq; if
      // the hash is on the ledger it's a duplicate, not a stale sequence.
      if (txCode === "tx_bad_seq" && (await this.transactionExists(parsed.hash))) {
        return new TransactionAlreadySubmittedError(parsed.hash);
      }
    }
    return translateSubmissionError(err, parsed.sourcePublicKey);
  }

  private async transactionExists(hash: string): Promise<boolean> {
    try {
      validateHorizonTransactionLookup(
        await this.server.transactions().transaction(hash).call(),
        this.maxResponseBytes
      );
      return true;
    } catch (err) {
      if (isUpstreamValidationFailure(err)) {
        throw err;
      }
      return false;
    }
  }

  // ---------------------------------------------------------------------------
  //  Issue #3 – Unsigned path payments with server-side slippage
  // ---------------------------------------------------------------------------
  // The client passes the route it picked from /paths/* and the quoted amount;
  // `destMin` / `sendMax` are derived here from a basis-point tolerance in
  // integer stroops, so no client does the (fund-losing) rounding itself.
  // ---------------------------------------------------------------------------

  async buildPathPaymentStrictSend(params: {
    sourcePublicKey: string;
    destinationPublicKey: string;
    sendAsset?: string;
    sendAmount: string;
    destAsset: string;
    /** What /paths/strict-send quoted the destination would receive for `sendAmount`. */
    quotedDestAmount: string;
    path?: string[];
    slippageBps?: number;
    memo?: string;
  }): Promise<PathPaymentBuild> {
    const { sourcePublicKey, destinationPublicKey, sendAsset, sendAmount, destAsset, quotedDestAmount, path, memo } =
      params;
    const slippageBps = params.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
    const destMin = minReceiveAfterSlippage(quotedDestAmount, slippageBps);

    const operation = StellarSdk.Operation.pathPaymentStrictSend({
      sendAsset: parseAsset(sendAsset),
      sendAmount,
      destination: destinationPublicKey,
      destAsset: parseAsset(destAsset),
      destMin,
      path: parsePathAssets(path),
    });
    const unsigned = await this.buildPathPaymentTransaction({
      sourcePublicKey,
      destinationPublicKey,
      destAsset,
      memo,
      operation,
      intent: {
        kind: "path-payment-strict-send",
        params: { sourcePublicKey, destinationPublicKey, sendAsset: sendAsset ?? "XLM", sendAmount, destAsset, destMin },
      },
    });

    return {
      ...unsigned,
      expectedSend: fromStroops(toStroops(sendAmount)),
      expectedReceive: fromStroops(toStroops(quotedDestAmount)),
      minReceive: destMin,
      slippageBps,
      path: path ?? [],
    };
  }

  async buildPathPaymentStrictReceive(params: {
    sourcePublicKey: string;
    destinationPublicKey: string;
    sendAsset?: string;
    /** What /paths/strict-receive quoted the source would have to send for `destAmount`. */
    quotedSendAmount: string;
    destAsset: string;
    destAmount: string;
    path?: string[];
    slippageBps?: number;
    memo?: string;
  }): Promise<PathPaymentBuild> {
    const { sourcePublicKey, destinationPublicKey, sendAsset, quotedSendAmount, destAsset, destAmount, path, memo } =
      params;
    const slippageBps = params.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
    const sendMax = maxSendAfterSlippage(quotedSendAmount, slippageBps);

    const operation = StellarSdk.Operation.pathPaymentStrictReceive({
      sendAsset: parseAsset(sendAsset),
      sendMax,
      destination: destinationPublicKey,
      destAsset: parseAsset(destAsset),
      destAmount,
      path: parsePathAssets(path),
    });
    const unsigned = await this.buildPathPaymentTransaction({
      sourcePublicKey,
      destinationPublicKey,
      destAsset,
      memo,
      operation,
      intent: {
        kind: "path-payment-strict-receive",
        params: { sourcePublicKey, destinationPublicKey, sendAsset: sendAsset ?? "XLM", sendMax, destAsset, destAmount },
      },
    });

    return {
      ...unsigned,
      expectedSend: fromStroops(toStroops(quotedSendAmount)),
      expectedReceive: fromStroops(toStroops(destAmount)),
      maxSend: sendMax,
      slippageBps,
      path: path ?? [],
    };
  }

  private async buildPathPaymentTransaction(params: {
    sourcePublicKey: string;
    destinationPublicKey: string;
    destAsset: string;
    memo?: string;
    operation: StellarSdk.xdr.Operation;
    intent: BuildIntent;
  }): Promise<UnsignedTransactionInfo> {
    const { sourcePublicKey, destinationPublicKey, destAsset, memo, operation, intent } = params;
    const sourceAccount = await this.loadSourceAccount(sourcePublicKey);
    await this.assertDestinationCanReceive(destinationPublicKey, destAsset, memo);

    const builder = new StellarSdk.TransactionBuilder(sourceAccount, {
      fee: await this.currentBaseFee(),
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(operation)
      .setTimeout(BUILD_TIMEOUT_SECONDS);
    if (memo) builder.addMemo(StellarSdk.Memo.text(memo));
    const tx = builder.build();
    await this.recordBuilt(tx, intent);
    return describeUnsignedTransaction(tx, this.networkPassphrase);
  }

  /**
   * Pre-signing check for path payments: they fail on-chain (after the fee is
   * charged) if the destination is missing, can't hold the asset, or needs a
   * memo. Same rules as `precheckSend`, but fatal here.
   */
  private async assertDestinationCanReceive(
    destinationPublicKey: string,
    destAsset: string,
    memo: string | undefined
  ): Promise<void> {
    const baseDestination = baseAccountId(destinationPublicKey);
    const asset = parseAsset(destAsset);
    const destination = await this.loadAccountOrNull(baseDestination);

    if (!destination) {
      throw new DestinationNotFundedError(
        `Destination account ${baseDestination} does not exist, and a path payment cannot create it. ` +
          "Fund it first with a plain XLM payment.",
        {
          reason: "PATH_PAYMENT_CANNOT_CREATE",
          destination: baseDestination,
          minimumStartingBalance: MIN_STARTING_BALANCE,
        }
      );
    }
    assertMemoProvided(baseDestination, accountRequiresMemo(destination), memo);

    if (asset.isNative() || asset.getIssuer() === baseDestination) return;
    const label = asset.getCode();
    const trustline = findTrustline(destination, asset, this.maxResponseBytes);
    if (!trustline) {
      throw new DestinationTrustlineError(
        `Destination account ${baseDestination} does not trust ${label} and cannot receive it.`,
        { reason: "NO_TRUSTLINE", destination: baseDestination, asset: destAsset }
      );
    }
    if (trustline.is_authorized === false) {
      throw new DestinationTrustlineError(
        `Destination's ${label} trustline is not authorized by the issuer.`,
        { reason: "TRUSTLINE_NOT_AUTHORIZED", destination: baseDestination, asset: destAsset }
      );
    }
  }

  /** Loads the source account for a build, or throws SOURCE_ACCOUNT_NOT_FOUND if it isn't funded. */
  private async loadSourceAccount(sourcePublicKey: string): Promise<StellarSdk.Account> {
    const account = await this.loadAccountOrNull(sourcePublicKey);
    if (!account) throw new SourceAccountNotFoundError(sourcePublicKey);
    return new StellarSdk.Account(account.accountId(), account.sequenceNumber());
  }

  /** Current per-operation fee from Horizon, falling back to the protocol minimum if unreachable. */
  private async currentBaseFee(): Promise<string> {
    try {
      const fee = validateHorizonBaseFee(
        await this.server.fetchBaseFee(),
        this.maxResponseBytes
      );
      return String(fee);
    } catch (err) {
      if (isUpstreamValidationFailure(err)) {
        throw err;
      }
      return StellarSdk.BASE_FEE;
    }
  }

  // ---------------------------------------------------------------------------
  //  Issue #64 – Pre-signing destination checks
  // ---------------------------------------------------------------------------
  // Read-only: loads the source and destination once each and reports every
  // problem that would make the send fail (or lose funds) after signing. Never
  // throws for a "bad" send — those come back as warnings — only for invalid
  // input or Horizon being unreachable.
  // ---------------------------------------------------------------------------

  async precheckSend(params: {
    sourcePublicKey: string;
    destinationPublicKey: string;
    amount: string;
    asset?: string;
    memo?: string;
  }): Promise<SendPrecheckResult> {
    const { sourcePublicKey, destinationPublicKey, amount, asset, memo } = params;
    const stellarAsset = parseAsset(asset);
    const warnings: SendPrecheckWarning[] = [];
    const assetLabel = stellarAsset.isNative() ? "XLM" : stellarAsset.getCode();

    const [source, destination] = await Promise.all([
      this.loadAccountOrNull(sourcePublicKey),
      sourcePublicKey === destinationPublicKey
        ? Promise.resolve(null)
        : this.loadAccountOrNull(destinationPublicKey),
    ]);
    const destinationAccount = sourcePublicKey === destinationPublicKey ? source : destination;

    if (sourcePublicKey === destinationPublicKey) {
      warnings.push({
        code: "DESTINATION_IS_SOURCE",
        message: "The destination is the same account you are sending from.",
        blocking: false,
      });
    }

    // --- Source: funded and has enough spendable balance -------------------
    let spendable: string | undefined;
    if (!source) {
      warnings.push({
        code: "SOURCE_NOT_FUNDED",
        message: `Source account ${sourcePublicKey} does not exist on the network.`,
        blocking: true,
      });
    } else {
      spendable = spendableBalance(source, stellarAsset, this.maxResponseBytes);
      if (spendable === undefined) {
        warnings.push({
          code: "AMOUNT_EXCEEDS_SPENDABLE",
          message: `Source account has no ${assetLabel} balance (no trustline).`,
          blocking: true,
        });
      } else if (toStroops(amount) > toStroops(spendable)) {
        warnings.push({
          code: "AMOUNT_EXCEEDS_SPENDABLE",
          message:
            `Amount ${amount} ${assetLabel} exceeds the spendable balance of ${spendable} ` +
            `${assetLabel}` +
            (stellarAsset.isNative() ? " (after the minimum reserve and network fee)." : "."),
          blocking: true,
        });
      }
    }

    // --- Destination: exists / trustline / SEP-29 memo ----------------------
    let operationType: SendOperationType = "payment";
    if (!destinationAccount) {
      if (!stellarAsset.isNative()) {
        warnings.push({
          code: "DESTINATION_NOT_FUNDED",
          message:
            `Destination account does not exist. Only XLM (at least ${MIN_STARTING_BALANCE} XLM) ` +
            "can be sent to a new account.",
          blocking: true,
        });
      } else if (toStroops(amount) < toStroops(MIN_STARTING_BALANCE)) {
        warnings.push({
          code: "DESTINATION_NOT_FUNDED",
          message:
            `Destination account does not exist. Creating it requires at least ` +
            `${MIN_STARTING_BALANCE} XLM.`,
          blocking: true,
        });
      } else {
        operationType = "createAccount";
        warnings.push({
          code: "DESTINATION_WILL_BE_CREATED",
          message:
            "Destination account does not exist yet. It will be created and funded with this amount.",
          blocking: false,
        });
      }
    } else {
      if (!stellarAsset.isNative() && stellarAsset.getIssuer() !== destinationPublicKey) {
        const trustline = findTrustline(destinationAccount, stellarAsset, this.maxResponseBytes);
        if (!trustline) {
          warnings.push({
            code: "NO_TRUSTLINE",
            message: `Destination account does not trust ${assetLabel} and cannot receive it.`,
            blocking: true,
          });
        } else if (trustline.is_authorized === false) {
          warnings.push({
            code: "TRUSTLINE_NOT_AUTHORIZED",
            message: `Destination's ${assetLabel} trustline is not authorized by the issuer.`,
            blocking: true,
          });
        }
      }

      // Same SEP-29 rule `destinationRequiresMemo` / `sendPayment` enforce.
      if (accountRequiresMemo(destinationAccount) && !memo) {
        warnings.push({
          code: "MEMO_REQUIRED",
          message:
            "The destination requires a memo (SEP-29), e.g. an exchange deposit ID. " +
            "Sending without one may lose funds.",
          blocking: true,
        });
      }
    }

    return {
      warnings,
      blocking: warnings.some((w) => w.blocking),
      operationType,
      spendable,
    };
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

  async *iteratePaymentsForExport(
    publicKey: string,
    options: { from: Date; to: Date; pageSize?: number }
  ): AsyncGenerator<PaymentExportRecord[]> {
    const pageSize = options.pageSize ?? 200;
    const fromMs = options.from.getTime();
    const toMs = options.to.getTime();
    let cursor: string | undefined;

    for (;;) {
      let builder = this.server
        .payments()
        .forAccount(publicKey)
        .join("transactions")
        .limit(pageSize)
        .order("desc");
      if (cursor) builder = builder.cursor(cursor);

      const records = validateHorizonPaymentsPage(
        await builder.call(),
        this.maxResponseBytes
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
            this.maxResponseBytes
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

  // ---------------------------------------------------------------------------
  //  Issue #7 – Path payments (strict-send / strict-receive)
  // ---------------------------------------------------------------------------

  async pathPaymentStrictSend(params: {
    sourceSecretKey: string;
    destinationPublicKey: string;
    sendAmount: string;
    destAsset: string;
    destMin: string;
    path?: string[];
    memo?: string;
  }) {
    const {
      sourceSecretKey,
      destinationPublicKey,
      sendAmount,
      destAsset,
      destMin,
      path,
      memo,
    } = params;
    const sourceKeypair = StellarSdk.Keypair.fromSecret(sourceSecretKey);
    const sourcePublicKey = sourceKeypair.publicKey();

    return this.submitWithSeqRetry(
      sourcePublicKey,
      sourceKeypair,
      "pathPaymentStrictSend",
      (sourceAccount) => {
        const destinationAsset = parseAsset(destAsset);
        const strictSendPath = parsePathAssets(path);

        const op = StellarSdk.Operation.pathPaymentStrictSend({
          destination: destinationPublicKey,
          sendAsset: StellarSdk.Asset.native(),
          sendAmount,
          destAsset: destinationAsset,
          destMin,
          path: strictSendPath,
        });

        const builder = new StellarSdk.TransactionBuilder(sourceAccount, {
          fee: StellarSdk.BASE_FEE,
          networkPassphrase: this.networkPassphrase,
        }).addOperation(op).setTimeout(30);

        if (memo) builder.addMemo(StellarSdk.Memo.text(memo));
        return builder;
      }
    );
  }

  async pathPaymentStrictReceive(params: {
    sourceSecretKey: string;
    destinationPublicKey: string;
    destAmount: string;
    destAsset: string;
    sendMax: string;
    path?: string[];
    memo?: string;
  }) {
    const {
      sourceSecretKey,
      destinationPublicKey,
      destAmount,
      destAsset,
      sendMax,
      path,
      memo,
    } = params;
    const sourceKeypair = StellarSdk.Keypair.fromSecret(sourceSecretKey);
    const sourcePublicKey = sourceKeypair.publicKey();

    return this.submitWithSeqRetry(
      sourcePublicKey,
      sourceKeypair,
      "pathPaymentStrictReceive",
      (sourceAccount) => {
        const destinationAsset = parseAsset(destAsset);
        const strictReceivePath = parsePathAssets(path);

        const op = StellarSdk.Operation.pathPaymentStrictReceive({
          destination: destinationPublicKey,
          sendAsset: StellarSdk.Asset.native(),
          sendMax,
          destAsset: destinationAsset,
          destAmount,
          path: strictReceivePath,
        });

        const builder = new StellarSdk.TransactionBuilder(sourceAccount, {
          fee: StellarSdk.BASE_FEE,
          networkPassphrase: this.networkPassphrase,
        }).addOperation(op).setTimeout(30);

        if (memo) builder.addMemo(StellarSdk.Memo.text(memo));
        return builder;
      }
    );
  }

  // ---------------------------------------------------------------------------
  //  Issue #7 helper – Horizon path-finding
  // ---------------------------------------------------------------------------
  // Uses the flat `strictSendPaths(sourceAsset, sourceAmount, destination)` /
  // `strictReceivePaths(source, destinationAsset, destinationAmount)` methods
  // on `Horizon.Server` (issue #70) — there is no chained `.paths().strictSend()`
  // builder in @stellar/stellar-sdk.
  // ---------------------------------------------------------------------------

  async findStrictSendPaths(params: {
    sourceAmount: string;
    sourceAsset?: string;
    destinationAsset: string;
    destinationPublicKey?: string;
  }): Promise<unknown[]> {
    const { sourceAmount, sourceAsset, destinationAsset, destinationPublicKey } = params;
    const srcAsset = sourceAsset ? parseAsset(sourceAsset) : StellarSdk.Asset.native();
    const destAst = parseAsset(destinationAsset);
    const destination = destinationPublicKey ?? [destAst];

    const query = this.server.strictSendPaths(srcAsset, sourceAmount, destination).limit(5);

    return validateHorizonPathsPage(
      await query.call(),
      "strictSendPaths",
      this.maxResponseBytes
    );
  }

  async findStrictReceivePaths(params: {
    destinationAmount: string;
    destinationAsset: string;
    sourceAsset?: string;
    destinationPublicKey?: string;
  }): Promise<unknown[]> {
    const { destinationAmount, destinationAsset, sourceAsset, destinationPublicKey } = params;
    const destAst = parseAsset(destinationAsset);
    const srcAsset = sourceAsset ? parseAsset(sourceAsset) : StellarSdk.Asset.native();
    const source = destinationPublicKey ?? [srcAsset];

    const query = this.server.strictReceivePaths(source, destAst, destinationAmount).limit(5);

    return validateHorizonPathsPage(
      await query.call(),
      "strictReceivePaths",
      this.maxResponseBytes
    );
  }

  // ---------------------------------------------------------------------------
  //  Issue #8 – Multi-signature / threshold signing
  // ---------------------------------------------------------------------------

  /**
   * Builds a payment transaction, signs it with the provided secret key, and
   * returns the base64-encoded XDR so that co-signers can add their
   * signatures before final submission.
   */
  async buildPartialTransaction(params: {
    sourceSecretKey: string;
    destinationPublicKey: string;
    amount: string;
    asset?: string;
    memo?: string;
  }): Promise<{ xdr: string; hash: string; operationType: SendOperationType }> {
    const { sourceSecretKey, destinationPublicKey, amount, asset, memo } = params;
    const sourceKeypair = StellarSdk.Keypair.fromSecret(sourceSecretKey);
    const sourcePublicKey = sourceKeypair.publicKey();

    // #65 — an unfunded destination needs createAccount, not payment.
    const { operation, operationType } = await this.resolveSendOperation(
      destinationPublicKey,
      asset,
      amount
    );

    return this.accountLock.withLock(sourcePublicKey, async () => {
      const sourceAccount = await this.getAccount(sourcePublicKey);

      const builder = new StellarSdk.TransactionBuilder(sourceAccount, {
        fee: StellarSdk.BASE_FEE,
        networkPassphrase: this.networkPassphrase,
      })
        .addOperation(operation)
        .setTimeout(30);

      if (memo) builder.addMemo(StellarSdk.Memo.text(memo));

      const tx = builder.build();
      tx.sign(sourceKeypair);

      return {
        xdr: tx.toXDR(),
        hash: Buffer.from(tx.hash()).toString("hex"),
        operationType,
      };
    });
  }

  /**
   * Wraps a previously signed transaction in a fee-bump envelope (CAP-15).
   * The inner transaction's signatures are untouched — only the outer
   * fee-bump envelope is signed with the fee source's key. This lets callers
   * rescue a stuck transaction whose base fee was too low for network
   * congestion, without re-signing the inner transaction or changing the
   * sequence number.
   *
   * Built via `StellarSdk.TransactionBuilder.buildFeeBumpTransaction(...)`
   * (issue #69) — `FeeBumpTransaction` itself is a class with a positional
   * `(envelope, networkPassphrase)` constructor, not an options-object
   * factory function, so it cannot be called directly with
   * `{ innerTransaction, fee, feeSource }`.
   */
  /**
   * Wrap a client-signed inner transaction in an UNSIGNED fee-bump envelope
   * paid by `feeSource`. The fee source signs it client-side and submits it
   * through /wallet/submit; no secret key ever reaches the API.
   *
   * `fee` is the per-operation fee in stroops (Stellar charges fee-bumps for
   * the inner operations + 1). It must be at least the inner transaction's
   * own per-operation rate and the network base fee.
   */
  async buildFeeBump(params: { innerXdr: string; feeSource: string; fee?: string }): Promise<{
    xdr: string;
    hash: string;
    innerHash: string;
    feeSource: string;
    fee: string;
    networkPassphrase: string;
  }> {
    const parsed = this.parseSignedTransaction(params.innerXdr);
    if ("innerTransaction" in parsed.transaction) {
      throw new AppError("The transaction is already a fee-bump envelope; send its inner transaction", {
        code: "INVALID_TRANSACTION",
        status: 400,
      });
    }
    const inner = parsed.transaction;
    assertNotExpired(inner);

    const opCount = Math.max(1, inner.operations.length);
    const innerRate = Math.ceil(Number(inner.fee) / opCount);
    const baseFee = Number(await this.currentBaseFee());
    const minimum = Math.max(innerRate, baseFee, Number(StellarSdk.BASE_FEE));
    const fee = params.fee !== undefined ? Number(params.fee) : minimum * 2;
    if (!Number.isSafeInteger(fee) || fee < minimum || fee > MAX_FEE_BUMP_STROOPS_PER_OP) {
      throw new AppError(
        `fee must be an integer number of stroops per operation between ${minimum} and ${MAX_FEE_BUMP_STROOPS_PER_OP}`,
        { code: "VALIDATION_ERROR", status: 400 }
      );
    }

    const bump = StellarSdk.TransactionBuilder.buildFeeBumpTransaction(
      params.feeSource,
      String(fee),
      inner,
      this.networkPassphrase
    );
    return {
      xdr: bump.toXDR(),
      hash: Buffer.from(bump.hash()).toString("hex"),
      innerHash: parsed.hash,
      feeSource: params.feeSource,
      fee: String(fee),
      networkPassphrase: this.networkPassphrase,
    };
  }

  /**
   * Submit a classic transaction its co-signers have already fully signed
   * (multisig). Unlike `submitSigned`, the envelope need not have been built
   * by this API — co-signers may assemble it elsewhere — so the caller must
   * check signer membership and collected weight first (see the
   * /wallet/submit-multisig route and /pending-txs/:id/submit).
   */
  async submitCosigned(signedXdr: string): Promise<SubmitSignedResult | SubmitSignedPending> {
    const parsed = this.parseSignedTransaction(signedXdr);
    assertNotExpired(parsed.transaction);
    return this.relayParsed(parsed);
  }

  /**
   * Returns threshold information for the given account so callers can
   * determine how many additional signers are required before a
   * multi-sig transaction can be submitted.
   */
  async getAccountThresholds(publicKey: string): Promise<{
    lowThreshold: number;
    mediumThreshold: number;
    highThreshold: number;
    signers: Array<{ key: string; weight: number }>;
  }> {
    const account = await this.getAccount(publicKey);
    const validated = validateHorizonAccountThresholds(account, this.maxResponseBytes);
    return {
      lowThreshold: validated.thresholds.low_threshold,
      mediumThreshold: validated.thresholds.med_threshold,
      highThreshold: validated.thresholds.high_threshold,
      signers: (validated.signers ?? []).map((s) => ({ key: s.key, weight: s.weight })),
    };
  }

  // ---------------------------------------------------------------------------
  //  Issue #288 – Close account: cancel offers, drain balances, remove
  //  trustlines/signers/data, then merge into a destination.
  // ---------------------------------------------------------------------------
  // The builder is pure: it reads the account once and returns an unsigned
  // envelope plus a summary of what each operation does. Nothing is submitted
  // and no sequence number is reserved. Ordering matters on-chain: offers must
  // be cancelled before their selling liabilities are drained, trustlines can
  // only be removed once their balance is zero, and accountMerge must be last
  // (it deletes the source account, so any later operation would fail).
  // ---------------------------------------------------------------------------

  async buildCloseAccountTransaction(params: {
    account: string;
    destination: string;
    /** Assets to convert to XLM via path payments instead of sending directly. */
    convertAssets?: string[];
    /** Assets to send directly to the destination (default: all non-zero). */
    sendAssets?: string[];
    /** Remove extra signers (default true). */
    removeSigners?: boolean;
    /** Remove data entries (default true). */
    removeData?: boolean;
    /** Slippage tolerance for conversions, in basis points. */
    slippageBps?: number;
  }): Promise<CloseAccountBuild> {
    const { account: accountId, destination } = params;
    assertGAddress(accountId, "account");
    assertGAddress(destination, "destination");
    if (accountId === destination) {
      throw new AppError("The destination must differ from the account being closed", {
        code: "CLOSE_ACCOUNT_INVALID_DESTINATION",
        status: 400,
      });
    }

    const convertAssets = params.convertAssets ?? [];
    const sendAssets = params.sendAssets ?? [];
    for (const asset of [...convertAssets, ...sendAssets]) {
      assertAssetString(asset, "asset");
    }
    const slippageBps = params.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
    if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps > 10_000) {
      throw new AppError("slippageBps must be an integer between 0 and 10000", {
        code: "VALIDATION_ERROR",
        status: 400,
      });
    }

    const sourceAccount = await this.getAccount(accountId);
    const validated = validateHorizonAccountReserves(sourceAccount, this.maxResponseBytes);
    const balances = validateHorizonAccountBalances(sourceAccount, this.maxResponseBytes);

    const operations: CloseAccountOperationSummary[] = [];
    const builder = new StellarSdk.TransactionBuilder(sourceAccount, {
      fee: await this.currentBaseFee(),
      networkPassphrase: this.networkPassphrase,
    });

    // 1. Cancel open offers. Selling liabilities must be released before the
    //    balance can be drained or the trustline removed.
    const offers = await this.loadOpenOffers(accountId);
    for (const offer of offers) {
      builder.addOperation(
        StellarSdk.Operation.manageSellOffer({
          selling: parseAsset(offer.selling),
          buying: parseAsset(offer.buying),
          amount: "0",
          price: offer.price,
          offerId: offer.id,
        })
      );
      operations.push({
        type: "cancelOffer",
        offerId: offer.id,
        selling: offer.selling,
        buying: offer.buying,
      });
    }

    // 2. Drain non-native balances, then remove each trustline. A trustline
    //    sponsored by another account is removed the same way: deleting it
    //    returns the reserve to its sponsor. (Only the sponsor may submit
    //    revokeSponsorship, so the closing account must not try to.)
    const creditLines = balances.filter(
      (b): b is CreditBalanceLine =>
        b.asset_type === "credit_alphanum4" || b.asset_type === "credit_alphanum12"
    );

    for (const line of creditLines) {
      const assetString = `${line.asset_code}:${line.asset_issuer}`;
      const balance = toStroops(line.balance);

      if (balance > 0n) {
        const shouldConvert = convertAssets.includes(assetString);
        const shouldSend = sendAssets.length === 0 || sendAssets.includes(assetString);
        if (shouldConvert) {
          // Convert to XLM via a strict-send path payment back to self.
          const quoted = await this.findStrictSendPaths({
            sourceAmount: line.balance,
            sourceAsset: assetString,
            destinationAsset: "XLM",
            destinationPublicKey: accountId,
          });
          const quote = quoted[0] as
            | {
                destination_amount?: string;
                path?: Array<{ asset_type: string; asset_code?: string; asset_issuer?: string }>;
              }
            | undefined;
          if (!quote?.destination_amount) {
            throw new AppError(`No conversion path found for ${assetString}`, {
              code: "CLOSE_ACCOUNT_NO_PATH",
              status: 422,
            });
          }
          const destMin = minReceiveAfterSlippage(quote.destination_amount, slippageBps);
          builder.addOperation(
            StellarSdk.Operation.pathPaymentStrictSend({
              sendAsset: new StellarSdk.Asset(line.asset_code, line.asset_issuer),
              sendAmount: line.balance,
              destination: accountId,
              destAsset: StellarSdk.Asset.native(),
              destMin,
              // Use the intermediate hops Horizon found; an empty path only
              // works when a direct order book exists.
              path: (quote.path ?? []).map((hop) =>
                hop.asset_type === "native" || !hop.asset_code || !hop.asset_issuer
                  ? StellarSdk.Asset.native()
                  : new StellarSdk.Asset(hop.asset_code, hop.asset_issuer)
              ),
            })
          );
          operations.push({
            type: "convertBalance",
            asset: assetString,
            amount: line.balance,
            expectedXlm: quote.destination_amount,
            minXlm: destMin,
          });
        } else if (shouldSend) {
          builder.addOperation(
            StellarSdk.Operation.payment({
              destination,
              asset: new StellarSdk.Asset(line.asset_code, line.asset_issuer),
              amount: line.balance,
            })
          );
          operations.push({ type: "sendBalance", asset: assetString, amount: line.balance });
        } else {
          throw new AppError(
            `Asset ${assetString} has a non-zero balance but is neither converted nor sent`,
            { code: "CLOSE_ACCOUNT_BALANCE_NOT_DRAINED", status: 422 }
          );
        }
      }

      // 3. Remove the trustline now that its balance has been drained.
      builder.addOperation(
        StellarSdk.Operation.changeTrust({
          asset: new StellarSdk.Asset(line.asset_code, line.asset_issuer),
          limit: "0",
        })
      );
      operations.push({ type: "removeTrustline", asset: assetString });
    }

    // 4. Remove extra signers and data entries so the merge isn't blocked by
    //    subentries that would otherwise keep the account alive.
    if (params.removeSigners !== false) {
      const signers = (sourceAccount.signers ?? []).filter((s) => s.key !== accountId);
      for (const signer of signers) {
        builder.addOperation(
          StellarSdk.Operation.setOptions({
            signer: removeSignerOption(signer),
          } as Parameters<typeof StellarSdk.Operation.setOptions>[0])
        );
        operations.push({ type: "removeSigner", signer: signer.key });
      }
    }
    if (params.removeData !== false) {
      const dataKeys = Object.keys(
        (sourceAccount as unknown as { data_attr?: Record<string, string> }).data_attr ?? {}
      );
      for (const key of dataKeys) {
        builder.addOperation(StellarSdk.Operation.manageData({ name: key, value: null }));
        operations.push({ type: "removeData", name: key });
      }
    }

    // 5. Merge last — this deletes the source account and sends the remaining
    //    XLM (including recovered reserves) to the destination.
    builder.addOperation(StellarSdk.Operation.accountMerge({ destination }));
    operations.push({ type: "accountMerge", destination });

    const tx = builder.setTimeout(BUILD_TIMEOUT_SECONDS).build();
    await this.recordBuilt(tx, {
      kind: "close-account",
      params: { account: accountId, destination, operationCount: String(operations.length) },
    });

    return {
      ...describeUnsignedTransaction(tx, this.networkPassphrase),
      operations,
      operationCount: operations.length,
    };
  }

  /**
   * Dry-run a close-account build: reports reserve recovery and any blocking
   * conditions without submitting. Uses Horizon's transaction simulation when
   * available; falls back to a static analysis of the account state.
   */
  async dryRunCloseAccount(params: {
    account: string;
    destination: string;
    convertAssets?: string[];
    sendAssets?: string[];
    removeSigners?: boolean;
    removeData?: boolean;
    slippageBps?: number;
  }): Promise<CloseAccountDryRun> {
    const build = await this.buildCloseAccountTransaction(params);
    const sourceAccount = await this.getAccount(params.account);
    const validated = validateHorizonAccountReserves(sourceAccount, this.maxResponseBytes);

    const blocking: CloseAccountBlockingCondition[] = [];
    const balances = validateHorizonAccountBalances(sourceAccount, this.maxResponseBytes);
    for (const line of balances) {
      if (line.asset_type !== "credit_alphanum4" && line.asset_type !== "credit_alphanum12") continue;
      if (toStroops(line.balance) > 0n) {
        const assetString = `${line.asset_code}:${line.asset_issuer}`;
        const handled =
          (params.convertAssets ?? []).includes(assetString) ||
          (params.sendAssets ?? []).length === 0 ||
          (params.sendAssets ?? []).includes(assetString);
        if (!handled) {
          blocking.push({
            code: "BALANCE_NOT_DRAINED",
            message: `Asset ${assetString} has a non-zero balance and is not being drained.`,
          });
        }
      }
    }

    const native = balances.find(
      (b): b is Extract<ValidatedHorizonBalanceLine, { asset_type: "native" }> =>
        b.asset_type === "native"
    );
    const entries =
      2n +
      BigInt(validated.subentry_count) +
      BigInt(validated.num_sponsoring ?? 0) -
      BigInt(validated.num_sponsored ?? 0);
    const reserve = entries * toStroops(BASE_RESERVE);
    const recovered = native ? toStroops(native.balance) - toStroops(native.selling_liabilities ?? "0") : 0n;

    let simulation: CloseAccountSimulation | undefined;
    try {
      const tx = new StellarSdk.Transaction(build.xdr, this.networkPassphrase);
      const response = await this.server
        .transactions()
        .transaction(Buffer.from(tx.hash()).toString("hex"))
        .call();
      simulation = {
        available: true,
        successful: (response as { successful?: boolean }).successful ?? false,
      };
    } catch (err) {
      if (isUpstreamValidationFailure(err)) throw err;
      simulation = { available: false };
    }

    return {
      xdr: build.xdr,
      networkPassphrase: build.networkPassphrase,
      operations: build.operations,
      operationCount: build.operationCount,
      reserveRecovered: fromStroops(recovered > 0n ? recovered : 0n),
      estimatedReserve: fromStroops(reserve),
      blocking,
      canClose: blocking.length === 0,
      simulation,
    };
  }

  // ---------------------------------------------------------------------------
  //  Issue #289 – Claimable balances: list with evaluated predicates, claim
  //  (creating the trustline if needed) and reclaim.
  // ---------------------------------------------------------------------------

  async listClaimableBalances(
    account: string,
    page: { limit?: number; cursor?: string } = {}
  ): Promise<ClaimableBalanceList> {
    assertGAddress(account, "account");
    const limit = page.limit ?? 200;
    let records: StellarSdk.Horizon.ServerApi.ClaimableBalanceRecord[];
    try {
      let query = this.server.claimableBalances().claimant(account).limit(limit).order("desc");
      if (page.cursor) query = query.cursor(page.cursor);
      const result = await query.call();
      records = (result as { records?: StellarSdk.Horizon.ServerApi.ClaimableBalanceRecord[] })
        .records ?? [];
    } catch (err) {
      if (hasResponseStatus(err, 404)) {
        return { balances: [], evaluatedAt: new Date().toISOString(), next: null, hasMore: false };
      }
      throw translateHorizonTransportError(err);
    }

    const now = Date.now();
    const balances: ClaimableBalanceInfo[] = records.map((record) => {
      const predicate = evaluateClaimPredicate(record);
      return {
        id: record.id,
        asset: record.asset,
        amount: record.amount,
        sponsor: record.sponsor,
        lastModifiedLedger: record.last_modified_ledger,
        claimants: (record.claimants ?? []).map((c) => ({
          destination: c.destination,
          predicate: c.predicate,
        })),
        claimableNow: predicate.claimableNow,
        claimableAfter: predicate.claimableAfter,
        claimableBefore: predicate.claimableBefore,
      };
    });

    const last = records[records.length - 1] as { paging_token?: string } | undefined;
    const hasMore = records.length === limit;
    return {
      balances,
      evaluatedAt: new Date(now).toISOString(),
      next: hasMore && last?.paging_token ? last.paging_token : null,
      hasMore,
    };
  }

  async buildClaimClaimableBalanceTransaction(params: {
    account: string;
    balanceId: string;
  }): Promise<ClaimClaimableBalanceBuild> {
    const { account: accountId, balanceId } = params;
    assertGAddress(accountId, "account");
    if (!/^[0-9a-f]{72}$/.test(balanceId)) {
      throw new AppError("balanceId must be a 72-character hex claimable balance id", {
        code: "CLAIMABLE_BALANCE_INVALID_ID",
        status: 400,
      });
    }

    const sourceAccount = await this.getAccount(accountId);
    const record = await this.loadClaimableBalance(balanceId);
    // Only a listed claimant whose predicate holds right now can claim;
    // building anything else yields a transaction that fails on-chain.
    const claimant = (record.claimants ?? []).find((c) => c.destination === accountId);
    if (!claimant || !evaluateClaimPredicate({ claimants: [claimant] }).claimableNow) {
      throw new AppError("This account cannot claim the balance right now", {
        code: "CLAIMABLE_BALANCE_NOT_CLAIMABLE",
        status: 422,
      });
    }
    const asset = parseAsset(record.asset);
    const builder = new StellarSdk.TransactionBuilder(sourceAccount, {
      fee: await this.currentBaseFee(),
      networkPassphrase: this.networkPassphrase,
    });

    let createdTrustline = false;
    if (!asset.isNative() && asset.getIssuer() !== accountId) {
      const trustline = findTrustline(sourceAccount, asset, this.maxResponseBytes);
      if (!trustline) {
        builder.addOperation(
          StellarSdk.Operation.changeTrust({
            asset,
            limit: "922337203685.4775807",
          })
        );
        createdTrustline = true;
      }
    }

    builder.addOperation(StellarSdk.Operation.claimClaimableBalance({ balanceId }));
    const tx = builder.setTimeout(BUILD_TIMEOUT_SECONDS).build();
    await this.recordBuilt(tx, {
      kind: "claim-claimable-balance",
      params: { account: accountId, balanceId, createdTrustline: String(createdTrustline) },
    });

    return {
      ...describeUnsignedTransaction(tx, this.networkPassphrase),
      balanceId,
      asset: record.asset,
      amount: record.amount,
      createdTrustline,
    };
  }

  async buildReclaimClaimableBalanceTransaction(params: {
    account: string;
    balanceId: string;
  }): Promise<ClaimClaimableBalanceBuild> {
    const { account: accountId, balanceId } = params;
    assertGAddress(accountId, "account");
    if (!/^[0-9a-f]{72}$/.test(balanceId)) {
      throw new AppError("balanceId must be a 72-character hex claimable balance id", {
        code: "CLAIMABLE_BALANCE_INVALID_ID",
        status: 400,
      });
    }

    const sourceAccount = await this.getAccount(accountId);
    const record = await this.loadClaimableBalance(balanceId);
    if (record.sponsor && record.sponsor !== accountId) {
      throw new AppError("Only the sponsor can reclaim this claimable balance", {
        code: "CLAIMABLE_BALANCE_NOT_SPONSOR",
        status: 403,
      });
    }

    const asset = parseAsset(record.asset);
    const builder = new StellarSdk.TransactionBuilder(sourceAccount, {
      fee: await this.currentBaseFee(),
      networkPassphrase: this.networkPassphrase,
    });

    let createdTrustline = false;
    if (!asset.isNative() && asset.getIssuer() !== accountId) {
      const trustline = findTrustline(sourceAccount, asset, this.maxResponseBytes);
      if (!trustline) {
        builder.addOperation(
          StellarSdk.Operation.changeTrust({
            asset,
            limit: "922337203685.4775807",
          })
        );
        createdTrustline = true;
      }
    }

    builder.addOperation(StellarSdk.Operation.claimClaimableBalance({ balanceId }));
    const tx = builder.setTimeout(BUILD_TIMEOUT_SECONDS).build();
    await this.recordBuilt(tx, {
      kind: "reclaim-claimable-balance",
      params: { account: accountId, balanceId, createdTrustline: String(createdTrustline) },
    });

    return {
      ...describeUnsignedTransaction(tx, this.networkPassphrase),
      balanceId,
      asset: record.asset,
      amount: record.amount,
      createdTrustline,
    };
  }

  private async loadOpenOffers(
    accountId: string
  ): Promise<Array<{ id: string; selling: string; buying: string; price: string }>> {
    try {
      const page = await this.server.offers().forAccount(accountId).limit(200).call();
      const records = (page as { records?: Array<StellarSdk.Horizon.ServerApi.OfferRecord> }).records ?? [];
      return records.map((offer) => ({
        id: String(offer.id),
        selling: assetToString(offer.selling),
        buying: assetToString(offer.buying),
        price: offer.price,
      }));
    } catch (err) {
      if (hasResponseStatus(err, 404)) return [];
      throw translateHorizonTransportError(err);
    }
  }

  private async loadClaimableBalance(
    balanceId: string
  ): Promise<StellarSdk.Horizon.ServerApi.ClaimableBalanceRecord> {
    try {
      return await this.server.claimableBalances().claimableBalance(balanceId).call();
    } catch (err) {
      if (hasResponseStatus(err, 404)) {
        throw new NotFoundError(`Claimable balance ${balanceId} was not found`, "CLAIMABLE_BALANCE_NOT_FOUND");
      }
      throw translateHorizonTransportError(err);
    }
  }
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

/**
 * Evaluates a claimable balance's claimants' predicates relative to `now`
 * (defaults to the current time). Returns whether any claimant can claim now
 * and the absolute timestamps bounding the claim window (if any).
 */
export function evaluateClaimPredicate(
  record: { claimants?: Array<{ predicate?: unknown }> },
  now: Date = new Date()
): { claimableNow: boolean; claimableAfter?: string; claimableBefore?: string } {
  const nowSec = Math.floor(now.getTime() / 1000);
  let claimableNow = false;
  let claimableAfter: number | undefined;
  let claimableBefore: number | undefined;

  for (const claimant of record.claimants ?? []) {
    if (isPredicateSatisfied(claimant.predicate, nowSec)) claimableNow = true;
    const window = predicateWindow(claimant.predicate, false);
    if (window.after !== undefined) {
      claimableAfter = claimableAfter === undefined ? window.after : Math.min(claimableAfter, window.after);
    }
    if (window.before !== undefined) {
      claimableBefore = claimableBefore === undefined ? window.before : Math.max(claimableBefore, window.before);
    }
  }

  return {
    claimableNow,
    claimableAfter: claimableAfter !== undefined ? new Date(claimableAfter * 1000).toISOString() : undefined,
    claimableBefore: claimableBefore !== undefined ? new Date(claimableBefore * 1000).toISOString() : undefined,
  };
}

/** `abs_before` / `abs_before_epoch` as UNIX seconds, or undefined. */
function absBeforeSeconds(p: Record<string, unknown>): number | undefined {
  if (typeof p.abs_before_epoch === "string" && /^\d+$/.test(p.abs_before_epoch)) {
    return Number(p.abs_before_epoch);
  }
  if (typeof p.abs_before === "string") {
    const ms = Date.parse(p.abs_before);
    return Number.isNaN(ms) ? undefined : Math.floor(ms / 1000);
  }
  return undefined;
}

/** Children of an `and`/`or` node: Horizon sends a 2-element array. */
function predicateChildren(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (value && typeof value === "object") {
    const parts = value as Record<string, unknown>;
    return [parts[0] ?? parts.left, parts[1] ?? parts.right];
  }
  return [];
}

/**
 * Exact Stellar claim-predicate semantics at ledger close time `nowSec`:
 * `abs_before: t` holds iff `now < t` (strict), `not` negates its operand,
 * `and`/`or` combine every child. Unknown or malformed nodes are not
 * satisfied, so a balance is never shown as claimable by mistake.
 */
export function isPredicateSatisfied(predicate: unknown, nowSec: number): boolean {
  if (!predicate || typeof predicate !== "object") return false;
  const p = predicate as Record<string, unknown>;
  if (p.unconditional === true) return true;
  if (p.not !== undefined) return !isPredicateSatisfied(p.not, nowSec);
  if (p.and !== undefined) {
    const children = predicateChildren(p.and);
    return children.length > 0 && children.every((c) => isPredicateSatisfied(c, nowSec));
  }
  if (p.or !== undefined) return predicateChildren(p.or).some((c) => isPredicateSatisfied(c, nowSec));
  const before = absBeforeSeconds(p);
  return before !== undefined && nowSec < before;
}

/**
 * Display bounds for a predicate. A plain `abs_before: t` ends the window at
 * `t`; under `not` it instead opens the window at `t` ("claimable after t").
 */
function predicateWindow(predicate: unknown, negated: boolean): { after?: number; before?: number } {
  if (!predicate || typeof predicate !== "object") return {};
  const p = predicate as Record<string, unknown>;
  if (p.not !== undefined) return predicateWindow(p.not, !negated);
  const children =
    p.and !== undefined ? predicateChildren(p.and) : p.or !== undefined ? predicateChildren(p.or) : null;
  if (children) {
    const out: { after?: number; before?: number } = {};
    for (const child of children) {
      const w = predicateWindow(child, negated);
      if (w.after !== undefined) out.after = out.after === undefined ? w.after : Math.max(out.after, w.after);
      if (w.before !== undefined) out.before = out.before === undefined ? w.before : Math.min(out.before, w.before);
    }
    return out;
  }
  const t = absBeforeSeconds(p);
  if (t === undefined) return {};
  return negated ? { after: t } : { before: t };
}

function assertGAddress(value: string, field: string): void {
  if (!_isGAddress(value)) {
    throw new AppError(`${field} must be a valid Stellar account address`, {
      code: "VALIDATION_ERROR",
      status: 400,
      details: { field },
    });
  }
}

function assertAssetString(value: string, field: string): void {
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

function assetToString(asset: { asset_type?: string; asset_code?: string; asset_issuer?: string }): string {
  if (asset.asset_type === "native") return "XLM";
  return `${asset.asset_code}:${asset.asset_issuer}`;
}

// ---------------------------------------------------------------------------
//  Helpers
// ---------------------------------------------------------------------------

function parseAsset(assetStr: string | undefined): StellarSdk.Asset {
  if (!assetStr || assetStr === "XLM" || assetStr === "native") return StellarSdk.Asset.native();
  const [code, issuer] = assetStr.split(":");
  return new StellarSdk.Asset(code, issuer);
}

/** SEP-29: refuse to build or send to a memo-required destination without a memo. */
function assertMemoProvided(destinationPublicKey: string, requiresMemo: boolean, memo: string | undefined): void {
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

type CreditBalanceLine = Extract<
  ValidatedHorizonBalanceLine,
  { asset_type: "credit_alphanum4" | "credit_alphanum12" }
>;

/** setOptions signer payload that removes (weight 0) a Horizon signer of any key type. */
function removeSignerOption(signer: { key: string; type: string }) {
  if (signer.type === "sha256_hash") {
    return { sha256Hash: Buffer.from(StellarSdk.StrKey.decodeSha256Hash(signer.key)), weight: 0 };
  }
  if (signer.type === "preauth_tx") {
    return { preAuthTx: Buffer.from(StellarSdk.StrKey.decodePreAuthTx(signer.key)), weight: 0 };
  }
  return { ed25519PublicKey: signer.key, weight: 0 };
}

function findTrustline(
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

function parsePathAssets(path: string[] | undefined): StellarSdk.Asset[] {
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

function isTxBadSeq(err: unknown): boolean {
  if (!(err instanceof StellarSdk.BadResponseError)) return false;
  const resultCodes = (err.response as { extras?: { result_codes?: unknown } } | undefined)
    ?.extras?.result_codes as { transaction?: string } | undefined;
  return resultCodes?.transaction === "tx_bad_seq";
}

function hasResponseStatus(err: unknown, status: number): boolean {
  const candidate = err as
    | {
        response?: { status?: number };
        cause?: { response?: { status?: number } };
      }
    | undefined;
  return candidate?.response?.status === status || candidate?.cause?.response?.status === status;
}

/** Tracker metadata for a parsed envelope. */
function describeEnvelope(parsed: ParsedSignedTransaction): SubmittedEnvelope {
  const tx = parsed.transaction;
  const inner = "innerTransaction" in tx ? tx.innerTransaction : tx;
  const maxTime = Number(inner.timeBounds?.maxTime ?? 0);
  return {
    hash: parsed.hash,
    accountId: parsed.sourcePublicKey,
    fee: String(tx.fee),
    operationCount: inner.operations.length,
    maxTime: maxTime > 0 ? maxTime : undefined,
  };
}

/** Horizon result codes of a failed submission, as a compact JSON string. */
function resultCodesOf(err: unknown): string | undefined {
  const response = (err as { response?: { extras?: { result_codes?: unknown }; data?: { extras?: { result_codes?: unknown } } } })
    ?.response;
  const codes = response?.extras?.result_codes ?? response?.data?.extras?.result_codes;
  return codes ? JSON.stringify(codes) : undefined;
}

function translateSubmissionError(err: unknown, sourcePublicKey: string): unknown {
  if (err instanceof StellarSdk.BadResponseError) {
    const responseObj = err.response as
      | {
          status?: number;
          data?: { extras?: { result_codes?: unknown } };
          extras?: { result_codes?: unknown };
        }
      | undefined;
    const resultCodes = (responseObj?.extras?.result_codes ??
      responseObj?.data?.extras?.result_codes) as
      | { transaction?: string; operations?: string[] }
      | undefined;

    if (resultCodes?.transaction === "tx_bad_seq") {
      return new SequenceConflictError(
        `Payment for account ${sourcePublicKey} was rejected because its sequence ` +
          "number changed between read and submission (tx_bad_seq). This request's " +
          "funds were NOT moved. This should be rare with in-process locking enabled " +
          "— if you're seeing it repeatedly, check whether more than one instance of " +
          "this service is running without LOCK_BACKEND=redis (see docs/concurrency.md). " +
          "Safe to retry.",
        resultCodes
      );
    }

    // Upstream 5xx from Horizon (502/503/504) without transaction result codes
    // is a transient transport/gateway failure, not a deterministic client error (#234).
    if (!resultCodes && isHorizonTransportFailure(err)) {
      return translateHorizonTransportError(err);
    }

    // Classify non-retryable Horizon errors so the caller knows the error
    // is deterministic and retrying won't help.
    const message = (err as Error).message ?? "Horizon submission failed";
    return new NonRetryableHorizonError(
      `Horizon rejected the transaction for account ${sourcePublicKey}: ${message}`,
      resultCodes
    );
  }
  return translateHorizonTransportError(err);
}

const TRANSPORT_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "ERR_SOCKET_CLOSED",
  "ECONNABORTED",
]);

function isHorizonTransportFailure(err: unknown): boolean {
  if (err instanceof AppError) return false;
  const candidate = err as {
    code?: unknown;
    name?: unknown;
    message?: unknown;
    cause?: { code?: unknown; message?: unknown; response?: { status?: unknown } };
    response?: { status?: unknown };
  };
  const status = candidate?.response?.status ?? candidate?.cause?.response?.status;
  // Explicit 4xx HTTP responses from Horizon are client/ledger errors, never transport outages.
  if (typeof status === "number" && status >= 400 && status < 500) {
    return false;
  }
  if (typeof status === "number" && (status === 502 || status === 503 || status === 504)) {
    return true;
  }
  if (err instanceof StellarSdk.NetworkError && !(err instanceof StellarSdk.BadResponseError)) {
    return true;
  }
  if (typeof candidate?.code === "string" && TRANSPORT_ERROR_CODES.has(candidate.code)) {
    return true;
  }
  if (typeof candidate?.cause?.code === "string" && TRANSPORT_ERROR_CODES.has(candidate.cause.code)) {
    return true;
  }
  if (candidate?.name === "AbortError" || candidate?.name === "TimeoutError") {
    return true;
  }
  if (
    typeof candidate?.message === "string" &&
    /(fetch failed|socket hang up|econnrefused|econnreset|etimedout|network error|timeout of \d+ms exceeded)/i.test(
      candidate.message
    )
  ) {
    return true;
  }
  return false;
}

/**
 * Translates low-level Horizon network / 5xx transport failures into a
 * retryable `HORIZON_UNAVAILABLE` (502) AppError without leaking internal
 * hostnames, ports, or stack traces (#234).
 */
function translateHorizonTransportError(err: unknown): unknown {
  if (isHorizonTransportFailure(err)) {
    return new HorizonError("The Stellar network is temporarily unavailable. Please retry shortly.", {
      code: "HORIZON_UNAVAILABLE",
      status: 502,
      retryable: true,
    });
  }
  return err;
}
