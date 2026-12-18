/**
 * Tests for feeSponsorship.ts — global daily cap, 80 % alert, abuse block.
 *
 * The DB pool and OpsAlertSink are injected so every test is fully in-memory
 * with no Postgres dependency.
 */

// Mock the DB pool before any import that transitively touches it.
const query = jest.fn();
jest.mock("../../src/db", () => ({ pool: { query: (...args: unknown[]) => query(...args) } }));

// Mock config to supply stable defaults for all policy knobs.
jest.mock("../../src/config", () => ({
  config: {
    FEE_SPONSOR_GLOBAL_DAILY_STROOPS: 1_000_000,
    FEE_SPONSOR_ALERT_THRESHOLD: 0.8,
    FEE_SPONSOR_ABUSE_WINDOW_MS: 60_000,
    FEE_SPONSOR_ABUSE_MAX_REQUESTS: 3,
    OPS_ALERT_WEBHOOK_URL: undefined,
  },
}));

import * as StellarSdk from "@stellar/stellar-sdk";
import { evaluatePolicy, chargeBudget } from "../../src/services/feeSponsorship";
import { metrics, resetMetrics } from "../../src/services/metrics";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const ACCOUNT = StellarSdk.Keypair.random().publicKey();

/** Minimal fake Transaction with n operations. */
function fakeTx(ops = 1): StellarSdk.Transaction {
  return { operations: Array(ops).fill({}) } as unknown as StellarSdk.Transaction;
}

/** Pool double that replays a fixed sequence of query responses. */
function makeDb(...responses: Array<{ rows: unknown[] }>): typeof import("../../src/db").pool {
  let idx = 0;
  return {
    query: jest.fn().mockImplementation(() => {
      const r = responses[idx] ?? { rows: [] };
      idx++;
      return Promise.resolve(r);
    }),
  } as unknown as typeof import("../../src/db").pool;
}

/** Row shapes returned by the DB queries inside evaluatePolicy. */

// Abuse query: INSERT + SELECT count rows
function abuseRows(count: number) {
  return [
    { rows: [] },                          // INSERT into fee_sponsorship_abuse
    { rows: [{ cnt: String(count) }] },    // SELECT COUNT(*)
  ];
}

// Global budget row (not exhausted)
function globalBudgetRow(usedStroops: number, alertFired = false) {
  return {
    rows: [{ used_stroops: String(usedStroops), window_date: "2099-01-01", alert_fired: alertFired }],
  };
}

// Per-account budget row
function perAccountRow(usedStroops: number, dailyBudget: number | null = null) {
  return {
    rows: [
      {
        used_stroops: String(usedStroops),
        window_date: "2099-01-01",
        daily_budget_stroops: dailyBudget !== null ? String(dailyBudget) : null,
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// evaluatePolicy — abuse block
// ---------------------------------------------------------------------------

describe("evaluatePolicy — abuse block (#195)", () => {
  beforeEach(() => resetMetrics());

  it("allows the first request within the window (count <= max)", async () => {
    // count = 1, max = 3 (from mocked config)
    const db = makeDb(...abuseRows(1), globalBudgetRow(0), perAccountRow(0));
    const result = await evaluatePolicy(ACCOUNT, 100, fakeTx(), {
      db,
      alert: jest.fn(),
      globalDailyCap: 1_000_000,
      alertThreshold: 0.8,
      abuseWindowMs: 60_000,
      abuseMaxRequests: 3,
    });
    expect(result.eligible).toBe(true);
  });

  it("blocks when request count exceeds the abuse limit", async () => {
    const alert = jest.fn().mockResolvedValue(undefined);
    // count = 4 > max 3
    const db = makeDb(...abuseRows(4));
    const result = await evaluatePolicy(ACCOUNT, 100, fakeTx(), {
      db,
      alert,
      globalDailyCap: 1_000_000,
      alertThreshold: 0.8,
      abuseWindowMs: 60_000,
      abuseMaxRequests: 3,
    });
    expect(result.eligible).toBe(false);
    expect(result.reason).toMatch(/Too many sponsorship requests/);
    expect(alert).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "fee_sponsor_abuse_blocked" })
    );
  });

  it("increments the feeSponsorBlocked metric with reason=abuse", async () => {
    const db = makeDb(...abuseRows(10));
    await evaluatePolicy(ACCOUNT, 100, fakeTx(), {
      db,
      alert: jest.fn(),
      globalDailyCap: 1_000_000,
      abuseMaxRequests: 3,
    });
    expect(metrics.feeSponsorBlocked.get({ reason: "abuse" })).toBe(1);
  });

  it("includes a negative test: abuse alert is NOT fired when count equals max", async () => {
    const alert = jest.fn().mockResolvedValue(undefined);
    // count = 3, max = 3: at the limit, not over
    const db = makeDb(...abuseRows(3), globalBudgetRow(0), perAccountRow(0));
    const result = await evaluatePolicy(ACCOUNT, 100, fakeTx(), {
      db,
      alert,
      globalDailyCap: 1_000_000,
      abuseMaxRequests: 3,
    });
    expect(result.eligible).toBe(true);
    expect(alert).not.toHaveBeenCalledWith(
      expect.objectContaining({ kind: "fee_sponsor_abuse_blocked" })
    );
  });
});

// ---------------------------------------------------------------------------
// evaluatePolicy — global daily cap
// ---------------------------------------------------------------------------

describe("evaluatePolicy — global daily cap (#195)", () => {
  beforeEach(() => resetMetrics());

  it("allows a request when global usage is below the cap", async () => {
    // used = 500 000, fee = 100, cap = 1 000 000 → OK
    const db = makeDb(...abuseRows(1), globalBudgetRow(500_000), perAccountRow(0));
    const result = await evaluatePolicy(ACCOUNT, 100, fakeTx(), {
      db,
      alert: jest.fn(),
      globalDailyCap: 1_000_000,
      abuseMaxRequests: 3,
    });
    expect(result.eligible).toBe(true);
  });

  it("blocks when global usage + fee would exceed the cap", async () => {
    // used = 999 950, fee = 100, cap = 1 000 000 → exceeds
    const db = makeDb(...abuseRows(1), globalBudgetRow(999_950));
    const result = await evaluatePolicy(ACCOUNT, 100, fakeTx(), {
      db,
      alert: jest.fn(),
      globalDailyCap: 1_000_000,
      abuseMaxRequests: 3,
    });
    expect(result.eligible).toBe(false);
    expect(result.reason).toMatch(/Global daily fee-sponsorship budget exhausted/);
  });

  it("increments feeSponsorBlocked with reason=budget_cap", async () => {
    const db = makeDb(...abuseRows(1), globalBudgetRow(1_000_000));
    await evaluatePolicy(ACCOUNT, 100, fakeTx(), {
      db,
      alert: jest.fn(),
      globalDailyCap: 1_000_000,
      abuseMaxRequests: 3,
    });
    expect(metrics.feeSponsorBlocked.get({ reason: "budget_cap" })).toBe(1);
  });

  it("skips the global cap check when globalDailyCap is 0", async () => {
    // With cap=0 the global block should be skipped entirely; only per-account matters.
    const db = makeDb(...abuseRows(1), perAccountRow(0));
    const result = await evaluatePolicy(ACCOUNT, 100, fakeTx(), {
      db,
      alert: jest.fn(),
      globalDailyCap: 0,
      abuseMaxRequests: 3,
    });
    expect(result.eligible).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// evaluatePolicy — per-account budget
// ---------------------------------------------------------------------------

describe("evaluatePolicy — per-account budget (#195)", () => {
  beforeEach(() => resetMetrics());

  it("blocks when per-account budget is exhausted", async () => {
    // account budget = 100, used = 90, fee = 20 → exceeds
    const db = makeDb(...abuseRows(1), globalBudgetRow(0), perAccountRow(90, 100));
    const result = await evaluatePolicy(ACCOUNT, 20, fakeTx(), {
      db,
      alert: jest.fn(),
      globalDailyCap: 1_000_000,
      abuseMaxRequests: 3,
    });
    expect(result.eligible).toBe(false);
    expect(result.reason).toMatch(/Daily fee budget exhausted/);
  });

  it("blocks transactions with too many operations", async () => {
    const db = makeDb(); // no DB calls expected before the ops check
    const result = await evaluatePolicy(ACCOUNT, 100, fakeTx(11), {
      db,
      alert: jest.fn(),
    });
    expect(result.eligible).toBe(false);
    expect(result.reason).toMatch(/Too many operations/);
  });
});

// ---------------------------------------------------------------------------
// chargeBudget — 80 % alert
// ---------------------------------------------------------------------------

describe("chargeBudget — 80 % threshold alert (#195)", () => {
  beforeEach(() => resetMetrics());

  /**
   * chargeGlobalBudget UPDATE returns new total; markAlertFired UPDATE is a
   * fire-and-forget. Per-account UPDATE is first.
   */
  function chargeDbRows(newTotal: number, alertFired: boolean) {
    return makeDb(
      { rows: [] },                                                       // per-account UPDATE
      { rows: [{ used_stroops: String(newTotal), alert_fired: alertFired }] }, // global UPDATE
      { rows: [] }                                                        // markAlertFired UPDATE
    );
  }

  it("fires the ops alert when usage crosses 80 % for the first time", async () => {
    const alert = jest.fn().mockResolvedValue(undefined);
    // new total = 850 000, cap = 1 000 000 → 85 %; alertFired = false → fires
    const db = chargeDbRows(850_000, false);

    await chargeBudget(ACCOUNT, 50_000, {
      db,
      alert,
      globalDailyCap: 1_000_000,
      alertThreshold: 0.8,
    });

    expect(alert).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "fee_sponsor_budget_alert" })
    );
    expect(alert.mock.calls[0][0].details).toMatchObject({
      usedStroops: 850_000,
      capStroops: 1_000_000,
    });
  });

  it("does NOT fire the alert again when it has already fired this window", async () => {
    const alert = jest.fn().mockResolvedValue(undefined);
    // alertFired = true → skip
    const db = makeDb(
      { rows: [] },
      { rows: [{ used_stroops: "900000", alert_fired: true }] }
    );

    await chargeBudget(ACCOUNT, 50_000, {
      db,
      alert,
      globalDailyCap: 1_000_000,
      alertThreshold: 0.8,
    });

    expect(alert).not.toHaveBeenCalled();
  });

  it("does NOT fire the alert when below the threshold", async () => {
    const alert = jest.fn().mockResolvedValue(undefined);
    // new total = 500 000, 50 % < 80 %
    const db = makeDb(
      { rows: [] },
      { rows: [{ used_stroops: "500000", alert_fired: false }] }
    );

    await chargeBudget(ACCOUNT, 50_000, {
      db,
      alert,
      globalDailyCap: 1_000_000,
      alertThreshold: 0.8,
    });

    expect(alert).not.toHaveBeenCalled();
  });

  it("updates feeSponsorDailyUsageFraction gauge after each charge", async () => {
    const db = makeDb(
      { rows: [] },
      { rows: [{ used_stroops: "600000", alert_fired: false }] }
    );

    await chargeBudget(ACCOUNT, 100_000, {
      db,
      alert: jest.fn(),
      globalDailyCap: 1_000_000,
      alertThreshold: 0.8,
    });

    expect(metrics.feeSponsorDailyUsageFraction.get()).toBeCloseTo(0.6);
  });

  it("increments feeSponsorSpendTotal by the charged amount", async () => {
    const db = makeDb(
      { rows: [] },
      { rows: [{ used_stroops: "200000", alert_fired: false }] }
    );

    await chargeBudget(ACCOUNT, 200_000, {
      db,
      alert: jest.fn(),
      globalDailyCap: 1_000_000,
      alertThreshold: 0.8,
    });

    expect(metrics.feeSponsorSpendTotal.get({ outcome: "success" })).toBe(200_000);
  });
});
