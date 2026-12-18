/**
 * Path-payment operations for StellarService: unsigned strict-send /
 * strict-receive builds with server-side slippage (#3), the signed
 * secret-key variants (#7), destination pre-checks, and Horizon path
 * finding. Functions take the service as their first argument so the
 * public API stays on StellarService.
 */
import * as StellarSdk from "@stellar/stellar-sdk";
import { fromStroops, toStroops } from "../utils/stroops";
import { DEFAULT_SLIPPAGE_BPS, maxSendAfterSlippage, minReceiveAfterSlippage } from "../utils/slippage";
import {
  baseAccountId,
  BUILD_TIMEOUT_SECONDS,
  describeUnsignedTransaction,
  UnsignedTransactionInfo,
} from "./transactionEnvelope";
import type { PathPaymentBuild } from "../types/stellar";
import { DestinationNotFundedError, DestinationTrustlineError } from "./stellarErrors";
import {
  accountRequiresMemo,
  assertMemoProvided,
  findTrustline,
  parseAsset,
  parsePathAssets,
} from "./stellarAssets";
import { MIN_STARTING_BALANCE } from "./stellarBalances";
import { currentBaseFee, loadAccountOrNull, loadSourceAccount } from "./stellarAccountReads";
import { submitWithSeqRetry } from "./stellarSubmitOps";
import type { BuildIntent } from "./builtTransactions";
import type { StellarService } from "./stellar";

export async function buildPathPaymentStrictSend(
  svc: StellarService,
  params: {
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
  }
): Promise<PathPaymentBuild> {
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
  const unsigned = await buildPathPaymentTransaction(svc, {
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

export async function buildPathPaymentStrictReceive(
  svc: StellarService,
  params: {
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
  }
): Promise<PathPaymentBuild> {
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
  const unsigned = await buildPathPaymentTransaction(svc, {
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

async function buildPathPaymentTransaction(
  svc: StellarService,
  params: {
    sourcePublicKey: string;
    destinationPublicKey: string;
    destAsset: string;
    memo?: string;
    operation: StellarSdk.xdr.Operation;
    intent: BuildIntent;
  }
): Promise<UnsignedTransactionInfo> {
  const { sourcePublicKey, destinationPublicKey, destAsset, memo, operation, intent } = params;
  const sourceAccount = await loadSourceAccount(svc, sourcePublicKey);
  await assertDestinationCanReceive(svc, destinationPublicKey, destAsset, memo);

  const builder = new StellarSdk.TransactionBuilder(sourceAccount, {
    fee: await currentBaseFee(svc),
    networkPassphrase: svc.networkPassphrase,
  })
    .addOperation(operation)
    .setTimeout(BUILD_TIMEOUT_SECONDS);
  if (memo) builder.addMemo(StellarSdk.Memo.text(memo));
  const tx = builder.build();
  await svc.recordBuilt(tx, intent);
  return describeUnsignedTransaction(tx, svc.networkPassphrase);
}

/**
 * Pre-signing check for path payments: they fail on-chain (after the fee is
 * charged) if the destination is missing, can't hold the asset, or needs a
 * memo. Same rules as `precheckSend`, but fatal here.
 */
async function assertDestinationCanReceive(
  svc: StellarService,
  destinationPublicKey: string,
  destAsset: string,
  memo: string | undefined
): Promise<void> {
  const baseDestination = baseAccountId(destinationPublicKey);
  const asset = parseAsset(destAsset);
  const destination = await loadAccountOrNull(svc, baseDestination);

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
  const trustline = findTrustline(destination, asset, svc.maxResponseBytes);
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

// ---------------------------------------------------------------------------
//  Issue #7 – Path payments (strict-send / strict-receive)
// ---------------------------------------------------------------------------

export async function pathPaymentStrictSend(
  svc: StellarService,
  params: {
    sourceSecretKey: string;
    destinationPublicKey: string;
    sendAmount: string;
    destAsset: string;
    destMin: string;
    path?: string[];
    memo?: string;
  }
) {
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

  return submitWithSeqRetry(
    svc,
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
        networkPassphrase: svc.networkPassphrase,
      }).addOperation(op).setTimeout(30);

      if (memo) builder.addMemo(StellarSdk.Memo.text(memo));
      return builder;
    }
  );
}

export async function pathPaymentStrictReceive(
  svc: StellarService,
  params: {
    sourceSecretKey: string;
    destinationPublicKey: string;
    destAmount: string;
    destAsset: string;
    sendMax: string;
    path?: string[];
    memo?: string;
  }
) {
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

  return submitWithSeqRetry(
    svc,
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
        networkPassphrase: svc.networkPassphrase,
      }).addOperation(op).setTimeout(30);

      if (memo) builder.addMemo(StellarSdk.Memo.text(memo));
      return builder;
    }
  );
}
