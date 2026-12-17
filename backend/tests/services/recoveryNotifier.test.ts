/**
 * Unit tests for the recovery & guardian notifier (#383). Soroban RPC, the
 * SEP-30 server, Redis and Postgres are replaced with in-memory fakes.
 */
import { EventEmitter } from "events";
import * as StellarSdk from "@stellar/stellar-sdk";

const mockRequest = jest.fn();
jest.mock("https", () => ({ __esModule: true, default: { request: mockRequest }, request: mockRequest }));
jest.mock("redis", () => ({ createClient: jest.fn() }));
jest.mock("../../src/db", () => ({
  withServiceRole: jest.fn((fn: (tx: unknown) => unknown) => fn({})),
}));
jest.mock("../../src/services/deviceRegistry", () => ({
  getDevicesForAccounts: jest.fn(),
}));
jest.mock("../../src/services/pushSender", () => ({
  sendPushToAll: jest.fn(),
}));
jest.mock("../../src/services/i18nHelper", () => ({
  tNotification: jest.fn((key: string) => key),
}));
jest.mock("../../src/services/assetMigrationNotifier", () => ({
  isAssetUntrackedTopic: jest.fn((a: string, b: string) => a === "migration" && b === "asset_untracked"),
  notifyAssetUntracked: jest.fn(),
}));
jest.mock("../../src/services/sorobanCache", () => ({
  bustContractCache: jest.fn().mockResolvedValue(undefined),
}));

import { config } from "../../src/config";
import { getDevicesForAccounts } from "../../src/services/deviceRegistry";
import { sendPushToAll } from "../../src/services/pushSender";
import { notifyAssetUntracked } from "../../src/services/assetMigrationNotifier";
import { bustContractCache } from "../../src/services/sorobanCache";
import { __testing, fetchSep30Signers } from "../../src/services/recoveryNotifier";

const { processEvent, pollEvents, extractTopicString, extractAddress, extractGuardianAddresses, setRedisClient } =
  __testing;

const OWNER = StellarSdk.Keypair.random().publicKey();
const G1 = StellarSdk.Keypair.random().publicKey();
const G2 = StellarSdk.Keypair.random().publicKey();
const CONTRACT = "CCONTRACT";

function fakeRedis() {
  const keys = new Set<string>();
  return {
    isOpen: true,
    connect: jest.fn(),
    set: jest.fn(async (k: string) => {
      if (keys.has(k)) return null;
      keys.add(k);
      return "OK";
    }),
  };
}

/** Makes https.request answer with `body` (or fail with `error`). */
function respondWith(body: unknown, error?: Error) {
  mockRequest.mockImplementation((_opts: unknown, cb: (res: EventEmitter) => void) => {
    const req = new EventEmitter() as EventEmitter & { write: jest.Mock; end: () => void };
    req.write = jest.fn();
    req.end = () => {
      if (error) {
        req.emit("error", error);
        return;
      }
      const res = new EventEmitter();
      cb(res);
      res.emit("data", Buffer.from(typeof body === "string" ? body : JSON.stringify(body)));
      res.emit("end");
    };
    return req;
  });
}

const ev = (topic0: string, topic1: string, value: unknown, id = `${topic0}-${topic1}`) => ({
  id,
  contractId: CONTRACT,
  topic: [
    { type: "symbol", value: topic0 },
    { type: "symbol", value: topic1 },
  ],
  value: { type: "vec", value },
  ledger: 1,
});

const devicesByAccount: Record<string, Array<{ locale: string }>> = {};
let redis: ReturnType<typeof fakeRedis>;
const originalSep30 = config.SEP30_SERVER_URL;

beforeEach(() => {
  jest.clearAllMocks();
  redis = fakeRedis();
  setRedisClient(redis as never);
  devicesByAccount[OWNER] = [{ locale: "en" }];
  devicesByAccount[G1] = [{ locale: "en" }];
  devicesByAccount[G2] = [];
  (getDevicesForAccounts as jest.Mock).mockImplementation(async (accounts: string[]) =>
    accounts.flatMap((a) => devicesByAccount[a] ?? [])
  );
  (config as { SEP30_SERVER_URL?: string }).SEP30_SERVER_URL = undefined;
});

afterAll(() => {
  setRedisClient(undefined);
  (config as { SEP30_SERVER_URL?: string }).SEP30_SERVER_URL = originalSep30;
});

describe("processEvent", () => {
  it("alerts the owner and guardians on recovery.initiated", async () => {
    await processEvent(ev("recovery", "initiated", { owner: OWNER, guardians: [G1, G2, OWNER] }));
    const calls = (sendPushToAll as jest.Mock).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[0][1]).toMatchObject({ title: "recovery.initiated.title", data: { topic0: "recovery", topic1: "initiated" } });
    expect(calls[1][1]).toMatchObject({ title: "guardian.approval_needed.title", data: { ownerAddress: OWNER } });
    // The owner is never notified as a guardian.
    expect(getDevicesForAccounts).toHaveBeenLastCalledWith([G1, G2], {});
    expect(bustContractCache).toHaveBeenCalledWith(CONTRACT);
  });

  it.each([
    ["recovery", "approved"],
    ["guardian", "added"],
    ["guardian", "removed"],
  ])("alerts only the owner on %s.%s", async (t0, t1) => {
    await processEvent({ ...ev(t0, t1, null), value: { type: "address", value: OWNER } });
    expect(sendPushToAll).toHaveBeenCalledTimes(1);
    expect((sendPushToAll as jest.Mock).mock.calls[0][1].title).toBe(`${t0}.${t1}.title`);
  });

  it("is idempotent per event id", async () => {
    const e = { ...ev("guardian", "added", null), value: { type: "address", value: OWNER } };
    await processEvent(e);
    await processEvent(e);
    expect(sendPushToAll).toHaveBeenCalledTimes(1);
  });

  it("delegates migration.asset_untracked", async () => {
    await processEvent(ev("migration", "asset_untracked", [OWNER, "USDC", 1]));
    expect(notifyAssetUntracked).toHaveBeenCalledWith(expect.anything(), { eventId: "migration-asset_untracked", contractId: CONTRACT });
    expect(sendPushToAll).not.toHaveBeenCalled();
  });

  it("ignores unknown topics and events without an owner", async () => {
    await processEvent({ ...ev("recovery", "cancelled", null), value: { type: "address", value: OWNER } });
    await processEvent(ev("guardian", "added", 42));
    expect(sendPushToAll).not.toHaveBeenCalled();
  });

  it("skips the guardian alert when no guardian list is present", async () => {
    await processEvent({ ...ev("recovery", "initiated", null), value: { type: "address", value: OWNER } });
    expect(sendPushToAll).toHaveBeenCalledTimes(1);
  });

  it("surfaces a Redis failure", async () => {
    redis.set.mockRejectedValueOnce(new Error("redis down"));
    await expect(processEvent(ev("guardian", "added", { owner: OWNER }))).rejects.toThrow("redis down");
  });

  it("swallows cache-bust failures", async () => {
    (bustContractCache as jest.Mock).mockRejectedValueOnce(new Error("cache down"));
    await expect(
      processEvent({ ...ev("guardian", "removed", null), value: { type: "address", value: OWNER } })
    ).resolves.toBeUndefined();
  });

  describe("with a SEP-30 server", () => {
    beforeEach(() => {
      (config as { SEP30_SERVER_URL?: string }).SEP30_SERVER_URL = "https://recovery.example.com";
    });

    it("alerts the owner about pending identity verification", async () => {
      respondWith({ signers: [{ key: "k", type: "email", weight: 1, identityVerified: false }] });
      await processEvent({ ...ev("recovery", "initiated", null), value: { type: "address", value: OWNER } });
      const titles = (sendPushToAll as jest.Mock).mock.calls.map((c) => c[1].title);
      expect(titles).toContain("recovery.sep30.identity_pending.title");
    });

    it("keeps going when the SEP-30 lookup fails", async () => {
      respondWith(undefined, new Error("ECONNREFUSED"));
      await expect(
        processEvent({ ...ev("recovery", "initiated", null), value: { type: "address", value: OWNER } })
      ).resolves.toBeUndefined();
      expect(sendPushToAll).toHaveBeenCalledTimes(1);
    });

    it("fetchSep30Signers throws on a server error payload", async () => {
      respondWith({ error: "not found" });
      await expect(fetchSep30Signers(OWNER)).rejects.toThrow("SEP-30 error: not found");
    });
  });

  it("fetchSep30Signers returns [] without a configured server", async () => {
    await expect(fetchSep30Signers(OWNER)).resolves.toEqual([]);
    expect(mockRequest).not.toHaveBeenCalled();
  });
});

describe("pollEvents", () => {
  it("returns events and the latest ledger", async () => {
    respondWith({ result: { events: [ev("guardian", "added", OWNER)], latestLedger: 99 } });
    const out = await pollEvents(10);
    expect(out?.latestLedger).toBe(99);
    expect(out?.events).toHaveLength(1);
    const sent = JSON.parse(mockRequest.mock.results[0].value.write.mock.calls[0][0]);
    expect(sent.params.startLedger).toBe(10);
    expect(sent.params.filters[0].contractIds).toEqual([config.GLOBE_WALLET_CONTRACT_ID]);
  });

  it("throws on an RPC error", async () => {
    respondWith({ error: { message: "start ledger too old" } });
    await expect(pollEvents(1)).rejects.toThrow("Soroban RPC error: start ledger too old");
  });

  it("throws on a transport error", async () => {
    respondWith(undefined, new Error("socket hang up"));
    await expect(pollEvents(1)).rejects.toThrow("socket hang up");
  });

  it("throws on a non-JSON body", async () => {
    respondWith("<html>bad gateway</html>");
    await expect(pollEvents(1)).rejects.toThrow();
  });
});

describe("parsers", () => {
  it("extractTopicString", () => {
    expect(extractTopicString({ type: "symbol", value: "recovery" })).toBe("recovery");
    expect(extractTopicString({ type: "u32", value: 1 })).toBeNull();
    expect(extractTopicString(undefined)).toBeNull();
  });

  it("extractAddress", () => {
    expect(extractAddress({ type: "address", value: OWNER })).toBe(OWNER);
    expect(extractAddress({ type: "map", value: { address: OWNER } })).toBe(OWNER);
    expect(extractAddress({ type: "map", value: { owner: OWNER } })).toBe(OWNER);
    expect(extractAddress({ type: "u32", value: 3 })).toBeNull();
  });

  it("extractGuardianAddresses", () => {
    expect(extractGuardianAddresses({ type: "vec", value: [G1, "CNOTG", 5] })).toEqual([G1]);
    expect(extractGuardianAddresses({ type: "map", value: { owner: OWNER, guardians: [G2] } })).toEqual([G2]);
    expect(extractGuardianAddresses({ type: "void", value: null })).toEqual([]);
  });
});
