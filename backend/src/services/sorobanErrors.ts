import { AppError, ErrorCode } from "../errors/appError";

export {
  UpstreamResponseTooLargeError,
  UpstreamValidationError,
} from "./upstreamValidation";

export class SorobanNotConfiguredError extends AppError {
  constructor(message = "Soroban contract integration is not configured (missing contract ID)") {
    super(message, {
      code: "SOROBAN_NOT_CONFIGURED",
      retryable: false,
      status: 503,
    });
  }
}

export class SorobanSimulationError extends AppError {
  constructor(message: string, readonly raw?: string) {
    super(message, {
      code: "SOROBAN_SIMULATION_FAILED",
      details: raw ? { raw } : undefined,
      retryable: false,
      status: 422,
    });
  }
}

export class SorobanTransactionError extends AppError {
  constructor(message: string, readonly hash: string) {
    super(message, {
      code: "SOROBAN_TX_FAILED",
      details: { hash },
      retryable: false,
      status: 502,
    });
  }
}

/** Soroban RPC couldn't be reached (or is shedding load). Safe to retry. */
export class SorobanUnavailableError extends AppError {
  constructor(message = "Soroban RPC is unavailable. Try again shortly.") {
    super(message, {
      code: "SOROBAN_UNAVAILABLE",
      retryable: true,
      status: 503,
    });
  }
}

/**
 * The prepared transaction no longer fits the ledger — e.g. `txSorobanInvalid`
 * because the footprint changed after simulation, or the sequence moved. The
 * client must rebuild (which re-simulates) and sign again.
 */
export class SorobanRebuildRequiredError extends AppError {
  constructor(message: string, readonly resultCode: string) {
    super(message, {
      code: "SOROBAN_REBUILD_REQUIRED",
      details: { resultCode },
      retryable: true,
      status: 409,
    });
  }
}

/**
 * A simulation failed with a known globe-wallet contract error. `apiCode` is
 * the stable code from globeWalletErrors.ts (e.g. SPEND_LIMIT_EXCEEDED), so a
 * client can branch on it instead of parsing the message.
 */
export class SorobanContractError extends AppError {
  constructor(message: string, apiCode: string, contractErrorCode: number, readonly raw?: string) {
    super(message, {
      code: apiCode as ErrorCode,
      details: { contractErrorCode, ...(raw ? { raw } : {}) },
      retryable: false,
      status: 422,
    });
  }
}

/**
 * Every Soroban-specific transaction result code from stellar-base
 * (`TransactionResultCode`), mapped to a stable API error code and a
 * user-facing message. Keeping this exhaustive ensures no Soroban result code
 * falls through to a generic error.
 */
export const SOROBAN_RESULT_CODE_MESSAGES: Record<string, { code: ErrorCode; message: string }> = {
  txSuccess: { code: "SOROBAN_TX_FAILED", message: "Transaction succeeded." },
  txFeeBumpInnerSuccess: { code: "SOROBAN_TX_FAILED", message: "Fee-bump transaction succeeded." },
  txFailed: { code: "SOROBAN_TX_FAILED", message: "Transaction failed." },
  txTooEarly: { code: "SOROBAN_TX_FAILED", message: "Transaction submitted before its valid time window." },
  txTooLate: { code: "SOROBAN_TX_FAILED", message: "Transaction submitted after its valid time window." },
  txMissingOperation: { code: "SOROBAN_TX_FAILED", message: "Transaction contains no operations." },
  txBadSeq: { code: "SOROBAN_TX_FAILED", message: "Transaction sequence number is invalid." },
  txBadAuth: { code: "SOROBAN_TX_FAILED", message: "Transaction authentication failed." },
  txInsufficientBalance: { code: "SOROBAN_TX_FAILED", message: "Insufficient balance to pay transaction fees." },
  txNoAccount: { code: "SOROBAN_TX_FAILED", message: "Source account does not exist." },
  txInsufficientFee: { code: "SOROBAN_TX_FAILED", message: "Transaction fee is below the network minimum." },
  txBadSponsorship: { code: "SOROBAN_TX_FAILED", message: "Transaction sponsorship is invalid." },
  txBadMinSeqAgeOrGap: { code: "SOROBAN_TX_FAILED", message: "Transaction minimum sequence age or gap is invalid." },
  txMalformed: { code: "SOROBAN_TX_FAILED", message: "Transaction is malformed." },
  txSorobanInvalid: { code: "SOROBAN_REBUILD_REQUIRED", message: "Soroban transaction is invalid and must be rebuilt." },
  txFeeBumpInnerFailed: { code: "SOROBAN_TX_FAILED", message: "Fee-bump inner transaction failed." },
};

/**
 * Resolve a Soroban transaction result code to a stable error code and message.
 * Returns `undefined` only for codes not present in the mapping above.
 */
export function mapSorobanResultCode(
  resultCode: string,
): { code: ErrorCode; message: string } | undefined {
  return SOROBAN_RESULT_CODE_MESSAGES[resultCode];
}
