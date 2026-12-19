import { Queryable } from "../db";
import {
  IDEMPOTENCY_TTL_MS,
  computeExpiresAt,
  purgeExpiredIdempotencyKeys,
  startIdempotencyPurgeJob,
} from "../services/idempotency";

describe("Idempotency expired key purge (#413)", () => {
  it("computes expiry timestamps 24 hours in the future by default", () => {
    const now = 1_700_000_000_000;
    expect(computeExpiresAt(now).getTime()).toBe(now + IDEMPOTENCY_TTL_MS);
  });

  it("deletes expired keys in bounded batches and returns the deleted count", async () => {
    const query = jest.fn().mockResolvedValue({ rows: [], rowCount: 42 });
    const db = { query } as unknown as Queryable;
    const now = new Date("2026-01-02T00:00:00.000Z");

    const deleted = await purgeExpiredIdempotencyKeys(db, { batchSize: 500, now });

    expect(deleted).toBe(42);
    expect(query).toHaveBeenCalledTimes(1);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain("DELETE FROM idempotency_keys");
    expect(sql).toContain("COALESCE(expires_at");
    expect(params).toEqual([now, 500]);
  });

  it("starts and cleanly stops the periodic purge job", () => {
    const query = jest.fn().mockResolvedValue({ rows: [], rowCount: 0 });
    const db = { query } as unknown as Queryable;
    const stop = startIdempotencyPurgeJob({ intervalMs: 60_000, db });
    expect(typeof stop).toBe("function");
    stop();
  });
});
