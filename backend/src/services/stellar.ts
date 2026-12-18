/**
 * StellarService — the wallet's Horizon-facing service.
 *
 * This file is intentionally thin: it owns the shared Horizon server,
 * network passphrase, account lock, built-transaction registry and
 * submission tracker, and delegates every operation to a focused module:
 *
 * - `stellarAccountReads.ts`  — account/balance/history/path reads
 * - `stellarActivityReads.ts` — payments feed, history, CSV export iterator
 * - `stellarSendOps.ts`       — sends, unsigned builds, precheck
 * - `stellarPathPayments.ts`  — path payment builds and signed variants
 * - `stellarSubmitOps.ts`     — signed-envelope relay, fee-bump, seq retry
 * - `stellarAccountOps.ts`    — trustline, close-account, claimable balances
 * - `stellarAssets.ts`        — pure asset/memo/trustline helpers
 * - `stellarBalances.ts`      — reserve/spendable math and constants
 * - `stellarErrorMapping.ts`  — Horizon error classification/translation
 * - `claimPredicate.ts`       — claimable-balance predicate evaluation
 * - `types/stellar.ts`        — the DTO types re-exported below
 *
 * The fields below are public (not private) so the stellar*Ops modules can
 * reach the shared server and config without a service locator; they are
 * not part of the route-facing contract — routes only call the methods.
 */
import * as StellarSdk from "@stellar/stellar-sdk";
import { config } from "../config";
import { AccountLock, InProcessAccountLock } from "./locks/accountLock";
import { BuildIntent, BuiltTransactionRegistry } from "./builtTransactions";
import type { SubmissionTracker } from "./submissionTracker";
import {
  ParsedSignedTransaction,
  parseSignedTransaction,
} from "./transactionEnvelope";
import type { TransactionDetail, TransactionSummary } from "@stellar-global-wallet/types";
import {
  DEFAULT_UPSTREAM_MAX_RESPONSE_BYTES,
  installUpstreamHttpGuards,
} from "./upstreamValidation";
import { coalesceHorizonReads } from "./singleFlight";
import * as accountReads from "./stellarAccountReads";
import * as activityReads from "./stellarActivityReads";
import * as sendOps from "./stellarSendOps";
import * as pathPayments from "./stellarPathPayments";
import * as submitOps from "./stellarSubmitOps";
import * as accountOps from "./stellarAccountOps";
import type {
  ClaimClaimableBalanceBuild,
  ClaimableBalanceList,
  CloseAccountBuild,
  CloseAccountDryRun,
  PaymentExportRecord,
  PathPaymentBuild,
  PaymentHistoryItem,
  SendPrecheckResult,
  SendOperationType,
} from "../types/stellar";
import type { PaymentFilters } from "./paymentFilters";
import type { HistoryFilters, HistoryPage } from "./transactionHistory";
import type { SubmitSignedPending, SubmitSignedResult, UnsignedTransactionInfo } from "./transactionEnvelope";

// Re-exported for backward compatibility — this used to be declared locally
// here. The canonical definition now lives in packages/types (issue #107)
// so it can be shared with future SDK/client packages.
export type { TransactionSummary };

// Types moved to src/types/stellar.ts; re-exported so existing imports of
// "./stellar" keep working.
export type {
  ClaimClaimableBalanceBuild,
  ClaimableBalanceInfo,
  ClaimableBalanceList,
  CloseAccountBlockingCondition,
  CloseAccountBuild,
  CloseAccountDryRun,
  CloseAccountOperationSummary,
  CloseAccountSimulation,
  PathPaymentBuild,
  PaymentExportRecord,
  PaymentHistoryItem,
  SendOperationType,
  SendPrecheckResult,
  SendPrecheckWarning,
} from "../types/stellar";

// Helpers and constants moved to focused modules; re-exported for
// compatibility (horizonService, claimableBalances, tests import these
// from "./stellar").
export { accountRequiresMemo } from "./stellarAssets";
export {
  evaluateClaimPredicate,
  isPredicateSatisfied,
} from "./claimPredicate";
export {
  BASE_RESERVE,
  MAX_FEE_BUMP_STROOPS_PER_OP,
  MIN_STARTING_BALANCE,
  spendableBalance,
} from "./stellarBalances";

export interface StellarServiceOptions {
  horizonUrl?: string;
  networkPassphrase?: string;
  /** Cap on Horizon response bodies (defaults to HORIZON_MAX_RESPONSE_BYTES). */
  maxResponseBytes?: number;
}

export class StellarService {
  /** Shared Horizon server. Public for the stellar*Ops modules — not a route-facing field. */
  readonly server: StellarSdk.Horizon.Server;
  readonly networkPassphrase: string;
  readonly accountLock: AccountLock;
  /**
   * #194 — when set, every build is recorded and `submitSigned` refuses
   * envelopes that don't match a recorded build. Production wiring
   * (index.ts) always sets it; unit tests that don't care leave it null.
   */
  readonly builtTxs: BuiltTransactionRegistry | null;
  readonly maxResponseBytes: number;
  /** Submission tracker — see `setSubmissionTracker`. Public for stellarSubmitOps. */
  tracker: SubmissionTracker | null = null;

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
    // Coalesce identical in-flight Horizon GETs so dashboard polling does not
    // multiply upstream calls (see singleFlight.ts).
    coalesceHorizonReads(
      (this.server as unknown as { httpClient?: unknown }).httpClient
    );
  }

  /** Record an unsigned transaction a build endpoint is about to return (#194). */
  async recordBuilt(tx: StellarSdk.Transaction, intent: BuildIntent): Promise<void> {
    if (this.builtTxs) await this.builtTxs.record(tx, intent);
  }

  generateKeypair(): StellarSdk.Keypair {
    return StellarSdk.Keypair.random();
  }

  // -------------------------------------------------------------------------
  // Delegates — implementations live in the stellar*Ops modules.
  // -------------------------------------------------------------------------

  async getAccount(publicKey: string) {
    return accountReads.getAccount(this, publicKey);
  }

  /** Like `getAccount`, but resolves to `null` instead of throwing on 404. */
  async loadAccountOrNull(publicKey: string): Promise<StellarSdk.Horizon.AccountResponse | null> {
    return accountReads.loadAccountOrNull(this, publicKey);
  }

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
    return accountOps.buildTrustlineTransaction(this, params);
  }

  async getBalances(publicKey: string): Promise<Record<string, string>> {
    return accountReads.getBalances(this, publicKey);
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
    return accountReads.getTransactions(this, publicKey, optionsOrLimit);
  }

  async getPaymentHistory(
    publicKey: string,
    options?: { limit?: number; cursor?: string; filters?: PaymentFilters }
  ): Promise<{
    payments: PaymentHistoryItem[];
    next: string | undefined;
    hasMore: boolean;
    scanCapped?: boolean;
  }> {
    return activityReads.getPaymentHistory(this, publicKey, options);
  }

  async getHistory(
    publicKey: string,
    options: { limit?: number; cursor?: string; filters?: HistoryFilters } = {}
  ): Promise<HistoryPage> {
    return activityReads.getHistory(this, publicKey, options);
  }

  async getTransactionDetail(hash: string, perspective?: string): Promise<TransactionDetail> {
    return accountReads.getTransactionDetail(this, hash, perspective);
  }

  async destinationRequiresMemo(publicKey: string): Promise<boolean> {
    return accountReads.destinationRequiresMemo(this, publicKey);
  }

  async sendPayment(params: {
    sourceSecretKey: string;
    destinationPublicKey: string;
    amount: string;
    asset?: string;
    memo?: string;
  }) {
    return sendOps.sendPayment(this, params);
  }

  async resolveSendOperation(
    destinationPublicKey: string,
    asset: string | undefined,
    amount: string
  ): Promise<{ operation: StellarSdk.xdr.Operation; operationType: SendOperationType }> {
    return sendOps.resolveSendOperation(this, destinationPublicKey, asset, amount);
  }

  async buildPayment(params: {
    sourcePublicKey: string;
    destinationPublicKey: string;
    amount: string;
    asset?: string;
    memo?: string;
  }): Promise<UnsignedTransactionInfo & { operationType: SendOperationType }> {
    return sendOps.buildPayment(this, params);
  }

  /** Parses and sanity-checks a signed envelope (see `parseSignedTransaction`) against this network. */
  parseSignedTransaction(signedXdr: string): ParsedSignedTransaction {
    return parseSignedTransaction(signedXdr, this.networkPassphrase);
  }

  async submitSigned(params: { signedXdr: string }): Promise<SubmitSignedResult | SubmitSignedPending> {
    return submitOps.submitSigned(this, params);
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
    return submitOps.lookupTransactionOutcome(this, hash);
  }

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
    return pathPayments.buildPathPaymentStrictSend(this, params);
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
    return pathPayments.buildPathPaymentStrictReceive(this, params);
  }

  async precheckSend(params: {
    sourcePublicKey: string;
    destinationPublicKey: string;
    amount: string;
    asset?: string;
    memo?: string;
  }): Promise<SendPrecheckResult> {
    return sendOps.precheckSend(this, params);
  }

  async *iteratePaymentsForExport(
    publicKey: string,
    options: { from: Date; to: Date; pageSize?: number }
  ): AsyncGenerator<PaymentExportRecord[]> {
    yield* activityReads.iteratePaymentsForExport(this, publicKey, options);
  }

  async pathPaymentStrictSend(params: {
    sourceSecretKey: string;
    destinationPublicKey: string;
    sendAmount: string;
    destAsset: string;
    destMin: string;
    path?: string[];
    memo?: string;
  }) {
    return pathPayments.pathPaymentStrictSend(this, params);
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
    return pathPayments.pathPaymentStrictReceive(this, params);
  }

  async findStrictSendPaths(params: {
    sourceAmount: string;
    sourceAsset?: string;
    destinationAsset: string;
    destinationPublicKey?: string;
  }): Promise<unknown[]> {
    return accountReads.findStrictSendPaths(this, params);
  }

  async findStrictReceivePaths(params: {
    destinationAmount: string;
    destinationAsset: string;
    sourceAsset?: string;
    destinationPublicKey?: string;
  }): Promise<unknown[]> {
    return accountReads.findStrictReceivePaths(this, params);
  }

  async buildPartialTransaction(params: {
    sourceSecretKey: string;
    destinationPublicKey: string;
    amount: string;
    asset?: string;
    memo?: string;
  }): Promise<{ xdr: string; hash: string; operationType: SendOperationType }> {
    return sendOps.buildPartialTransaction(this, params);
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
   */
  async buildFeeBump(params: { innerXdr: string; feeSource: string; fee?: string }): Promise<{
    xdr: string;
    hash: string;
    innerHash: string;
    feeSource: string;
    fee: string;
    networkPassphrase: string;
  }> {
    return submitOps.buildFeeBump(this, params);
  }

  /**
   * Submit a classic transaction its co-signers have already fully signed
   * (multisig). Unlike `submitSigned`, the envelope need not have been built
   * by this API — co-signers may assemble it elsewhere — so the caller must
   * check signer membership and collected weight first (see the
   * /wallet/submit-multisig route and /pending-txs/:id/submit).
   */
  async submitCosigned(signedXdr: string): Promise<SubmitSignedResult | SubmitSignedPending> {
    return submitOps.submitCosigned(this, signedXdr);
  }

  async getAccountThresholds(publicKey: string): Promise<{
    lowThreshold: number;
    mediumThreshold: number;
    highThreshold: number;
    signers: Array<{ key: string; weight: number }>;
  }> {
    return accountReads.getAccountThresholds(this, publicKey);
  }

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
    return accountOps.buildCloseAccountTransaction(this, params);
  }

  async dryRunCloseAccount(params: {
    account: string;
    destination: string;
    convertAssets?: string[];
    sendAssets?: string[];
    removeSigners?: boolean;
    removeData?: boolean;
    slippageBps?: number;
  }): Promise<CloseAccountDryRun> {
    return accountOps.dryRunCloseAccount(this, params);
  }

  async listClaimableBalances(
    account: string,
    page: { limit?: number; cursor?: string } = {}
  ): Promise<ClaimableBalanceList> {
    return accountOps.listClaimableBalances(this, account, page);
  }

  async buildClaimClaimableBalanceTransaction(params: {
    account: string;
    balanceId: string;
  }): Promise<ClaimClaimableBalanceBuild> {
    return accountOps.buildClaimClaimableBalanceTransaction(this, params);
  }

  async buildReclaimClaimableBalanceTransaction(params: {
    account: string;
    balanceId: string;
  }): Promise<ClaimClaimableBalanceBuild> {
    return accountOps.buildReclaimClaimableBalanceTransaction(this, params);
  }
}
