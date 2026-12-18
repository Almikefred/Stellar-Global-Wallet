/**
 * Fee-sponsorship service (#195).
 *
 * New users can't transact without XLM for fees. This service lets a funded
 * sponsor account pay fees on behalf of users by wrapping their signed
 * transactions in a CAP-15 fee-bump envelope.
 *
 * Policy engine:
 *   - Each account has a per-day budget (stroops). Budget is reset every
 *     calendar day (UTC). The global default is FEE_SPONSOR_DAILY_STROOPS.
 *   - Operations that exceed the per-account budget are rejected; the user
 *     must fund their own account.
 *   - A global daily cap (FEE_SPONSOR_GLOBAL_DAILY_STROOPS) limits the total
 *     stroops the sponsor account pays across ALL users each UTC day. An ops
 *     alert fires when consumption crosses FEE_SPONSOR_ALERT_THRESHOLD (default
 *     80%). Once the cap is reached every sponsorship request is blocked until
 *     the next UTC day.
 *   - Accounts that make more than FEE_SPONSOR_ABUSE_MAX_REQUESTS sponsored
 *     requests within FEE_SPONSOR_ABUSE_WINDOW_MS are flagged as abusive and
 *     blocked for the rest of that window; an ops alert is emitted once per
 *     block event.
 *   - Only accounts whose balance is below FEE_SPONSOR_MIN_XLM_BALANCE are
 *     eligible for sponsorship. Once a user has enough XLM they pay for
 *     themselves.
 *   - The number of operations in the inner transaction is bounded by
 *     MAX_OPS_PER_TX to prevent abuse.
 *
 * See docs/design/fee-sponsorship-budget.md for the full design note.
 */

import * as StellarSdk from "@stellar/stellar-sdk";
import { pool } from "../db";
import { config } from "../config";
import { AccountMismatchError, AppError } from "../errors/appError";
import { baseAccountId } from "./transactionEnvelope";
import { createOpsAlertSink, OpsAlertSink } from "./opsAlerts";
import { metrics } from "./metrics";

// ---------------------------------------------------------------------------
// Policy constants (overridable via env — config.ts validates them).
// ---------------------------------------------------------------------------

/** Default per-account daily fee budget expressed in stroops (1 XLM = 10^7 stroops). */
const DEFAULT_DAILY_BUDGET_STROOPS = 100_000; // 0.01 XLM

/** An account with at least this many XLM is considered self-sufficient. */
const MIN_XLM_BALANCE_ELIGIBLE = 1.0; // XLM

/** Inner transactions with more operations than this are not sponsored. */
const MAX_OPS_PER_TX = 10;

// ---------------------------------------------------------------------------
// DB bootstrap
// ---------------------------------------------------------------------------

export async function ensureFeeSponsorshipTable(db: typeof pool): Promise<void> {
  await db.query(`
    CREATE TABLE IF NOT EXISTS fee_sponsorship_budgets (
      account VARCHAR(56) PRIMARY KEY,
      used_stroops BIGINT NOT NULL DEFAULT 0,
      window_date DATE NOT NULL DEFAULT CURRENT_DATE,
      -- Optional per-account override; NULL means use the global default.
      daily_budget_stroops BIGINT
    )
  `);
  await db.query(`
    CREATE TABLE IF NOT EXISTS fee_sponsorship_global (
      id INT PRIMARY KEY DEFAULT 1,
      -- Enforces a single-row table.
      CHECK (id = 1),
      used_stroops BIGINT NOT NULL DEFAULT 0,
      window_date DATE NOT NULL DEFAULT CURRENT_DATE,
      -- Tracks whether the 80% alert has fired for the current window.
      alert_fired BOOLEAN NOT NULL DEFAULT FALSE
    )
  `);
  await db.query(`
    CREATE TABLE IF NOT EXISTS fee_sponsorship_abuse (
      account VARCHAR(56) NOT NULL,
      requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await db.query(`
    CREATE INDEX IF NOT EXISTS fee_sponsorship_abuse_account_time
      ON fee_sponsorship_abuse (account, requested_at)
  `);
}

// ---------------------------------------------------------------------------
// Global daily budget helpers
// ---------------------------------------------------------------------------

interface GlobalBudgetRow {
  used_stroops: string;
  window_date: string;
  alert_fired: boolean;
}

/**
 * Returns the current global daily usage row, resetting it if the calendar
 * day has rolled over. The row is upserted so the table self-initialises on
 * first call without requiring a migration step beyond ensureFeeSponsorshipTable.
 */
async function getGlobalBudget(db: typeof pool): Promise<GlobalBudgetRow> {
  const { rows } = await db.query<GlobalBudgetRow>(
    `INSERT INTO fee_sponsorship_global (id, used_stroops, window_date, alert_fired)
     VALUES (1, 0, CURRENT_DATE, FALSE)
     ON CONFLICT (id) DO UPDATE
       SET used_stroops = CASE
             WHEN fee_sponsorship_global.window_date < CURRENT_DATE THEN 0
             ELSE fee_sponsorship_global.used_stroops
           END,
           window_date  = CURRENT_DATE,
           alert_fired  = CASE
             WHEN fee_sponsorship_global.window_date < CURRENT_DATE THEN FALSE
             ELSE fee_sponsorship_global.alert_fired
           END
     RETURNING used_stroops, window_date, alert_fired`
  );
  return rows[0];
}

/**
 * Atomically adds `feeStroops` to the global daily usage counter and
 * returns the updated total. Resets the counter when the UTC day has rolled
 * over (defensive double-reset: getGlobalBudget resets on read, this resets
 * on write in case both happen in the same request path).
 */
async function chargeGlobalBudget(
  db: typeof pool,
  feeStroops: number
): Promise<{ newTotal: number; alertFired: boolean }> {
  const { rows } = await db.query<{ used_stroops: string; alert_fired: boolean }>(
    `UPDATE fee_sponsorship_global
     SET used_stroops = CASE
           WHEN window_date < CURRENT_DATE THEN $1
           ELSE used_stroops + $1
         END,
         window_date  = CURRENT_DATE,
         alert_fired  = CASE
           WHEN window_date < CURRENT_DATE THEN FALSE
           ELSE alert_fired
         END
     WHERE id = 1
     RETURNING used_stroops, alert_fired`,
    [feeStroops]
  );
  const row = rows[0];
  return { newTotal: Number(row.used_stroops), alertFired: row.alert_fired };
}

/**
 * Marks the alert as having fired for the current window so it is only
 * emitted once per UTC day regardless of how many requests cross the threshold.
 */
async function markAlertFired(db: typeof pool): Promise<void> {
  await db.query(
    `UPDATE fee_sponsorship_global SET alert_fired = TRUE WHERE id = 1`
  );
}

// ---------------------------------------------------------------------------
// Abuse detection helpers
// ---------------------------------------------------------------------------

/**
 * Records one sponsorship request attempt for the account and returns the
 * count of attempts within the abuse window. The check intentionally runs
 * before the budget check so a blocked account never consumes global budget.
 */
async function recordAndCountAbuseWindow(
  account: string,
  windowMs: number,
  db: typeof pool
): Promise<number> {
  await db.query(
    `INSERT INTO fee_sponsorship_abuse (account, requested_at) VALUES ($1, NOW())`,
    [account]
  );
  const { rows } = await db.query<{ cnt: string }>(
    `SELECT COUNT(*) AS cnt
     FROM fee_sponsorship_abuse
     WHERE account = $1
       AND requested_at > NOW() - ($2 || ' milliseconds')::INTERVAL`,
    [account, windowMs]
  );
  return Number(rows[0].cnt);
}

/** Prunes old abuse rows to keep the table bounded (called opportunistically). */
async function pruneAbuseRows(windowMs: number, db: typeof pool): Promise<void> {
  await db.query(
    `DELETE FROM fee_sponsorship_abuse
     WHERE requested_at < NOW() - ($1 || ' milliseconds')::INTERVAL`,
    [windowMs * 10] // retain 10 windows for diagnostics
  );
}

// ---------------------------------------------------------------------------
// Policy engine
// ---------------------------------------------------------------------------

interface PolicyDecision {
  eligible: boolean;
  reason?: string;
  /** Effective budget for the account (stroops). */
  dailyBudget: number;
  /** Stroops already consumed today. */
  usedToday: number;
}

/**
 * Evaluate whether `account` is eligible for fee sponsorship.
 * This does NOT modify the per-account budget; call `chargeBudget` after the
 * fee-bump transaction succeeds.
 *
 * The abuse window and global-cap checks happen here so an abusive or over-
 * cap account never reaches the Horizon submission path.
 */
export async function evaluatePolicy(
  account: string,
  feeStroops: number,
  innerTx: StellarSdk.Transaction,
  opts: {
    db?: typeof pool;
    alert?: OpsAlertSink;
    globalDailyCap?: number;
    alertThreshold?: number;
    abuseWindowMs?: number;
    abuseMaxRequests?: number;
  } = {}
): Promise<PolicyDecision> {
  const db = opts.db ?? pool;
  const alert = opts.alert ?? createOpsAlertSink();
  const globalDailyCap =
    opts.globalDailyCap ?? config.FEE_SPONSOR_GLOBAL_DAILY_STROOPS;
  const alertThreshold =
    opts.alertThreshold ?? config.FEE_SPONSOR_ALERT_THRESHOLD;
  const abuseWindowMs =
    opts.abuseWindowMs ?? config.FEE_SPONSOR_ABUSE_WINDOW_MS;
  const abuseMaxRequests =
    opts.abuseMaxRequests ?? config.FEE_SPONSOR_ABUSE_MAX_REQUESTS;

  if (innerTx.operations.length > MAX_OPS_PER_TX) {
    return {
      eligible: false,
      reason: `Too many operations (${innerTx.operations.length} > ${MAX_OPS_PER_TX})`,
      dailyBudget: 0,
      usedToday: 0,
    };
  }

  // --- Abuse check ---------------------------------------------------------
  const requestCount = await recordAndCountAbuseWindow(account, abuseWindowMs, db);
  // Fire prune opportunistically; never block on its result.
  pruneAbuseRows(abuseWindowMs, db).catch(() => undefined);

  if (requestCount > abuseMaxRequests) {
    metrics.feeSponsorBlocked.inc({ reason: "abuse" });
    await alert({
      kind: "fee_sponsor_abuse_blocked",
      message: `Account ${account} exceeded the sponsorship rate limit (${requestCount} requests in ${abuseWindowMs} ms)`,
      details: { account, requestCount, abuseWindowMs, abuseMaxRequests },
    });
    return {
      eligible: false,
      reason: `Too many sponsorship requests (${requestCount} in ${abuseWindowMs} ms window)`,
      dailyBudget: 0,
      usedToday: 0,
    };
  }

  // --- Global daily cap check ----------------------------------------------
  if (globalDailyCap > 0) {
    const globalRow = await getGlobalBudget(db);
    const globalUsed = Number(globalRow.used_stroops);

    if (globalUsed + feeStroops > globalDailyCap) {
      metrics.feeSponsorBlocked.inc({ reason: "budget_cap" });
      return {
        eligible: false,
        reason: `Global daily fee-sponsorship budget exhausted (used ${globalUsed} + ${feeStroops} > ${globalDailyCap} stroops)`,
        dailyBudget: 0,
        usedToday: globalUsed,
      };
    }
  }

  // --- Per-account daily budget check ---------------------------------------
  const { rows } = await db.query<{
    used_stroops: string;
    window_date: string;
    daily_budget_stroops: string | null;
  }>(
    `INSERT INTO fee_sponsorship_budgets (account)
     VALUES ($1)
     ON CONFLICT (account) DO UPDATE
       -- Reset the counter when the calendar day rolls over.
       SET used_stroops = CASE
             WHEN fee_sponsorship_budgets.window_date < CURRENT_DATE THEN 0
             ELSE fee_sponsorship_budgets.used_stroops
           END,
           window_date = CURRENT_DATE
     RETURNING used_stroops, window_date, daily_budget_stroops`,
    [account]
  );

  const row = rows[0];
  const dailyBudget =
    row.daily_budget_stroops !== null
      ? Number(row.daily_budget_stroops)
      : DEFAULT_DAILY_BUDGET_STROOPS;
  const usedToday = Number(row.used_stroops);

  if (usedToday + feeStroops > dailyBudget) {
    return {
      eligible: false,
      reason: `Daily fee budget exhausted (used ${usedToday} + ${feeStroops} > ${dailyBudget} stroops)`,
      dailyBudget,
      usedToday,
    };
  }

  return { eligible: true, dailyBudget, usedToday };
}

/**
 * Atomically debit `feeStroops` from the account's per-account daily budget
 * AND the global daily counter.
 *
 * Fires an ops alert when the global daily usage crosses the configured
 * alert threshold (default 80 %) for the first time in the current UTC day.
 * The alert fires at most once per day — the `alert_fired` flag is set
 * atomically in the same DB row to prevent duplicate pages under concurrent
 * requests.
 *
 * Call only after the sponsored fee-bump has been successfully submitted.
 */
export async function chargeBudget(
  account: string,
  feeStroops: number,
  opts: {
    db?: typeof pool;
    alert?: OpsAlertSink;
    globalDailyCap?: number;
    alertThreshold?: number;
  } = {}
): Promise<void> {
  const db = opts.db ?? pool;
  const alert = opts.alert ?? createOpsAlertSink();
  const globalDailyCap =
    opts.globalDailyCap ?? config.FEE_SPONSOR_GLOBAL_DAILY_STROOPS;
  const alertThreshold =
    opts.alertThreshold ?? config.FEE_SPONSOR_ALERT_THRESHOLD;

  // Per-account debit.
  await db.query(
    `UPDATE fee_sponsorship_budgets
     SET used_stroops = used_stroops + $2
     WHERE account = $1`,
    [account, feeStroops]
  );

  // Global debit + metric.
  if (globalDailyCap > 0) {
    const { newTotal, alertFired } = await chargeGlobalBudget(db, feeStroops);
    const fraction = newTotal / globalDailyCap;
    metrics.feeSponsorDailyUsageFraction.set(fraction);

    // Fire the threshold alert at most once per UTC day.
    if (!alertFired && fraction >= alertThreshold) {
      await markAlertFired(db);
      await alert({
        kind: "fee_sponsor_budget_alert",
        message: `Global fee-sponsorship budget is ${Math.round(fraction * 100)}% consumed (${newTotal} / ${globalDailyCap} stroops)`,
        details: { usedStroops: newTotal, capStroops: globalDailyCap, fraction, alertThreshold },
      });
    }
  }

  metrics.feeSponsorSpendTotal.inc({ outcome: "success" }, feeStroops);
}

// ---------------------------------------------------------------------------
// Public sponsorship entry-point
// ---------------------------------------------------------------------------

export interface SponsorResult {
  hash: string;
  successful: boolean;
}

/**
 * Wrap `transactionXdr` (a fully-signed inner transaction) in a fee-bump
 * envelope signed with the sponsor keypair, then submit it to Horizon.
 *
 * The sponsoring keypair is sourced from `FEE_SPONSOR_SECRET_KEY`. If the
 * env var is not set the endpoint returns 503 (sponsorship not configured).
 *
 * @param innerAccount  - Stellar G-address of the inner transaction's source.
 * @param transactionXdr - Base64 XDR of the signed inner transaction.
 * @param horizonUrl    - Horizon endpoint to submit to.
 * @param networkPassphrase
 * @param opts          - Optional overrides for deps (used in tests).
 */
export async function sponsorFeeBump(
  innerAccount: string,
  transactionXdr: string,
  horizonUrl: string,
  networkPassphrase: string,
  opts: {
    db?: typeof pool;
    alert?: OpsAlertSink;
    globalDailyCap?: number;
    alertThreshold?: number;
    abuseWindowMs?: number;
    abuseMaxRequests?: number;
  } = {}
): Promise<SponsorResult> {
  const sponsorSecret = (config as unknown as Record<string, string>)["FEE_SPONSOR_SECRET_KEY"];
  if (!sponsorSecret) {
    throw new AppError("Fee sponsorship is not configured on this server", {
      code: "FEE_SPONSOR_NOT_CONFIGURED",
      status: 503,
    });
  }

  const sponsorKeypair = StellarSdk.Keypair.fromSecret(sponsorSecret);

  const innerTx = new StellarSdk.Transaction(transactionXdr, networkPassphrase);

  // #233 — Ensure the signed inner transaction actually belongs to `innerAccount`,
  // preventing an authenticated caller from passing their own `innerAccount` to
  // sponsor a transaction for a different account.
  const actualInnerSource = baseAccountId(innerTx.source);
  if (actualInnerSource !== innerAccount) {
    throw new AccountMismatchError(
      "Inner transaction source account does not match innerAccount",
      { requested: actualInnerSource, authenticated: innerAccount }
    );
  }

  // Check eligibility BEFORE submitting (includes abuse and global-cap checks).
  const feeStroops = Number(StellarSdk.BASE_FEE) * Math.max(innerTx.operations.length, 1);
  const policy = await evaluatePolicy(innerAccount, feeStroops, innerTx, opts);
  if (!policy.eligible) {
    throw new AppError(policy.reason ?? "Fee sponsorship denied by policy", {
      code: "FEE_SPONSOR_BUDGET_EXCEEDED",
      status: 402,
    });
  }

  // Check if the inner account is self-sufficient (has enough XLM).
  const server = new StellarSdk.Horizon.Server(horizonUrl, {
    allowHttp: horizonUrl.startsWith("http://"),
  });
  try {
    const account = await server.loadAccount(innerAccount);
    const native = account.balances.find((b) => b.asset_type === "native");
    const xlmBalance = parseFloat((native as { balance?: string })?.balance ?? "0");
    if (xlmBalance >= MIN_XLM_BALANCE_ELIGIBLE) {
      throw new AppError(
        `Account ${innerAccount} has ${xlmBalance} XLM and does not qualify for fee sponsorship`,
        { code: "FEE_SPONSOR_INELIGIBLE", status: 400 }
      );
    }
  } catch (err) {
    // 404 — account not yet funded; allow sponsorship so the first tx can land.
    if (!(err instanceof AppError) && (err as { response?: { status?: number } }).response?.status !== 404) {
      throw err;
    }
    if (err instanceof AppError) throw err;
  }

  // Build and sign the fee-bump envelope.
  const feeBumpTx = StellarSdk.TransactionBuilder.buildFeeBumpTransaction(
    sponsorKeypair.publicKey(),
    String(feeStroops),
    innerTx,
    networkPassphrase
  );
  feeBumpTx.sign(sponsorKeypair);

  const response = await server.submitTransaction(feeBumpTx);

  // Debit the per-account and global budgets only after confirmed submission.
  await chargeBudget(innerAccount, feeStroops, opts);

  return {
    hash: response.hash,
    successful: response.successful,
  };
}
