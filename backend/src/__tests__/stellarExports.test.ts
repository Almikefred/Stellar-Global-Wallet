/**
 * The stellar.ts split moved types and helpers into focused modules but kept
 * every public export on "./stellar" for compatibility. This test pins that
 * surface so a future cleanup can't silently break importers.
 */
import * as stellar from "../services/stellar";
import * as stellarAssets from "../services/stellarAssets";
import * as stellarBalances from "../services/stellarBalances";
import * as claimPredicate from "../services/claimPredicate";
import type * as stellarTypes from "../types/stellar";

describe("stellar.ts re-export compatibility", () => {
  it("re-exports the moved pure helpers by reference", () => {
    expect(stellar.accountRequiresMemo).toBe(stellarAssets.accountRequiresMemo);
    expect(stellar.spendableBalance).toBe(stellarBalances.spendableBalance);
    expect(stellar.evaluateClaimPredicate).toBe(claimPredicate.evaluateClaimPredicate);
    expect(stellar.isPredicateSatisfied).toBe(claimPredicate.isPredicateSatisfied);
  });

  it("re-exports the moved constants", () => {
    expect(stellar.MIN_STARTING_BALANCE).toBe("1");
    expect(stellar.BASE_RESERVE).toBe("0.5");
    expect(stellar.MAX_FEE_BUMP_STROOPS_PER_OP).toBe(10_000_000);
  });

  it("exposes the full StellarService method surface", () => {
    const names = [
      "getAccount",
      "loadAccountOrNull",
      "getBalances",
      "getTransactions",
      "getPaymentHistory",
      "getHistory",
      "getTransactionDetail",
      "destinationRequiresMemo",
      "sendPayment",
      "resolveSendOperation",
      "buildPayment",
      "submitSigned",
      "submitCosigned",
      "lookupTransactionOutcome",
      "setSubmissionTracker",
      "parseSignedTransaction",
      "buildPathPaymentStrictSend",
      "buildPathPaymentStrictReceive",
      "pathPaymentStrictSend",
      "pathPaymentStrictReceive",
      "findStrictSendPaths",
      "findStrictReceivePaths",
      "buildPartialTransaction",
      "buildFeeBump",
      "precheckSend",
      "iteratePaymentsForExport",
      "getAccountThresholds",
      "buildTrustlineTransaction",
      "buildCloseAccountTransaction",
      "dryRunCloseAccount",
      "listClaimableBalances",
      "buildClaimClaimableBalanceTransaction",
      "buildReclaimClaimableBalanceTransaction",
      "generateKeypair",
      "recordBuilt",
    ];
    const prototype = stellar.StellarService.prototype as unknown as Record<
      string,
      unknown
    >;
    for (const name of names) {
      expect(typeof prototype[name]).toBe("function");
    }
  });

  it("type module exports the moved DTO types", () => {
    // Compile-time only: the imports above must resolve.
    const _t: stellarTypes.PaymentHistoryItem | null = null;
    const _c: stellarTypes.CloseAccountBuild | null = null;
    const _s: stellarTypes.SendPrecheckResult | null = null;
    void _t;
    void _c;
    void _s;
    expect(true).toBe(true);
  });
});
