import { AssetSearchService, isVeryNew, type HorizonAssetRecord } from "../services/assetSearch";

const DAY = 86_400_000;
const OLD_ISSUER = "GOLDISSUER";
const NEW_ISSUER = "GNEWISSUER";

function record(issuer: string, token: string): HorizonAssetRecord {
  return {
    asset_type: "credit_alphanum4",
    asset_code: "ABC",
    asset_issuer: issuer,
    paging_token: token,
    accounts: { authorized: 500 },
    _links: { toml: { href: "https://example.org/.well-known/stellar.toml" } },
  };
}

function makeService(fetchIssuerFirstSeen: jest.Mock) {
  return new AssetSearchService({
    fetchAssetsPage: async () => [record(OLD_ISSUER, "1"), record(NEW_ISSUER, "2")],
    fetchAsset: async () => null,
    fetchIssuerFirstSeen,
    verified: { isVerified: () => false, issuersForCode: () => [], verifiedAssets: [] } as any,
    metadata: { listDomainCurrencies: async () => [] },
  });
}

describe("asset search age factor (#368)", () => {
  it("isVeryNew uses a 30-day threshold", () => {
    const now = new Date("2026-06-01T00:00:00Z");
    expect(isVeryNew(new Date(now.getTime() - 2 * DAY), now)).toBe(true);
    expect(isVeryNew(new Date(now.getTime() - 400 * DAY), now)).toBe(false);
    expect(isVeryNew(null, now)).toBe(false);
  });

  it("an asset created today scores riskier than an old one", async () => {
    const fetchFirstSeen = jest.fn(async (issuer: string) =>
      issuer === NEW_ISSUER ? new Date() : new Date(Date.now() - 1000 * DAY)
    );
    const page = await makeService(fetchFirstSeen).searchByCode({ code: "ABC", limit: 2 });
    const fresh = page.results.find((r) => r.issuer === NEW_ISSUER)!;
    const old = page.results.find((r) => r.issuer === OLD_ISSUER)!;

    expect(fresh.riskFactors).toContain("very_new");
    expect(old.riskFactors).not.toContain("very_new");
    const order = { low: 0, medium: 1, high: 2, critical: 3 };
    expect(order[fresh.riskLevel]).toBeGreaterThan(order[old.riskLevel]);
  });

  it("caches first-seen lookups per issuer", async () => {
    const fetchFirstSeen = jest.fn(async () => new Date(Date.now() - 1000 * DAY));
    const svc = makeService(fetchFirstSeen);
    await svc.searchByCode({ code: "ABC", limit: 2 });
    await svc.searchByCode({ code: "ABC", limit: 2 });
    expect(fetchFirstSeen).toHaveBeenCalledTimes(2); // once per issuer
  });

  it("lookup failures do not add the factor", async () => {
    const fetchFirstSeen = jest.fn(async () => {
      throw new Error("horizon down");
    });
    const page = await makeService(fetchFirstSeen).searchByCode({ code: "ABC", limit: 2 });
    for (const r of page.results) expect(r.riskFactors).not.toContain("very_new");
  });
});
