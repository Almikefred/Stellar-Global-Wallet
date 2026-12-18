/**
 * Horizon error inspection and translation for the Stellar service: result
 * codes, transport-failure classification, and the user-facing error
 * envelopes thrown for failed submissions. Pure functions — no I/O.
 */
import * as StellarSdk from "@stellar/stellar-sdk";
import { AppError, HorizonError } from "../errors/appError";
import {
  NonRetryableHorizonError,
  SequenceConflictError,
} from "./stellarErrors";
import type { ParsedSignedTransaction } from "./transactionEnvelope";
import type { SubmittedEnvelope } from "./submissionTracker";

export function isTxBadSeq(err: unknown): boolean {
  if (!(err instanceof StellarSdk.BadResponseError)) return false;
  const resultCodes = (err.response as { extras?: { result_codes?: unknown } } | undefined)
    ?.extras?.result_codes as { transaction?: string } | undefined;
  return resultCodes?.transaction === "tx_bad_seq";
}

export function hasResponseStatus(err: unknown, status: number): boolean {
  const candidate = err as
    | {
        response?: { status?: number };
        cause?: { response?: { status?: number } };
      }
    | undefined;
  return candidate?.response?.status === status || candidate?.cause?.response?.status === status;
}

/** Tracker metadata for a parsed envelope. */
export function describeEnvelope(parsed: ParsedSignedTransaction): SubmittedEnvelope {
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
export function resultCodesOf(err: unknown): string | undefined {
  const response = (err as { response?: { extras?: { result_codes?: unknown }; data?: { extras?: { result_codes?: unknown } } } })
    ?.response;
  const codes = response?.extras?.result_codes ?? response?.data?.extras?.result_codes;
  return codes ? JSON.stringify(codes) : undefined;
}

export function translateSubmissionError(err: unknown, sourcePublicKey: string): unknown {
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

export function isHorizonTransportFailure(err: unknown): boolean {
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
export function translateHorizonTransportError(err: unknown): unknown {
  if (isHorizonTransportFailure(err)) {
    return new HorizonError("The Stellar network is temporarily unavailable. Please retry shortly.", {
      code: "HORIZON_UNAVAILABLE",
      status: 502,
      retryable: true,
    });
  }
  return err;
}
