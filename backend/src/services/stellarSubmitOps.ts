/**
 * Submission operations for StellarService: the tx_bad_seq retry loop,
 * client-signed envelope relay with status tracking, fee-bump builds, and
 * Horizon error translation. Functions take the service as their first
 * argument so the public API stays on StellarService.
 */
import * as StellarSdk from "@stellar/stellar-sdk";
import { AppError } from "../errors/appError";
import {
  assertNotExpired,
  ParsedSignedTransaction,
  SubmitSignedPending,
  SubmitSignedResult,
} from "./transactionEnvelope";
import {
  isUpstreamValidationFailure,
  validateHorizonSubmitResponse,
  validateHorizonTransactionLookup,
} from "./upstreamValidation";
import {
  MemoRequiredError,
  PathExpiredError,
  TransactionAlreadySubmittedError,
  TransactionExpiredError,
} from "./stellarErrors";
import {
  describeEnvelope,
  hasResponseStatus,
  isTxBadSeq,
  resultCodesOf,
  translateSubmissionError,
} from "./stellarErrorMapping";
import { MAX_FEE_BUMP_STROOPS_PER_OP } from "./stellarBalances";
import { currentBaseFee } from "./stellarAccountReads";
import type { StellarService } from "./stellar";

const MAX_SEQ_RETRIES = 3;

/** How many ms to pause between retries (exponential back-off seed). */
const RETRY_BASE_DELAY_MS = 200;

/** Path payment result codes that mean "the quote no longer holds" rather than a deterministic failure. */
const PATH_EXPIRED_OPERATION_CODES = ["op_too_few_offers", "op_under_dest_min", "op_over_source_max"];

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

export async function submitWithSeqRetry(
  svc: StellarService,
  sourcePublicKey: string,
  sourceKeypair: StellarSdk.Keypair,
  methodName: string,
  buildTransactionBuilder: (
    account: ConstructorParameters<typeof StellarSdk.TransactionBuilder>[0]
  ) => StellarSdk.TransactionBuilder
) {
  return svc.accountLock.withLock(sourcePublicKey, async () => {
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

      const sourceAccount = await svc.getAccount(sourcePublicKey);
      const builder = buildTransactionBuilder(sourceAccount);
      const tx = builder.build();
      tx.sign(sourceKeypair);

      try {
        const result = validateHorizonSubmitResponse(
          await svc.server.submitTransaction(tx),
          svc.maxResponseBytes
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

// ---------------------------------------------------------------------------
//  Issue #2 – Submit a client-signed envelope
// ---------------------------------------------------------------------------
// The client signed a specific sequence number, so unlike `sendPayment` this
// never re-signs or retries with a fresh sequence: a failure is reported and
// the client rebuilds. Plain and fee-bump envelopes are both accepted.
// ---------------------------------------------------------------------------

export async function submitSigned(
  svc: StellarService,
  params: { signedXdr: string }
): Promise<SubmitSignedResult | SubmitSignedPending> {
  const parsed = svc.parseSignedTransaction(params.signedXdr);
  // #194 — only relay what this API built (exact hash match).
  if (svc.builtTxs) await svc.builtTxs.verify(parsed);
  assertNotExpired(parsed.transaction);
  return relayParsed(svc, parsed);
}

/** Ledger lookup for the tracker: null while Horizon doesn't know the hash. */
export async function lookupTransactionOutcome(
  svc: StellarService,
  hash: string
): Promise<{ successful: boolean; ledger: number } | null> {
  try {
    const raw = await svc.server.transactions().transaction(hash).call();
    validateHorizonTransactionLookup(raw, svc.maxResponseBytes);
    const record = raw as unknown as { successful: boolean; ledger_attr?: number; ledger?: number };
    return { successful: record.successful, ledger: Number(record.ledger_attr ?? record.ledger ?? 0) };
  } catch (err) {
    if (hasResponseStatus(err, 404)) return null;
    throw err;
  }
}

/** Submit an already parsed and vetted envelope, recording its status. */
export async function relayParsed(
  svc: StellarService,
  parsed: ParsedSignedTransaction
): Promise<SubmitSignedResult | SubmitSignedPending> {
  const envelope = describeEnvelope(parsed);
  await svc.tracker?.submitting(envelope);

  try {
    const response = validateHorizonSubmitResponse(
      await svc.server.submitTransaction(parsed.transaction),
      svc.maxResponseBytes
    );
    await svc.tracker?.settled(envelope, {
      status: response.successful ? "success" : "failed",
      ledger: response.ledger,
    });
    return { hash: response.hash, ledger: response.ledger, successful: response.successful };
  } catch (err) {
    // A gateway timeout says nothing about whether the transaction landed.
    if (hasResponseStatus(err, 504)) {
      await svc.tracker?.settled(envelope, { status: "pending" });
      return { hash: parsed.hash, status: "pending" };
    }
    const translated = await translateSignedSubmissionError(svc, err, parsed);
    await svc.tracker?.settled(envelope, {
      status: "failed",
      errorMessage: (translated as Error)?.message,
      resultCodes: resultCodesOf(err),
    });
    throw translated;
  }
}

async function translateSignedSubmissionError(
  svc: StellarService,
  err: unknown,
  parsed: ParsedSignedTransaction
): Promise<unknown> {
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
    if (txCode === "tx_bad_seq" && (await transactionExists(svc, parsed.hash))) {
      return new TransactionAlreadySubmittedError(parsed.hash);
    }
  }
  return translateSubmissionError(err, parsed.sourcePublicKey);
}

async function transactionExists(svc: StellarService, hash: string): Promise<boolean> {
  try {
    validateHorizonTransactionLookup(
      await svc.server.transactions().transaction(hash).call(),
      svc.maxResponseBytes
    );
    return true;
  } catch (err) {
    if (isUpstreamValidationFailure(err)) {
      throw err;
    }
    return false;
  }
}

/**
 * Wrap a client-signed inner transaction in an UNSIGNED fee-bump envelope
 * paid by `feeSource`. The fee source signs it client-side and submits it
 * through /wallet/submit; no secret key ever reaches the API.
 *
 * `fee` is the per-operation fee in stroops (Stellar charges fee-bumps for
 * the inner operations + 1). It must be at least the inner transaction's
 * own per-operation rate and the network base fee.
 */
export async function buildFeeBump(
  svc: StellarService,
  params: { innerXdr: string; feeSource: string; fee?: string }
): Promise<{
  xdr: string;
  hash: string;
  innerHash: string;
  feeSource: string;
  fee: string;
  networkPassphrase: string;
}> {
  const parsed = svc.parseSignedTransaction(params.innerXdr);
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
  const baseFee = Number(await currentBaseFee(svc));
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
    svc.networkPassphrase
  );
  return {
    xdr: bump.toXDR(),
    hash: Buffer.from(bump.hash()).toString("hex"),
    innerHash: parsed.hash,
    feeSource: params.feeSource,
    fee: String(fee),
    networkPassphrase: svc.networkPassphrase,
  };
}

/**
 * Submit a classic transaction its co-signers have already fully signed
 * (multisig). Unlike `submitSigned`, the envelope need not have been built
 * by this API — co-signers may assemble it elsewhere — so the caller must
 * check signer membership and collected weight first (see the
 * /wallet/submit-multisig route and /pending-txs/:id/submit).
 */
export async function submitCosigned(
  svc: StellarService,
  signedXdr: string
): Promise<SubmitSignedResult | SubmitSignedPending> {
  const parsed = svc.parseSignedTransaction(signedXdr);
  assertNotExpired(parsed.transaction);
  return relayParsed(svc, parsed);
}
