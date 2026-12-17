/**
 * Unit tests for the incoming-payment notifier (#381). Horizon, Redis and
 * Postgres are all replaced with in-memory fakes via the `__testing` seams.
 */
import * as StellarSdk from "@stellar/stellar-sdk";

jest.mock("redis", () => ({ createClient: jest.fn() }));
jest.mock("../../src/db", () => ({
  withServiceRole: jest.fn((fn: (tx: unknown) => unknown) => fn(mockTx)),
}));
jest.mock("../../src/services/deviceRegistry", () => ({
  getDevicesForAccounts: jest.fn(),
}));
jest.mock("../../src/services/pushSender", () => ({
  sendPushToAll: jest.fn(),
}));
jest.mock("../../src/services/i18nHelper", () => ({
  tNotification: jest.fn((key: string, _locale: string, params?: Record<string, string>) =>
    params ? `${key} ${JSON.stringify(params)}` : key
  ),
}));
jest.mock("../../src/services/emailNotifier", () => ({
  sendClaimableBalanceEmail: jest.fn(),
}));

const mockTx = { query: jest.fn() };

import { getDevicesForAccounts } from "../../src/services/deviceRegistry";
import { sendPushToAll } from "../../src/services/pushSender";
import { sendClaimableBalanceEmail } from "../../src/services/emailNotifier";
import { __testing } from "../../src/services/paymentNotifier";

const {
  BloomFilter,
  loadWatchedAccounts,
  handlePayment,
  handleOperation,
  extractExpiry,
  findAbsoluteTime,
  formatAssetLabel,
  loadCursor,
  saveCursor,
  setRedisClient,
} = __testing;

/** In-memory Redis fake honouring SET NX semantics. */
function fakeRedis() {
  const store = new Map<string, string>();
  return {
    store,
    isOpen: true,
    connect: jest.fn(),
    get: jest.fn(async (k: string) => store.get(k) ?? null),
    set: jest.fn(async (k: string, v: string, opts?: { NX?: boolean }) => {
      if (opts?.NX && store.has(k)) return null;
      store.set(k, v);
      return "OK";
    }),
  };
}

const WATCHED = StellarSdk.Keypair.random().publicKey();
const OTHER = StellarSdk.Keypair.random().publicKey();

function watchedOf(accounts: string[]) {
  const filter = new BloomFilter(accounts.length);
  for (const a of accounts) filter.add(a);
  return { filter, set: new Set(accounts) };
}

let redis: ReturnType<typeof fakeRedis>;

beforeEach(() => {
  jest.clearAllMocks();
  redis = fakeRedis();
  setRedisClient(redis as never);
  (getDevicesForAccounts as jest.Mock).mockResolvedValue([{ locale: "en" }, { locale: "fr" }]);
});

afterAll(() => setRedisClient(undefined));

describe("BloomFilter", () => {
  it("never yields false negatives", () => {
    const keys = Array.from({ length: 200 }, () => StellarSdk.Keypair.random().publicKey());
    const f = new BloomFilter(keys.length);
    keys.forEach((k) => f.add(k));
    expect(keys.every((k) => f.mightContain(k))).toBe(true);
  });

  it("rejects most non-members", () => {
    const f = new BloomFilter(10);
    f.add(WATCHED);
    const misses = Array.from({ length: 100 }, () => StellarSdk.Keypair.random().publicKey()).filter(
      (k) => !f.mightContain(k)
    );
    expect(misses.length).toBeGreaterThan(80);
  });
});

describe("loadWatchedAccounts", () => {
  it("builds the set and filter from distinct device accounts", async () => {
    mockTx.query.mockResolvedValue({ rows: [{ account: WATCHED }, { account: WATCHED }] });
    const w = await loadWatchedAccounts();
    expect(w.set).toEqual(new Set([WATCHED]));
    expect(w.filter.mightContain(WATCHED)).toBe(true);
  });

  it("propagates a database failure", async () => {
    mockTx.query.mockRejectedValue(new Error("pg down"));
    await expect(loadWatchedAccounts()).rejects.toThrow("pg down");
  });
});

describe("handlePayment", () => {
  const watched = () => watchedOf([WATCHED]);
  const payment = (over: Record<string, unknown> = {}) => ({
    id: "op-1",
    type: "payment",
    to: WATCHED,
    amount: "10.5",
    asset_type: "native",
    ...over,
  });

  it("notifies every device of a watched recipient", async () => {
    await handlePayment(watched(), payment());
    expect(getDevicesForAccounts).toHaveBeenCalledWith([WATCHED], mockTx);
    const [devices, msg] = (sendPushToAll as jest.Mock).mock.calls[0];
    expect(devices).toHaveLength(2);
    expect(msg.title).toBe("payment.received.title");
    expect(msg.body).toContain('"asset":"XLM"');
    expect(msg.data).toEqual({ operationId: "op-1", account: WATCHED, amount: 10.5, asset: "XLM" });
  });

  it("labels credit assets by code", async () => {
    await handlePayment(watched(), payment({ asset_type: "credit_alphanum4", asset_code: "USDC" }));
    expect((sendPushToAll as jest.Mock).mock.calls[0][1].data.asset).toBe("USDC");
  });

  it("ignores payments with no recipient or to unwatched accounts", async () => {
    await handlePayment(watched(), payment({ to: undefined }));
    await handlePayment(watched(), payment({ to: OTHER }));
    expect(sendPushToAll).not.toHaveBeenCalled();
    expect(redis.set).not.toHaveBeenCalled();
  });

  it("drops dust below SPAM_DUST_THRESHOLD", async () => {
    await handlePayment(watched(), payment({ amount: "0.0000001" }));
    expect(sendPushToAll).not.toHaveBeenCalled();
  });

  it("deduplicates redelivered operations", async () => {
    await handlePayment(watched(), payment());
    await handlePayment(watched(), payment());
    expect(sendPushToAll).toHaveBeenCalledTimes(1);
    expect([...redis.store.keys()].some((k) => k.endsWith(":op-1"))).toBe(true);
  });

  it("does not push when the account has no devices", async () => {
    (getDevicesForAccounts as jest.Mock).mockResolvedValue([]);
    await handlePayment(watched(), payment());
    expect(sendPushToAll).not.toHaveBeenCalled();
  });

  it("surfaces a Redis failure instead of notifying", async () => {
    redis.set.mockRejectedValueOnce(new Error("redis down"));
    await expect(handlePayment(watched(), payment())).rejects.toThrow("redis down");
    expect(sendPushToAll).not.toHaveBeenCalled();
  });

  it("surfaces a push failure", async () => {
    (sendPushToAll as jest.Mock).mockRejectedValueOnce(new Error("fcm down"));
    await expect(handlePayment(watched(), payment())).rejects.toThrow("fcm down");
  });
});

describe("handleOperation (claimable balances)", () => {
  const op = (over: Record<string, unknown> = {}) => ({
    id: "cb-op",
    type: "create_claimable_balance",
    balance_id: "bal-1",
    amount: "5",
    asset: "USDC:GISSUER",
    claimants: [{ destination: WATCHED }, { destination: OTHER }],
    ...over,
  });

  it("notifies watched claimants once, with push and email", async () => {
    await handleOperation(watchedOf([WATCHED]), op());
    expect(sendPushToAll).toHaveBeenCalledTimes(1);
    const msg = (sendPushToAll as jest.Mock).mock.calls[0][1];
    expect(msg.data).toMatchObject({ type: "claimable_balance", balanceId: "bal-1", asset: "USDC", kind: "created" });
    expect(sendClaimableBalanceEmail).toHaveBeenCalledWith(
      expect.objectContaining({ account: WATCHED, balanceId: "bal-1", kind: "created" })
    );
    await handleOperation(watchedOf([WATCHED]), op());
    expect(sendPushToAll).toHaveBeenCalledTimes(1);
  });

  it("falls back to the operation id when balance_id is absent", async () => {
    await handleOperation(watchedOf([WATCHED]), op({ balance_id: undefined }));
    expect((sendPushToAll as jest.Mock).mock.calls[0][1].data.balanceId).toBe("cb-op");
  });

  it("ignores other operation types, missing claimants and dust", async () => {
    await handleOperation(watchedOf([WATCHED]), op({ type: "payment" }));
    await handleOperation(watchedOf([WATCHED]), op({ claimants: undefined }));
    await handleOperation(watchedOf([WATCHED]), op({ amount: "0.01" }));
    expect(sendPushToAll).not.toHaveBeenCalled();
  });

  it("treats email failure as best-effort", async () => {
    (sendClaimableBalanceEmail as jest.Mock).mockRejectedValueOnce(new Error("smtp down"));
    await expect(handleOperation(watchedOf([WATCHED]), op())).resolves.toBeUndefined();
    expect(sendPushToAll).toHaveBeenCalledTimes(1);
  });
});

describe("predicate / asset helpers", () => {
  const iso = "2030-01-01T00:00:00Z";

  it("finds abs_before at any nesting depth", () => {
    expect(findAbsoluteTime({ abs_before: iso })).toBe(Date.parse(iso));
    expect(findAbsoluteTime({ and: [{ unconditional: true }, { or: [{ abs_before: iso }] }] })).toBe(Date.parse(iso));
    expect(findAbsoluteTime({ not: { abs_before: iso } })).toBe(Date.parse(iso));
    expect(findAbsoluteTime({ abs_before: "garbage" })).toBeNull();
    expect(findAbsoluteTime(null)).toBeNull();
    expect(findAbsoluteTime({ unconditional: true })).toBeNull();
  });

  it("extractExpiry returns the earliest claimant expiry", () => {
    const early = "2029-06-01T00:00:00Z";
    expect(
      extractExpiry({ claimants: [{ predicate: { abs_before: iso } }, { predicate: { abs_before: early } }] })
    ).toBe(Date.parse(early));
    expect(extractExpiry({ claimants: [{ predicate: { unconditional: true } }] })).toBeNull();
    expect(extractExpiry({})).toBeNull();
  });

  it("formats asset labels", () => {
    expect(formatAssetLabel(undefined)).toBe("XLM");
    expect(formatAssetLabel("native")).toBe("XLM");
    expect(formatAssetLabel("USDC:GISSUER")).toBe("USDC");
  });
});

describe("cursor persistence", () => {
  it("round-trips the paging token", async () => {
    expect(await loadCursor()).toBeNull();
    await saveCursor("12345-1");
    expect(await loadCursor()).toBe("12345-1");
  });

  it("connects a closed client before use", async () => {
    redis.isOpen = false;
    await loadCursor();
    expect(redis.connect).toHaveBeenCalled();
  });
});
