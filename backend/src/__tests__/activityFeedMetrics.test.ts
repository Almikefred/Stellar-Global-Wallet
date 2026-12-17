jest.mock("../db", () => ({ pool: { query: jest.fn() } }));

import { metrics, renderMetrics, resetMetrics } from "../services/metrics";
import {
  recordIndexerError,
  recordIndexerPoll,
  resetActivityFeedMetrics,
} from "../services/activityFeed";

describe("activity feed indexer metrics (#367)", () => {
  const contract = "CBGLPMNS";

  beforeEach(() => {
    resetMetrics();
    resetActivityFeedMetrics();
  });

  it("metrics change after a poll", () => {
    const snap = recordIndexerPoll(contract, {
      lastLedger: 1000,
      tipLedger: 1004,
      eventsProcessed: 50,
      durationMs: 500,
      now: new Date("2026-01-01T00:00:00Z"),
    });

    expect(snap.lastProcessedLedger).toBe(1000);
    expect(snap.lagLedgers).toBe(4);
    expect(snap.eventsPerSecond).toBe(100);
    expect(metrics.indexerLagLedgers.get({ contract })).toBe(4);
    expect(metrics.indexerCurrentLedger.get({ contract })).toBe(1000);
    expect(metrics.indexerEventsTotal.get({ contract })).toBe(50);
    expect(metrics.indexerEventsPerSecond.get({ contract })).toBe(100);
    expect(metrics.indexerPollDurationMs.count({ contract })).toBe(1);
    expect(metrics.indexerLastSuccessTimestamp.get({ contract })).toBe(1767225600);

    recordIndexerPoll(contract, { lastLedger: 1010, tipLedger: 1010, eventsProcessed: 10, durationMs: 1000 });
    expect(metrics.indexerEventsTotal.get({ contract })).toBe(60);
    expect(metrics.indexerLagLedgers.get({ contract })).toBe(0);
  });

  it("counts poll errors", () => {
    const snap = recordIndexerError(contract, new Error("rpc down"));
    expect(snap.pollErrorsTotal).toBe(1);
    expect(snap.lastError).toBe("rpc down");
    expect(metrics.indexerPollErrors.get({ contract })).toBe(1);
  });

  it("exposes indexer metrics in /metrics output", () => {
    recordIndexerPoll(contract, { lastLedger: 1, tipLedger: 2, eventsProcessed: 1, durationMs: 10 });
    recordIndexerError(contract, "boom");
    const out = renderMetrics();
    expect(out).toContain("activity_feed_indexer_events_total");
    expect(out).toContain("activity_feed_indexer_events_per_second");
    expect(out).toContain("activity_feed_indexer_poll_errors_total");
    expect(out).toContain("activity_feed_indexer_poll_duration_ms_bucket");
    expect(out).toContain("activity_feed_indexer_last_success_timestamp_seconds");
  });
});
