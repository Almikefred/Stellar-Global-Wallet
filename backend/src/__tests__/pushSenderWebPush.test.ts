import crypto from "crypto";
import https from "https";
import { EventEmitter } from "events";
import webpush from "web-push";

jest.mock("../services/metrics", () => {
  const noop = { inc: jest.fn(), observe: jest.fn() };
  return {
    metrics: {
      pushAttempts: noop,
      pushPayloadSizeBytes: noop,
      pushLatencyMs: noop,
      pushTokensPruned: noop,
      pushRateLimited: noop,
    },
  };
});

import { loadVapidConfig, sendPush } from "../services/pushSender";

function makeSubscription(): string {
  const ecdh = crypto.createECDH("prime256v1");
  ecdh.generateKeys();
  return JSON.stringify({
    endpoint: "https://push.example.test/send/abc",
    keys: {
      p256dh: ecdh.getPublicKey().toString("base64url"),
      auth: crypto.randomBytes(16).toString("base64url"),
    },
  });
}

/** Replace https.request with a fake push endpoint answering `status`. */
function mockPushEndpoint(status: number) {
  const captured: { headers?: Record<string, unknown>; body?: Buffer } = {};
  jest.spyOn(https, "request").mockImplementation(((options: https.RequestOptions, cb: (res: unknown) => void) => {
    captured.headers = options.headers as Record<string, unknown>;
    const req = new EventEmitter() as EventEmitter & Record<string, unknown>;
    const chunks: Buffer[] = [];
    req.write = (chunk: Buffer) => chunks.push(Buffer.from(chunk));
    req.setTimeout = () => req;
    req.end = () => {
      captured.body = Buffer.concat(chunks);
      const res = new EventEmitter() as EventEmitter & Record<string, unknown>;
      res.statusCode = status;
      res.headers = {};
      cb(res);
      res.emit("end");
    };
    return req;
  }) as unknown as typeof https.request);
  return captured;
}

describe("Web Push delivery (#362)", () => {
  const keys = webpush.generateVAPIDKeys();

  beforeEach(() => {
    loadVapidConfig({
      VAPID_SUBJECT: "mailto:ops@example.com",
      VAPID_PUBLIC_KEY: keys.publicKey,
      VAPID_PRIVATE_KEY: keys.privateKey,
    } as NodeJS.ProcessEnv);
  });
  afterEach(() => jest.restoreAllMocks());

  it("sends a VAPID-signed, aes128gcm-encrypted request", async () => {
    const captured = mockPushEndpoint(201);
    const result = await sendPush(
      { id: "d1", account: "GA", platform: "web", token: makeSubscription() } as never,
      { title: "Payment received", body: "10 XLM" }
    );

    expect(result.success).toBe(true);
    const h = captured.headers!;
    expect(String(h.Authorization)).toMatch(/^vapid t=.+, k=.+/);
    expect(h["Content-Encoding"]).toBe("aes128gcm");
    expect(captured.body!.toString("utf8")).not.toContain("Payment received");
  });

  it.each([404, 410])("prunes the subscription on HTTP %i", async (status) => {
    mockPushEndpoint(status);
    const token = makeSubscription();
    const result = await sendPush(
      { id: "d2", account: "GB", platform: "web", token } as never,
      { title: "t", body: "b" }
    );
    expect(result.success).toBe(false);
    expect(result.pruned).toEqual([token]);
  });

  it("rejects partial VAPID configuration", () => {
    expect(() =>
      loadVapidConfig({ VAPID_PUBLIC_KEY: keys.publicKey } as NodeJS.ProcessEnv)
    ).toThrow(/must all be set/);
  });

  it("treats an all-unset VAPID configuration as disabled", () => {
    expect(loadVapidConfig({} as NodeJS.ProcessEnv)).toBeNull();
  });
});
