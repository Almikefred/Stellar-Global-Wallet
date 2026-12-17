import * as StellarSdk from "@stellar/stellar-sdk";

jest.mock("../../src/services/deviceRegistry", () => ({
  getDevicesForAccounts: jest.fn(),
}));
jest.mock("../../src/services/pushSender", () => ({
  sendPushToAll: jest.fn(),
}));

import { getDevicesForAccounts } from "../../src/services/deviceRegistry";
import { sendPushToAll } from "../../src/services/pushSender";
import {
  __testing,
  isAssetUntrackedTopic,
  NOTIFIED_TTL_SECONDS,
  NotifiedStore,
  notifiedKey,
  notifyAssetUntracked,
  parseAssetUntrackedEvent,
} from "../../src/services/assetMigrationNotifier";

const USER = StellarSdk.Keypair.random().publicKey();

/** In-memory stand-in for Redis SET NX / DEL; survives a simulated restart. */
function memoryStore() {
  const keys = new Map<string, number>();
  const store: NotifiedStore = {
    claim: jest.fn(async (key: string, ttl: number) => {
      if (keys.has(key)) return false;
      keys.set(key, ttl);
      return true;
    }),
    release: jest.fn(async (key: string) => {
      keys.delete(key);
    }),
  };
  return { store, keys };
}

describe("assetMigrationNotifier (#178)", () => {
  beforeEach(() => __testing.setStore(memoryStore().store));
  afterEach(() => jest.clearAllMocks());
  afterAll(() => __testing.setStore(undefined));

  it("parses the (user, code, limit) tuple", () => {
    expect(parseAssetUntrackedEvent({ type: "vec", value: [USER, "USDC", 1000n] })).toEqual({
      user: USER,
      assetCode: "USDC",
      limit: "1000",
    });
  });

  it("rejects malformed values", () => {
    expect(parseAssetUntrackedEvent(null)).toBeNull();
    expect(parseAssetUntrackedEvent([USER, "USDC"])).toBeNull();
    expect(parseAssetUntrackedEvent(["not-an-address", "USDC", 1])).toBeNull();
    expect(parseAssetUntrackedEvent([USER, "", 1])).toBeNull();
    expect(parseAssetUntrackedEvent([USER, "USDC", -1])).toBeNull();
    expect(parseAssetUntrackedEvent([USER, "USDC", "abc"])).toBeNull();
  });

  it("matches only the migration.asset_untracked topic", () => {
    expect(isAssetUntrackedTopic("migration", "asset_untracked")).toBe(true);
    expect(isAssetUntrackedTopic("recovery", "initiated")).toBe(false);
  });

  it("pushes to the user's devices and says the limit still applies", async () => {
    (getDevicesForAccounts as jest.Mock).mockResolvedValue([{ locale: "en" }]);
    const n = await notifyAssetUntracked([USER, "USDC", "500"], { eventId: "e1", contractId: "C1" });
    expect(n).toBe(1);
    expect(getDevicesForAccounts).toHaveBeenCalledWith([USER]);
    const message = (sendPushToAll as jest.Mock).mock.calls[0][1];
    expect(message.body).toContain("USDC");
    expect(message.body).toContain("spend limit is still in force");
    expect(message.data).toMatchObject({ eventId: "e1", assetCode: "USDC", limit: "500" });
  });

  it("does nothing for an unparseable event", async () => {
    const n = await notifyAssetUntracked({ value: 42 }, { eventId: "e2", contractId: "C1" });
    expect(n).toBe(0);
    expect(sendPushToAll).not.toHaveBeenCalled();
  });
});

describe("assetMigrationNotifier idempotency (#410)", () => {
  const meta = { eventId: "evt-1", contractId: "C1" };
  const event = [USER, "USDC", "500"];

  beforeEach(() => {
    (getDevicesForAccounts as jest.Mock).mockResolvedValue([{ locale: "en" }]);
    (sendPushToAll as jest.Mock).mockResolvedValue(undefined);
  });
  afterEach(() => jest.clearAllMocks());
  afterAll(() => __testing.setStore(undefined));

  it("does not resend the same event after a restart replays it", async () => {
    const { store } = memoryStore();
    __testing.setStore(store);
    expect(await notifyAssetUntracked(event, meta)).toBe(1);
    // A restarted poller re-delivers the same event id.
    expect(await notifyAssetUntracked(event, meta)).toBe(0);
    expect(sendPushToAll).toHaveBeenCalledTimes(1);
  });

  it("keeps the record longer than the poller's 48h event dedup", async () => {
    const { store, keys } = memoryStore();
    __testing.setStore(store);
    await notifyAssetUntracked(event, meta);
    expect(keys.get(notifiedKey("C1", "evt-1"))).toBe(NOTIFIED_TTL_SECONDS);
    expect(NOTIFIED_TTL_SECONDS).toBeGreaterThan(7 * 24 * 60 * 60);
  });

  it("still notifies for a different event or contract", async () => {
    __testing.setStore(memoryStore().store);
    await notifyAssetUntracked(event, meta);
    await notifyAssetUntracked(event, { eventId: "evt-2", contractId: "C1" });
    await notifyAssetUntracked(event, { eventId: "evt-1", contractId: "C2" });
    expect(sendPushToAll).toHaveBeenCalledTimes(3);
  });

  it("releases the record when the push fails so a retry can deliver", async () => {
    const { store, keys } = memoryStore();
    __testing.setStore(store);
    (sendPushToAll as jest.Mock).mockRejectedValueOnce(new Error("fcm down"));
    await expect(notifyAssetUntracked(event, meta)).rejects.toThrow("fcm down");
    expect(keys.size).toBe(0);
    expect(await notifyAssetUntracked(event, meta)).toBe(1);
  });

  it("does not claim a record when the user has no devices", async () => {
    const { store } = memoryStore();
    __testing.setStore(store);
    (getDevicesForAccounts as jest.Mock).mockResolvedValue([]);
    expect(await notifyAssetUntracked(event, meta)).toBe(0);
    expect(store.claim).not.toHaveBeenCalled();
  });
});
