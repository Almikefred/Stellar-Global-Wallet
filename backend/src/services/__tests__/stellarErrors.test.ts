import { mapStellarError } from '../stellarErrors';
import { mapSorobanError } from '../sorobanErrors';

/**
 * Enumerates every transaction result code exposed by stellar-base and asserts
 * that each one maps to a specific, non-generic error. This guards against
 * unmapped codes leaking to users as generic errors (issue #416).
 */

// TransactionResultCode values from stellar-base (TransactionResultCode enum).
const TRANSACTION_RESULT_CODES = [
  'txFEE_BUMP_INNER_SUCCESS',
  'txSUCCESS',
  'txFAILED',
  'txTOO_EARLY',
  'txTOO_LATE',
  'txMISSING_OPERATION',
  'txBAD_SEQ',
  'txBAD_AUTH',
  'txINSUFFICIENT_BALANCE',
  'txNO_ACCOUNT',
  'txINSUFFICIENT_FEE',
  'txBAD_AUTH_EXTRA',
  'txINTERNAL_ERROR',
  'txNOT_SUPPORTED',
  'txFEE_BUMP_INNER_FAILED',
  'txBAD_SPONSORSHIP',
  'txBAD_MIN_SEQ_AGE_OR_GAP',
  'txMALFORMED',
  'txSOROBAN_INVALID',
];

// OperationResultCode values from stellar-base (OperationResultCode enum).
const OPERATION_RESULT_CODES = [
  'opINNER',
  'opBAD_AUTH',
  'opNO_ACCOUNT',
  'opNOT_SUPPORTED',
  'opTOO_MANY_SUBENTRIES',
  'opEXCEEDED_WORK_LIMIT',
  'opTOO_MANY_TRUSTLINES',
];

// Soroban transaction result codes from stellar-base (TransactionResultCode).
const SOROBAN_RESULT_CODES = [
  'txSUCCESS',
  'txFAILED',
  'txSOROBAN_INVALID',
  'txBAD_SEQ',
  'txBAD_AUTH',
  'txINSUFFICIENT_BALANCE',
  'txNO_ACCOUNT',
  'txINSUFFICIENT_FEE',
  'txINTERNAL_ERROR',
  'txNOT_SUPPORTED',
  'txMALFORMED',
];

describe('stellarErrors mapping coverage', () => {
  it.each(TRANSACTION_RESULT_CODES)(
    'maps transaction result code %s to a specific error',
    (code) => {
      const mapped = mapStellarError(code);
      expect(mapped).toBeDefined();
      expect(mapped.code).not.toBe('UNKNOWN_ERROR');
      expect(mapped.message).toBeTruthy();
    },
  );

  it.each(OPERATION_RESULT_CODES)(
    'maps operation result code %s to a specific error',
    (code) => {
      const mapped = mapStellarError(code);
      expect(mapped).toBeDefined();
      expect(mapped.code).not.toBe('UNKNOWN_ERROR');
      expect(mapped.message).toBeTruthy();
    },
  );
});

describe('sorobanErrors mapping coverage', () => {
  it.each(SOROBAN_RESULT_CODES)(
    'maps soroban result code %s to a specific error',
    (code) => {
      const mapped = mapSorobanError(code);
      expect(mapped).toBeDefined();
      expect(mapped.code).not.toBe('UNKNOWN_ERROR');
      expect(mapped.message).toBeTruthy();
    },
  );
});
