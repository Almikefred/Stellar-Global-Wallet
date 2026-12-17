import { processPendingReceipts, isDeviceNotRegistered } from "../services/pushCleanup";
import { extractExpoTicketId } from "../services/pushSender";
import { pool } from "../db";

jest.mock("../db", () => ({
  pool: { query: jest.fn() },
}));

const query = pool.query as jest.Mock;

describe("Expo push receipts (#369)", () => {
  beforeEach(() => jest.clearAllMocks());

  it("extracts the ticket id from a push/send response", () => {
    expect(extractExpoTicketId(JSON.stringify({ data: { status: "ok", id: "t-1" } }))).toBe("t-1");
    expect(extractExpoTicketId(JSON.stringify({ data: [{ status: "ok", id: "t-2" }] }))).toBe("t-2");
    expect(extractExpoTicketId(JSON.stringify({ data: { status: "error" } }))).toBeNull();
    expect(extractExpoTicketId("not json")).toBeNull();
  });

  it("recognises DeviceNotRegistered receipts", () => {
    expect(isDeviceNotRegistered({ status: "error", details: { error: "DeviceNotRegistered" } })).toBe(true);
    expect(isDeviceNotRegistered({ status: "error", details: { error: "MessageTooBig" } })).toBe(false);
    expect(isDeviceNotRegistered({ status: "ok" })).toBe(false);
    expect(isDeviceNotRegistered(undefined)).toBe(false);
  });

  it("receipt with DeviceNotRegistered removes the token", async () => {
    query.mockImplementation(async (sql: string) => {
      if (sql.startsWith("SELECT")) {
        return {
          rows: [
            { ticket_id: "dead", account: "GACC", token: "ExponentPushToken[dead]" },
            { ticket_id: "ok", account: "GACC", token: "ExponentPushToken[ok]" },
            { ticket_id: "pending", account: "GACC", token: "ExponentPushToken[p]" },
          ],
        };
      }
      return { rowCount: 1, rows: [] };
    });

    const fetchReceipts = jest.fn().mockResolvedValue({
      dead: { status: "error", details: { error: "DeviceNotRegistered" } },
      ok: { status: "ok" },
    });

    const result = await processPendingReceipts(fetchReceipts);

    expect(fetchReceipts).toHaveBeenCalledWith(["dead", "ok", "pending"]);
    const prune = query.mock.calls.find(([sql]) => String(sql).startsWith("DELETE FROM devices"));
    expect(prune?.[1]).toEqual(["GACC", ["ExponentPushToken[dead]"]]);
    const cleared = query.mock.calls.find(([sql]) => String(sql).includes("ticket_id = ANY"));
    expect(cleared?.[1]).toEqual([["dead", "ok"]]);
    expect(result).toEqual({ processed: 2, pruned: 1 });
  });

  it("keeps tickets when the receipt fetch fails", async () => {
    query.mockImplementation(async (sql: string) =>
      sql.startsWith("SELECT")
        ? { rows: [{ ticket_id: "a", account: "G", token: "T" }] }
        : { rowCount: 0, rows: [] }
    );
    const result = await processPendingReceipts(jest.fn().mockRejectedValue(new Error("boom")));
    expect(result).toEqual({ processed: 0, pruned: 0 });
    expect(query.mock.calls.some(([sql]) => String(sql).includes("ticket_id = ANY"))).toBe(false);
  });
});
