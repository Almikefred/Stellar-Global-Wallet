# Design note: Fee-sponsorship global budget and abuse controls (#195)

## Goal

Prevent the sponsor account's XLM from being drained by many newly-created
accounts. Add a global daily cap that blocks all sponsorship once reached, alert
ops before the cap is hit, and block individual accounts that show abusive
request patterns.

## Threat model

- **Sybil drain**: an attacker creates many accounts and loops `/sponsor-fee`,
  consuming the sponsor's daily budget until the account is empty.
- **Individual hammering**: a single account sends requests at high frequency.
- **State duplication**: a concurrent second process (horizontal scaling) could
  double-count or miss the global total.

Mitigations:
- The global counter lives in Postgres under a single-row advisory lock
  (`WHERE id = 1`), so the increment is serialised and consistent across
  multiple API instances.
- The abuse window count also lives in Postgres, so it is shared across instances.
- Both checks run before the Horizon submission — a blocked account never
  consumes real XLM or network resources.
- The alert fires at most once per UTC day (the `alert_fired` flag is updated
  atomically in the same row); duplicate pages under concurrent requests are not
  possible.

## Data model

Three tables extend the existing `fee_sponsorship_budgets` table:

### `fee_sponsorship_global` (single-row)

| column         | type      | meaning                                                 |
| -------------- | --------- | ------------------------------------------------------- |
| `id`           | INT (= 1) | Single-row constraint                                   |
| `used_stroops` | BIGINT    | Total stroops charged to the sponsor today              |
| `window_date`  | DATE      | Current UTC day; counter resets when it advances        |
| `alert_fired`  | BOOLEAN   | Whether the threshold alert has already fired today     |

### `fee_sponsorship_abuse`

| column         | type        | meaning                                      |
| -------------- | ----------- | -------------------------------------------- |
| `account`      | VARCHAR(56) | Requesting account                           |
| `requested_at` | TIMESTAMPTZ | When the request arrived                     |

Rows older than ten times the abuse window are pruned opportunistically on
each request.

## Policy checks (in order)

1. **Op count** — inner transaction has at most `MAX_OPS_PER_TX` (10) operations.
2. **Abuse window** — record the request; count requests in the last
   `FEE_SPONSOR_ABUSE_WINDOW_MS`. Block if count exceeds
   `FEE_SPONSOR_ABUSE_MAX_REQUESTS`. Fires `fee_sponsor_abuse_blocked` alert
   once per block event.
3. **Global daily cap** — if `FEE_SPONSOR_GLOBAL_DAILY_STROOPS > 0`, block when
   `global_used + fee > cap`. Increments `fee_sponsor_blocked_total{reason="budget_cap"}`.
4. **Per-account daily budget** — existing check; block when
   `account_used + fee > per_account_budget`.

Checks 2–4 do not proceed once an earlier check fails.

## Ops alerts

| kind                          | trigger                                               |
| ----------------------------- | ----------------------------------------------------- |
| `fee_sponsor_budget_alert`    | Global usage crossed `FEE_SPONSOR_ALERT_THRESHOLD`    |
| `fee_sponsor_abuse_blocked`   | An account exceeded the per-window request rate       |

Both are logged as structured JSON and optionally POSTed to
`OPS_ALERT_WEBHOOK_URL`.

## Prometheus metrics

| metric                                 | type    | meaning                                        |
| -------------------------------------- | ------- | ---------------------------------------------- |
| `fee_sponsor_spend_stroops_total`      | counter | Total stroops charged, by outcome              |
| `fee_sponsor_blocked_total`            | counter | Blocked requests, by reason (budget_cap/abuse) |
| `fee_sponsor_daily_usage_fraction`     | gauge   | Current day's usage as a fraction of the cap   |

## Env vars

| var                              | default        | meaning                                    |
| -------------------------------- | -------------- | ------------------------------------------ |
| `FEE_SPONSOR_GLOBAL_DAILY_STROOPS` | `100000000`  | Global cap (stroops). 0 = unlimited.       |
| `FEE_SPONSOR_ALERT_THRESHOLD`    | `0.8`          | Fraction at which the budget alert fires.  |
| `FEE_SPONSOR_ABUSE_WINDOW_MS`    | `60000`        | Sliding window for the abuse rate check.   |
| `FEE_SPONSOR_ABUSE_MAX_REQUESTS` | `5`            | Max requests per window before blocking.   |

## Failure modes

- **Postgres unavailable**: `evaluatePolicy` throws before any Horizon call.
  The endpoint returns 500. No funds are spent.
- **Alert webhook unavailable**: `chargeBudget` logs and swallows the error
  (same pattern as `createOpsAlertSink`). The budget is still debited.
- **Race at exactly the cap**: two concurrent requests both pass the cap check
  and both get a fee-bump submitted. The global counter will end up slightly
  over the cap. The overrun is bounded by `MAX_OPS_PER_TX * BASE_FEE` (1000
  stroops = 0.0001 XLM) times the number of concurrent API instances. This
  is acceptable drift at the values in use.

## Out of scope

UI for per-account budget management and admin overrides (built separately).
