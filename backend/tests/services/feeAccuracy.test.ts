import { xdr } from "@stellar/stellar-sdk";
import { extractActualResourceFee } from "../../src/services/soroban";
import {
  checkFeeAccuracyDrift,
  recordFeeEstimate,
  recommendedMargin,
  resetFeeAccuracy,
  summarizeFeeAccuracy,
} from "../../src/services/feeAccuracy";
import { metrics, resetMetrics } from "../../src/services/metrics";

describe("feeAccuracy registry (#287)", () => {
  beforeEach(() => {
    resetFeeAccuracy();
    resetMetrics();
  });

  it("classifies samples into under/ok/over bands", () => {
    recordFeeEstimate({ hash: "a", kind: "soroban", estimatedFee: "100", actualFee: "105" });
    recordFeeEstimate({ hash: "b", kind: "soroban", estimatedFee: "100", actualFee: "50" });
    recordFeeEstimate({ hash: "c", kind: "classic", estimatedFee: "100", actualFee: "200" });
    expect(summarizeFeeAccuracy().bands).toEqual({ ok: 1, over: 1, under: 1 });
    expect(summarizeFeeAccuracy("soroban").count).toBe(2);
  });

  it("skips zero or non-numeric estimates", () => {
    expect(recordFeeEstimate({ hash: "a", kind: "soroban", estimatedFee: "0", actualFee: "5" })).toBeNull();
    expect(recordFeeEstimate({ hash: "b", kind: "soroban", estimatedFee: "x", actualFee: "5" })).toBeNull();
    expect(summarizeFeeAccuracy().count).toBe(0);
  });

  it("raises the margin when under-estimating and clamps it", () => {
    recordFeeEstimate({ hash: "a", kind: "soroban", estimatedFee: "100", actualFee: "300" });
    expect(recommendedMargin(1.2)).toBeCloseTo(1.32);
    expect(recommendedMargin(1.95)).toBe(2);
  });

  describe("metrics integration", () => {
    it("increments the ratio histogram on each accepted sample", () => {
      recordFeeEstimate({ hash: "a", kind: "soroban", estimatedFee: "100", actualFee: "105" });
      expect(metrics.feeAccuracyRatio.count({ kind: "soroban" })).toBe(1);
    });

    it("increments the band counter with the correct kind and band labels", () => {
      // ratio = 2.0 → under (actual > estimate beyond tolerance)
      recordFeeEstimate({ hash: "a", kind: "classic", estimatedFee: "100", actualFee: "200" });
      expect(metrics.feeAccuracySamples.get({ kind: "classic", band: "under" })).toBe(1);

      // ratio = 0.5 → over (actual < estimate beyond tolerance)
      recordFeeEstimate({ hash: "b", kind: "classic", estimatedFee: "100", actualFee: "50" });
      expect(metrics.feeAccuracySamples.get({ kind: "classic", band: "over" })).toBe(1);

      // ratio ≈ 1.0 → ok
      recordFeeEstimate({ hash: "c", kind: "classic", estimatedFee: "100", actualFee: "105" });
      expect(metrics.feeAccuracySamples.get({ kind: "classic", band: "ok" })).toBe(1);
    });

    it("does not update metrics for rejected samples (zero/non-numeric estimate)", () => {
      recordFeeEstimate({ hash: "a", kind: "soroban", estimatedFee: "0", actualFee: "5" });
      recordFeeEstimate({ hash: "b", kind: "soroban", estimatedFee: "x", actualFee: "5" });
      expect(metrics.feeAccuracyRatio.count({ kind: "soroban" })).toBe(0);
      expect(metrics.feeAccuracySamples.get({ kind: "soroban", band: "under" })).toBe(0);
    });
  });

  describe("checkFeeAccuracyDrift", () => {
    it("returns false when there are fewer than minSamples samples", () => {
      // Record 9 under-estimate samples — below default minSamples of 10
      for (let i = 0; i < 9; i++) {
        recordFeeEstimate({ hash: `h${i}`, kind: "soroban", estimatedFee: "100", actualFee: "200" });
      }
      expect(checkFeeAccuracyDrift("soroban")).toBe(false);
      expect(metrics.feeDriftAlerts.get({ kind: "soroban" })).toBe(0);
    });

    it("returns false when the under-estimate rate is within TARGET_UNDER_RATE", () => {
      // All ok, no under-estimates
      for (let i = 0; i < 10; i++) {
        recordFeeEstimate({ hash: `h${i}`, kind: "classic", estimatedFee: "100", actualFee: "105" });
      }
      expect(checkFeeAccuracyDrift("classic")).toBe(false);
      expect(metrics.feeDriftAlerts.get({ kind: "classic" })).toBe(0);
    });

    it("returns true and fires a drift alert when under-estimate rate exceeds TARGET_UNDER_RATE", () => {
      // All 10 samples are under-estimates (100 % > 5 % threshold)
      for (let i = 0; i < 10; i++) {
        recordFeeEstimate({ hash: `h${i}`, kind: "soroban", estimatedFee: "100", actualFee: "200" });
      }
      expect(checkFeeAccuracyDrift("soroban")).toBe(true);
      expect(metrics.feeDriftAlerts.get({ kind: "soroban" })).toBe(1);
    });

    it("fires one alert per call when drift persists", () => {
      for (let i = 0; i < 10; i++) {
        recordFeeEstimate({ hash: `h${i}`, kind: "soroban", estimatedFee: "100", actualFee: "200" });
      }
      checkFeeAccuracyDrift("soroban");
      checkFeeAccuracyDrift("soroban");
      expect(metrics.feeDriftAlerts.get({ kind: "soroban" })).toBe(2);
    });

    it("uses 'all' as the kind label when no kind is specified", () => {
      for (let i = 0; i < 10; i++) {
        recordFeeEstimate({ hash: `h${i}`, kind: "classic", estimatedFee: "100", actualFee: "200" });
      }
      checkFeeAccuracyDrift();
      expect(metrics.feeDriftAlerts.get({ kind: "all" })).toBe(1);
    });
  });
});

describe("extractActualResourceFee", () => {
  it("returns null when there is no meta", () => {
    expect(extractActualResourceFee(undefined)).toBeNull();
  });

  it("sums refundable and non-refundable resource fees from V4 meta", () => {
    const ext = {
      type: "v1",
      v1: { totalNonRefundableResourceFeeCharged: 1200n, totalRefundableResourceFeeCharged: 34n },
    };
    const meta = { type: "v4", v4: { sorobanMeta: { ext } } } as unknown as xdr.TransactionMeta;
    expect(extractActualResourceFee(meta)).toBe("1234");
  });

  it("returns null when the meta has no fee extension", () => {
    const meta = {
      type: "v3",
      v3: { sorobanMeta: { ext: { type: "v0" } } },
    } as unknown as xdr.TransactionMeta;
    expect(extractActualResourceFee(meta)).toBeNull();
  });
});
