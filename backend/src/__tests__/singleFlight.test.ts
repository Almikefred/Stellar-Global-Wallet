import * as StellarSdk from "@stellar/stellar-sdk";
import { HorizonService } from "../services/horizonService";
import { coalesceHorizonReads, singleFlightGet } from "../services/singleFlight";
import { metrics, resetMetrics } from "../services/metrics";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function accountJson(publicKey: string) {
  return {
    id: `https://horizon.test/accounts/${publicKey}`,
    account_id: publicKey,
    sequence: "1",
    balances: [{ asset_type: "native", balance: "1000.0000000" }],
  };
}

function makeService(getImpl: (url: string) => Promise<unknown>) {
  const server = new StellarSdk.Horizon.Server("https://horizon.test", {
    allowHttp: true,
  });
  const getMock = jest.fn(getImpl);
  (server.httpClient as unknown as { get: unknown }).get = getMock;
  const service = new HorizonService({
    server,
    networkPassphrase: StellarSdk.Networks.PUBLIC,
  });
  return { service, getMock };
}

describe("singleFlightGet", () => {
  beforeEach(() => resetMetrics());

  it("coalesces 10 concurrent identical reads into 1 upstream call", async () => {
    const gate = deferred<string>();
    const get = jest.fn(() => gate.promise);
    const wrapped = singleFlightGet(get);
    const url = "https://horizon.test/accounts/GABC";

    const pending = Array.from({ length: 10 }, () => wrapped(url));
    gate.resolve("ok");
    const results = await Promise.all(pending);

    expect(get).toHaveBeenCalledTimes(1);
    expect(results.every((r) => r === "ok")).toBe(true);
    expect(metrics.horizonCoalescedGets.get()).toBe(9);
    expect(metrics.horizonInflightGets.get()).toBe(0);
  });

  it("does not coalesce different URLs", async () => {
    const gate = deferred<string>();
    const get = jest.fn(() => gate.promise);
    const wrapped = singleFlightGet(get);

    const pending = [wrapped("https://horizon.test/a"), wrapped("https://horizon.test/b")];
    gate.resolve("ok");
    await Promise.all(pending);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it("issues a fresh upstream call after the previous one settles", async () => {
    const get = jest.fn(async () => "ok");
    const wrapped = singleFlightGet(get);
    const url = "https://horizon.test/accounts/GABC";

    await wrapped(url);
    await wrapped(url);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it("propagates the leader's error to every waiter and retries afterwards", async () => {
    const get = jest
      .fn(async () => "ok")
      .mockRejectedValueOnce(new Error("horizon down"));
    const wrapped = singleFlightGet(get);
    const url = "https://horizon.test/accounts/GABC";

    const pending = [wrapped(url), wrapped(url), wrapped(url)];
    await expect(Promise.all(pending)).rejects.toThrow("horizon down");
    expect(get).toHaveBeenCalledTimes(1);

    await expect(wrapped(url)).resolves.toBe("ok");
    expect(get).toHaveBeenCalledTimes(2);
  });
});

describe("coalesceHorizonReads", () => {
  beforeEach(() => resetMetrics());

  it("coalesces 10 concurrent identical HorizonService reads into 1 upstream call", async () => {
    const publicKey = StellarSdk.Keypair.random().publicKey();
    const gate = deferred<unknown>();
    const { service, getMock } = makeService(() => gate.promise);

    const pending = Array.from({ length: 10 }, () =>
      service.loadAccountOrNull(publicKey)
    );
    gate.resolve({ data: accountJson(publicKey) });
    const accounts = await Promise.all(pending);

    expect(getMock).toHaveBeenCalledTimes(1);
    expect(accounts.every((a) => a?.account_id === publicKey)).toBe(true);
    expect(metrics.horizonCoalescedGets.get()).toBe(9);
  });

  it("keeps distinct account reads on separate upstream calls", async () => {
    const a = StellarSdk.Keypair.random().publicKey();
    const b = StellarSdk.Keypair.random().publicKey();
    const gate = deferred<unknown>();
    const { service, getMock } = makeService(() => gate.promise);

    const pending = [service.loadAccountOrNull(a), service.loadAccountOrNull(b)];
    gate.resolve({ data: accountJson(a) });
    await Promise.all(pending);
    expect(getMock).toHaveBeenCalledTimes(2);
  });

  it("is a no-op on clients without a get function", () => {
    expect(() => coalesceHorizonReads(undefined)).not.toThrow();
    expect(() => coalesceHorizonReads({})).not.toThrow();
  });
});
