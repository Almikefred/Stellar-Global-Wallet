/**
 * Send/build operations for StellarService: secret-key sends, unsigned
 * payment builds for client-side signing, multi-sig partial builds, and the
 * read-only pre-signing check. Functions take the service as their first
 * argument so the public API stays on StellarService.
 */
import * as StellarSdk from "@stellar/stellar-sdk";
import { toStroops } from "../utils/stroops";
import { baseAccountId, BUILD_TIMEOUT_SECONDS, describeUnsignedTransaction, UnsignedTransactionInfo } from "./transactionEnvelope";
import type {
  SendOperationType,
  SendPrecheckResult,
  SendPrecheckWarning,
} from "../types/stellar";
import { DestinationNotFundedError } from "./stellarErrors";
import {
  accountRequiresMemo,
  assertMemoProvided,
  findTrustline,
  parseAsset,
} from "./stellarAssets";
import { MIN_STARTING_BALANCE, spendableBalance } from "./stellarBalances";
import { loadAccountOrNull, loadSourceAccount, currentBaseFee } from "./stellarAccountReads";
import { submitWithSeqRetry } from "./stellarSubmitOps";
import type { StellarService } from "./stellar";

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

export async function resolveSendOperation(
  svc: StellarService,
  destinationPublicKey: string,
  asset: string | undefined,
  amount: string
): Promise<{ operation: StellarSdk.xdr.Operation; operationType: SendOperationType }> {
  const stellarAsset = parseAsset(asset);
  const destination = await loadAccountOrNull(svc, destinationPublicKey);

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

export async function sendPayment(
  svc: StellarService,
  params: {
    sourceSecretKey: string;
    destinationPublicKey: string;
    amount: string;
    asset?: string;
    memo?: string;
  }
) {
  const { sourceSecretKey, destinationPublicKey, amount, asset, memo } = params;
  const sourceKeypair = StellarSdk.Keypair.fromSecret(sourceSecretKey);
  const sourcePublicKey = sourceKeypair.publicKey();

  // SEP-29: check whether the destination account requires a memo before
  // building the transaction. This prevents accidental fund loss when
  // sending to custodial/exchange accounts that rely on the memo to
  // credit the deposit.
  assertMemoProvided(
    destinationPublicKey,
    await svc.destinationRequiresMemo(destinationPublicKey),
    memo
  );

  // #65 — an unfunded destination needs createAccount, not payment.
  const { operation } = await resolveSendOperation(svc, destinationPublicKey, asset, amount);

  // Two concurrent sends from the same source account both read the same
  // starting sequence number and race on submission: the loser gets a
  // bare Horizon tx_bad_seq. Serializing per source account here — load
  // account, build, sign, submit as one atomic unit of work — means each
  // submission always starts from the sequence number left behind by the
  // previous one instead of a stale read. See docs/concurrency.md for
  // why this only holds within a single process and what closes the gap
  // across multiple instances.
  return submitWithSeqRetry(
    svc,
    sourcePublicKey,
    sourceKeypair,
    "sendPayment",
    (sourceAccount) => {
      const builder = new StellarSdk.TransactionBuilder(sourceAccount, {
        fee: StellarSdk.BASE_FEE,
        networkPassphrase: svc.networkPassphrase,
      })
        .addOperation(operation)
        .setTimeout(30);
      if (memo) builder.addMemo(StellarSdk.Memo.text(memo));
      return builder;
    }
  );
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

export async function buildPayment(
  svc: StellarService,
  params: {
    sourcePublicKey: string;
    destinationPublicKey: string;
    amount: string;
    asset?: string;
    memo?: string;
  }
): Promise<UnsignedTransactionInfo & { operationType: SendOperationType }> {
  const { sourcePublicKey, destinationPublicKey, amount, asset, memo } = params;
  const sourceAccount = await loadSourceAccount(svc, sourcePublicKey);

  // Lookups run against the underlying G... account when the destination
  // is muxed; only the payment operation carries the M... address.
  const baseDestination = baseAccountId(destinationPublicKey);
  assertMemoProvided(baseDestination, await svc.destinationRequiresMemo(baseDestination), memo);

  const resolved = await resolveSendOperation(svc, baseDestination, asset, amount);
  const operation =
    resolved.operationType === "payment" && baseDestination !== destinationPublicKey
      ? StellarSdk.Operation.payment({
          destination: destinationPublicKey,
          asset: parseAsset(asset),
          amount,
        })
      : resolved.operation;

  const builder = new StellarSdk.TransactionBuilder(sourceAccount, {
    fee: await currentBaseFee(svc),
    networkPassphrase: svc.networkPassphrase,
  })
    .addOperation(operation)
    .setTimeout(BUILD_TIMEOUT_SECONDS);
  if (memo) builder.addMemo(StellarSdk.Memo.text(memo));

  const tx = builder.build();
  await svc.recordBuilt(tx, {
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
    ...describeUnsignedTransaction(tx, svc.networkPassphrase),
    operationType: resolved.operationType,
  };
}

/**
 * Builds a payment transaction, signs it with the provided secret key, and
 * returns the base64-encoded XDR so that co-signers can add their
 * signatures before final submission.
 */
export async function buildPartialTransaction(
  svc: StellarService,
  params: {
    sourceSecretKey: string;
    destinationPublicKey: string;
    amount: string;
    asset?: string;
    memo?: string;
  }
): Promise<{ xdr: string; hash: string; operationType: SendOperationType }> {
  const { sourceSecretKey, destinationPublicKey, amount, asset, memo } = params;
  const sourceKeypair = StellarSdk.Keypair.fromSecret(sourceSecretKey);
  const sourcePublicKey = sourceKeypair.publicKey();

  // #65 — an unfunded destination needs createAccount, not payment.
  const { operation, operationType } = await resolveSendOperation(
    svc,
    destinationPublicKey,
    asset,
    amount
  );

  return svc.accountLock.withLock(sourcePublicKey, async () => {
    const sourceAccount = await svc.getAccount(sourcePublicKey);

    const builder = new StellarSdk.TransactionBuilder(sourceAccount, {
      fee: StellarSdk.BASE_FEE,
      networkPassphrase: svc.networkPassphrase,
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

// ---------------------------------------------------------------------------
//  Issue #64 – Pre-signing destination checks
// ---------------------------------------------------------------------------
// Read-only: loads the source and destination once each and reports every
// problem that would make the send fail (or lose funds) after signing. Never
// throws for a "bad" send — those come back as warnings — only for invalid
// input or Horizon being unreachable.
// ---------------------------------------------------------------------------

export async function precheckSend(
  svc: StellarService,
  params: {
    sourcePublicKey: string;
    destinationPublicKey: string;
    amount: string;
    asset?: string;
    memo?: string;
  }
): Promise<SendPrecheckResult> {
  const { sourcePublicKey, destinationPublicKey, amount, asset, memo } = params;
  const stellarAsset = parseAsset(asset);
  const warnings: SendPrecheckWarning[] = [];
  const assetLabel = stellarAsset.isNative() ? "XLM" : stellarAsset.getCode();

  const [source, destination] = await Promise.all([
    loadAccountOrNull(svc, sourcePublicKey),
    sourcePublicKey === destinationPublicKey
      ? Promise.resolve(null)
      : loadAccountOrNull(svc, destinationPublicKey),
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
    spendable = spendableBalance(source, stellarAsset, svc.maxResponseBytes);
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
      const trustline = findTrustline(destinationAccount, stellarAsset, svc.maxResponseBytes);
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
