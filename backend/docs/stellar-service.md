# StellarService module layout

`src/services/stellar.ts` used to be a single ~2,800-line file mixing DTO
types, pure helpers, Horizon reads, transaction building, and submission
logic. It is now a thin shell: the class owns the shared Horizon server,
network passphrase, account lock, built-transaction registry, and submission
tracker, and delegates every operation to a focused module. All module
functions take the `StellarService` instance as their first argument, so
the public API (and every route-facing signature) is unchanged.

| Module | Contents |
| --- | --- |
| `stellar.ts` | Class shell, constructor/wiring, delegates, re-exports |
| `stellarAccountReads.ts` | Account/balance lookups, transactions, path finding, shared loaders (`getAccount`, `loadAccountOrNull`, `currentBaseFee`, `loadSourceAccount`, `getAccountThresholds`) |
| `stellarActivityReads.ts` | Payments feed with heuristics, filtered history, paged CSV-export iterator |
| `stellarSendOps.ts` | `sendPayment`, `resolveSendOperation`, `buildPayment`, `buildPartialTransaction`, `precheckSend` |
| `stellarPathPayments.ts` | Strict-send/receive builds and signed variants, destination checks |
| `stellarSubmitOps.ts` | `tx_bad_seq` retry loop, signed-envelope relay + tracker, fee-bump, `submitCosigned` |
| `stellarAccountOps.ts` | Trustline build, close-account build/dry-run, claimable balances |
| `stellarAssets.ts` | Pure asset parsing/validation, SEP-29 memo checks, trustline lookup |
| `stellarBalances.ts` | Reserve/spendable math, `MIN_STARTING_BALANCE`, `BASE_RESERVE`, `MAX_FEE_BUMP_STROOPS_PER_OP` |
| `stellarErrorMapping.ts` | Horizon result-code and transport-error classification/translation |
| `claimPredicate.ts` | Claimable-balance predicate evaluation (pure) |
| `src/types/stellar.ts` | DTO types (`PaymentHistoryItem`, `CloseAccount*`, `ClaimableBalance*`, …) |

`stellar.ts` re-exports every moved type, constant, and helper, so existing
`from "./stellar"` imports keep working. New code should import from the
focused module directly.

Behaviour is unchanged: same Horizon calls, same errors, same metrics.
