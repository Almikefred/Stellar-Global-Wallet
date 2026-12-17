/**
 * Unit tests for services/transactionHistory.ts (#382).
 *
 * The module is pure: Horizon access is injected through the
 * `FetchHistoryPage` port, so these tests drive it with in-memory fixtures
 * and fake page fetchers — no Horizon, RPC or Postgres.
 */
import {
  assetFromFields,
  explorerTxUrl,
  hasActiveFilters,
  mapOperationToHistoryItem,
  matchesFilters,
  scanHistory,
  stroopsToXlm,
  HORIZON_MAX_PAGE_SIZE,
  type FetchHistoryPage,
  type HistoryItem,
  type HorizonOperationLike,
} from "../../src/services/transactionHistory";

const ME = "GME";
const BOB = "GBOB";
const ISSUER = "GISSUER";
const USDC = { asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: ISSUER };

function op(fields: Partial<HorizonOperationLike> & { type: string }): HorizonOperationLike {
  return {
    id: "1",
    paging_token: "pt1",
    source_account: ME,
    transaction_hash: "abc",
    created_at: "2026-01-02T00:00:00Z",
    ...fields,
  };
}

function item(overrides: Partial<HistoryItem> = {}): HistoryItem {
  return {
    ...mapOperationToHistoryItem(
      op({ type: "payment", from: BOB, to: ME, amount: "1.0000000", asset_type: "native" }),
      undefined,
      ME
    ),
    ...overrides,
  };
}

describe("stroopsToXlm", () => {
  it.each([
    ["100", "0.0000100"],
    [10_000_000, "1.0000000"],
    ["123456789", "12.3456789"],
    ["0", "0.0000000"],
    ["-15000000", "-1.5000000"],
  ])("%p → %s", (input, expected) => {
    expect(stroopsToXlm(input)).toBe(expected);
  });

  it("throws on non-integer input", () => {
    expect(() => stroopsToXlm("1.5")).toThrow();
  });
});

describe("assetFromFields", () => {
  it("parses native, credit and pool assets", () => {
    expect(assetFromFields({ asset_type: "native" })).toEqual({
      id: "XLM",
      type: "native",
      code: "XLM",
      issuer: null,
    });
    expect(assetFromFields(USDC)).toEqual({
      id: `USDC:${ISSUER}`,
      type: "credit_alphanum4",
      code: "USDC",
      issuer: ISSUER,
    });
    expect(
      assetFromFields({ asset_type: "liquidity_pool_shares", liquidity_pool_id: "pool1" })
    ).toMatchObject({ id: "pool:pool1", code: "POOL" });
    expect(assetFromFields({ source_asset_type: "native" }, "source_")?.id).toBe("XLM");
  });

  it("returns null when the asset type is missing", () => {
    expect(assetFromFields({})).toBeNull();
  });
});

describe("mapOperationToHistoryItem", () => {
  it("maps an incoming payment with transaction fields", () => {
    const out = mapOperationToHistoryItem(
      op({ type: "payment", from: BOB, to: ME, amount: "5.0000000", ...USDC }),
      {
        fee_charged: "100",
        source_account: BOB,
        memo: "rent",
        memo_type: "text",
        operation_count: 2,
        successful: true,
      },
      ME
    );
    expect(out).toMatchObject({
      type: "payment",
      direction: "in",
      amount: "5.0000000",
      counterparty: BOB,
      memo: "rent",
      memoType: "text",
      fee: "0.0000100",
      feePayer: BOB,
      transactionOperationCount: 2,
      successful: true,
    });
    expect(out.asset?.code).toBe("USDC");
  });

  it("maps an outgoing payment and prefers fee_account over source", () => {
    const out = mapOperationToHistoryItem(
      op({ type: "payment", from: ME, to: BOB, amount: "1", asset_type: "native" }),
      { fee_charged: 200, fee_account: "GSPONSOR", source_account: ME },
      ME
    );
    expect(out.direction).toBe("out");
    expect(out.counterparty).toBe(BOB);
    expect(out.feePayer).toBe("GSPONSOR");
  });

  it("defaults missing transaction data to nulls and successful=true", () => {
    const out = mapOperationToHistoryItem(
      op({ type: "payment", from: ME, to: ME, amount: "1", asset_type: "native" }),
      undefined,
      ME
    );
    expect(out).toMatchObject({
      direction: "self",
      counterparty: null,
      memo: null,
      fee: null,
      feePayer: null,
      transactionOperationCount: null,
      successful: true,
    });
  });

  it("uses op.transaction_successful over tx.successful", () => {
    const out = mapOperationToHistoryItem(
      op({ type: "payment", from: ME, to: BOB, transaction_successful: false }),
      { successful: true },
      ME
    );
    expect(out.successful).toBe(false);
  });

  it("maps a path payment to self as a swap", () => {
    const out = mapOperationToHistoryItem(
      op({
        type: "path_payment_strict_send",
        from: ME,
        to: ME,
        amount: "9.5",
        ...USDC,
        source_amount: "100",
        source_asset_type: "native",
      }),
      undefined,
      ME
    );
    expect(out).toMatchObject({
      type: "swap",
      direction: "self",
      amount: "9.5",
      sourceAmount: "100",
    });
    expect(out.asset?.code).toBe("USDC");
    expect(out.sourceAsset?.code).toBe("XLM");
  });

  it("shows the spent side of an outgoing cross-asset payment", () => {
    const out = mapOperationToHistoryItem(
      op({
        type: "path_payment_strict_receive",
        from: ME,
        to: BOB,
        amount: "9.5",
        ...USDC,
        source_amount: "100",
        source_asset_type: "native",
      }),
      undefined,
      ME
    );
    expect(out).toMatchObject({ type: "payment", direction: "out", amount: "100", counterparty: BOB });
    expect(out.asset?.code).toBe("XLM");
  });

  it("shows the received side of an incoming legacy path_payment", () => {
    const out = mapOperationToHistoryItem(
      op({
        type: "path_payment",
        from: BOB,
        to: ME,
        amount: "9.5",
        ...USDC,
        source_amount: "100",
        source_asset_type: "native",
      }),
      undefined,
      ME
    );
    expect(out).toMatchObject({ direction: "in", amount: "9.5", counterparty: BOB });
    expect(out.asset?.code).toBe("USDC");
  });

  it("maps create_account from both sides", () => {
    const funded = mapOperationToHistoryItem(
      op({ type: "create_account", funder: BOB, account: ME, starting_balance: "2" }),
      undefined,
      ME
    );
    expect(funded).toMatchObject({ type: "account_created", direction: "in", counterparty: BOB, amount: "2" });
    const funder = mapOperationToHistoryItem(
      op({ type: "create_account", funder: ME, account: BOB, starting_balance: "2" }),
      undefined,
      ME
    );
    expect(funder.direction).toBe("out");
  });

  it("maps change_trust for self and for another trustor", () => {
    const own = mapOperationToHistoryItem(
      op({ type: "change_trust", trustor: ME, limit: "0.0000000", ...USDC }),
      undefined,
      ME
    );
    expect(own).toMatchObject({ type: "trustline", direction: "self", trustlineLimit: "0.0000000", counterparty: null });
    const other = mapOperationToHistoryItem(
      op({ type: "change_trust", source_account: BOB, ...USDC }),
      undefined,
      ME
    );
    expect(other).toMatchObject({ direction: "in", counterparty: BOB });
  });

  it("maps invoke_host_function with and without a relevant balance change", () => {
    const withChange = mapOperationToHistoryItem(
      op({
        type: "invoke_host_function",
        function: "HostFunctionTypeHostFunctionTypeInvokeContract",
        address: "CCONTRACT",
        asset_balance_changes: [
          { type: "transfer", from: "GX", to: "GY", amount: "1", asset_type: "native" },
          { type: "transfer", from: ME, to: "CCONTRACT", amount: "3", ...USDC },
        ],
      }),
      undefined,
      ME
    );
    expect(withChange).toMatchObject({
      type: "contract",
      direction: "out",
      amount: "3",
      counterparty: "CCONTRACT",
      contractFunction: "HostFunctionTypeHostFunctionTypeInvokeContract",
    });

    const noChange = mapOperationToHistoryItem(
      op({ type: "invoke_host_function", address: "CCONTRACT", asset_balance_changes: "bogus" }),
      undefined,
      ME
    );
    expect(noChange).toMatchObject({ direction: "self", amount: null, counterparty: "CCONTRACT" });
  });

  it("maps account_merge into the account", () => {
    const out = mapOperationToHistoryItem(
      op({ type: "account_merge", source_account: BOB, account: BOB, into: ME }),
      undefined,
      ME
    );
    expect(out).toMatchObject({ type: "other", direction: "in", counterparty: BOB });
    expect(out.asset?.type).toBe("native");
  });

  it("maps unknown operations and parses canonical claimable-balance assets", () => {
    const own = mapOperationToHistoryItem(
      op({ type: "create_claimable_balance", asset: `USDC:${ISSUER}`, amount: "4" }),
      undefined,
      ME
    );
    expect(own).toMatchObject({ type: "other", direction: "self", amount: "4", counterparty: null });
    expect(own.asset).toEqual({ id: `USDC:${ISSUER}`, type: "credit_alphanum4", code: "USDC", issuer: ISSUER });

    const long = mapOperationToHistoryItem(
      op({ type: "create_claimable_balance", source_account: BOB, asset: `LONGCODE:${ISSUER}` }),
      undefined,
      ME
    );
    expect(long).toMatchObject({ direction: "in", counterparty: BOB });
    expect(long.asset?.type).toBe("credit_alphanum12");

    const native = mapOperationToHistoryItem(op({ type: "claim_claimable_balance", asset: "native" }), undefined, ME);
    expect(native.asset?.id).toBe("XLM");

    const none = mapOperationToHistoryItem(op({ type: "bump_sequence" }), undefined, ME);
    expect(none.asset).toBeNull();
  });
});

describe("filters", () => {
  it("hasActiveFilters", () => {
    expect(hasActiveFilters(undefined)).toBe(false);
    expect(hasActiveFilters({})).toBe(false);
    expect(hasActiveFilters({ types: [] })).toBe(false);
    expect(hasActiveFilters({ types: ["payment"] })).toBe(true);
    expect(hasActiveFilters({ since: new Date() })).toBe(true);
  });

  const usdcPayment = item({
    asset: { id: `USDC:${ISSUER}`, type: "credit_alphanum4", code: "USDC", issuer: ISSUER },
  });
  const swapIntoUsdc = item({
    type: "swap",
    direction: "self",
    asset: usdcPayment.asset,
    sourceAsset: { id: "XLM", type: "native", code: "XLM", issuer: null },
  });

  it("filters by type and direction", () => {
    expect(matchesFilters(usdcPayment, { types: ["payment"] })).toBe(true);
    expect(matchesFilters(usdcPayment, { types: ["swap"] })).toBe(false);
    expect(matchesFilters(usdcPayment, { directions: ["out"] })).toBe(false);
    expect(matchesFilters(usdcPayment, { directions: ["in"] })).toBe(true);
  });

  it("matches assets by native, code (case-insensitive) and exact issuer", () => {
    expect(matchesFilters(item(), { assets: [{ kind: "native" }] })).toBe(true);
    expect(matchesFilters(usdcPayment, { assets: [{ kind: "code", code: "usdc" }] })).toBe(true);
    expect(matchesFilters(item(), { assets: [{ kind: "code", code: "XLM" }] })).toBe(false);
    expect(
      matchesFilters(usdcPayment, { assets: [{ kind: "exact", code: "USDC", issuer: ISSUER }] })
    ).toBe(true);
    expect(
      matchesFilters(usdcPayment, { assets: [{ kind: "exact", code: "USDC", issuer: "GOTHER" }] })
    ).toBe(false);
    expect(matchesFilters(item({ asset: null }), { assets: [{ kind: "native" }] })).toBe(false);
  });

  it("matches a swap on either side", () => {
    expect(matchesFilters(swapIntoUsdc, { assets: [{ kind: "native" }] })).toBe(true);
    expect(matchesFilters(swapIntoUsdc, { assets: [{ kind: "code", code: "USDC" }] })).toBe(true);
  });

  it("applies since inclusive and until exclusive", () => {
    const at = new Date("2026-01-02T00:00:00Z");
    const i = item({ createdAt: at.toISOString() });
    expect(matchesFilters(i, { since: at })).toBe(true);
    expect(matchesFilters(i, { until: at })).toBe(false);
    expect(matchesFilters(i, { since: new Date(at.getTime() + 1) })).toBe(false);
    expect(matchesFilters(i, { until: new Date(at.getTime() + 1) })).toBe(true);
  });
});

describe("scanHistory", () => {
  /** Newest-first history of `n` items, one per minute; even ones are USDC. */
  function history(n: number): HistoryItem[] {
    const start = Date.parse("2026-06-01T00:00:00Z");
    return Array.from({ length: n }, (_, i) =>
      item({
        id: String(i),
        pagingToken: `pt${i}`,
        createdAt: new Date(start - i * 60_000).toISOString(),
        asset:
          i % 2 === 0
            ? { id: `USDC:${ISSUER}`, type: "credit_alphanum4", code: "USDC", issuer: ISSUER }
            : { id: "XLM", type: "native", code: "XLM", issuer: null },
      })
    );
  }

  /** Fake Horizon port over an in-memory list; records calls. */
  function fakeHorizon(all: HistoryItem[]) {
    const calls: Array<{ cursor: string | undefined; pageSize: number }> = [];
    const fetchPage: FetchHistoryPage = async (cursor, pageSize) => {
      calls.push({ cursor, pageSize });
      const start = cursor === undefined ? 0 : all.findIndex((x) => x.pagingToken === cursor) + 1;
      return all.slice(start, start + pageSize);
    };
    return { fetchPage, calls };
  }

  it("does a single request of `limit` records without filters", async () => {
    const h = fakeHorizon(history(30));
    const page = await scanHistory(h.fetchPage, { limit: 10, scanCap: 1000 });
    expect(h.calls).toEqual([{ cursor: undefined, pageSize: 10 }]);
    expect(page.items).toHaveLength(10);
    expect(page).toMatchObject({ next: "pt9", hasMore: true, scanCapped: false, scanned: 10 });
  });

  it("reports end of history when a page comes back short", async () => {
    const h = fakeHorizon(history(3));
    const page = await scanHistory(h.fetchPage, { limit: 10, scanCap: 1000 });
    expect(page).toMatchObject({ next: undefined, hasMore: false, scanned: 3 });
  });

  it("resumes from the caller's cursor", async () => {
    const h = fakeHorizon(history(30));
    const page = await scanHistory(h.fetchPage, { limit: 5, cursor: "pt9", scanCap: 1000 });
    expect(page.items[0].pagingToken).toBe("pt10");
  });

  it("pages through Horizon with filters until `limit` matches are found", async () => {
    const all = history(500);
    const h = fakeHorizon(all);
    const page = await scanHistory(h.fetchPage, {
      limit: 150,
      filters: { assets: [{ kind: "code", code: "USDC" }] },
      scanCap: 10_000,
    });
    expect(page.items).toHaveLength(150);
    expect(page.items.every((x) => x.asset?.code === "USDC")).toBe(true);
    expect(h.calls.map((c) => c.pageSize)).toEqual([HORIZON_MAX_PAGE_SIZE, HORIZON_MAX_PAGE_SIZE]);
    // `next` is the last examined op, not the last fetched one.
    expect(page.next).toBe("pt298");
    expect(page.scanned).toBe(299);
    expect(page.hasMore).toBe(true);
  });

  it("stops at the scan cap with a resumable cursor", async () => {
    const h = fakeHorizon(history(500));
    const page = await scanHistory(h.fetchPage, {
      limit: 100,
      filters: { types: ["swap"] },
      scanCap: 250,
    });
    expect(page).toMatchObject({ items: [], hasMore: true, scanCapped: true, scanned: 250, next: "pt249" });
    expect(h.calls.map((c) => c.pageSize)).toEqual([200, 50]);
  });

  it("stops as soon as records are older than `since`", async () => {
    const all = history(500);
    const h = fakeHorizon(all);
    const page = await scanHistory(h.fetchPage, {
      limit: 100,
      filters: { since: new Date(all[9].createdAt) },
      scanCap: 10_000,
    });
    expect(page.items.map((x) => x.id)).toEqual(all.slice(0, 10).map((x) => x.id));
    expect(page).toMatchObject({ next: undefined, hasMore: false, scanned: 11 });
    expect(h.calls).toHaveLength(1);
  });

  it("propagates Horizon failures to the caller", async () => {
    const err = new Error("Horizon 503");
    const fetchPage: FetchHistoryPage = jest.fn().mockRejectedValue(err);
    await expect(scanHistory(fetchPage, { limit: 10, scanCap: 100 })).rejects.toBe(err);
  });

  it("propagates a failure on a later page without returning partial results", async () => {
    const all = history(400);
    let n = 0;
    const fetchPage: FetchHistoryPage = async (cursor, size) => {
      if (n++ === 1) throw new Error("timeout");
      const start = cursor === undefined ? 0 : all.findIndex((x) => x.pagingToken === cursor) + 1;
      return all.slice(start, start + size);
    };
    await expect(
      scanHistory(fetchPage, { limit: 300, filters: { types: ["payment"] }, scanCap: 1000 })
    ).rejects.toThrow("timeout");
  });
});

describe("explorerTxUrl", () => {
  it("links public and testnet, not other networks", () => {
    expect(explorerTxUrl("Public Global Stellar Network ; September 2015", "h")).toBe(
      "https://stellar.expert/explorer/public/tx/h"
    );
    expect(explorerTxUrl("Test SDF Network ; September 2015", "h")).toBe(
      "https://stellar.expert/explorer/testnet/tx/h"
    );
    expect(explorerTxUrl("Test SDF Future Network ; October 2022", "h")).toBeNull();
  });
});
