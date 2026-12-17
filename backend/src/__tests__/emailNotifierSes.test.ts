jest.mock("redis", () => ({ createClient: jest.fn() }));
jest.mock("../config", () => ({ config: { REDIS_URL: "redis://localhost:6379" } }));
jest.mock("../db", () => ({ withServiceRole: jest.fn() }));
jest.mock("../services/emailVerification", () => ({ getVerifiedEmail: jest.fn() }));
jest.mock("../services/i18nHelper", () => ({ tNotification: jest.fn() }));

import {
  SesEmailProvider,
  SesSendError,
  resolveSesCredentials,
  signSigV4,
} from "../services/emailNotifier";

const SECRET = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
const creds = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: SECRET };

describe("signSigV4", () => {
  it("produces a SigV4 Authorization header and never leaks the secret", () => {
    const headers = signSigV4({
      method: "POST",
      url: "https://email.us-east-1.amazonaws.com/v2/email/outbound-emails",
      region: "us-east-1",
      service: "ses",
      body: "{}",
      credentials: creds,
      headers: { "content-type": "application/json" },
      now: new Date("2026-01-02T03:04:05.000Z"),
    });
    expect(headers.Authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20260102\/us-east-1\/ses\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/
    );
    expect(headers["x-amz-date"]).toBe("20260102T030405Z");
    for (const value of Object.values(headers)) {
      expect(value).not.toContain(SECRET);
    }
  });

  it("is deterministic for a fixed clock", () => {
    const headers = signSigV4({
      method: "GET",
      url: "https://example.amazonaws.com/",
      region: "us-east-1",
      service: "service",
      body: "",
      credentials: creds,
      now: new Date("2015-08-30T12:36:00.000Z"),
    });
    const again = signSigV4({
      method: "GET",
      url: "https://example.amazonaws.com/",
      region: "us-east-1",
      service: "service",
      body: "",
      credentials: creds,
      now: new Date("2015-08-30T12:36:00.000Z"),
    });
    expect(headers.Authorization).toBe(again.Authorization);
  });

  it("sends a session token as x-amz-security-token, not the secret key", () => {
    const headers = signSigV4({
      method: "POST",
      url: "https://email.eu-west-1.amazonaws.com/v2/email/outbound-emails",
      region: "eu-west-1",
      service: "ses",
      body: "{}",
      credentials: { ...creds, sessionToken: "SESSION" },
    });
    expect(headers["x-amz-security-token"]).toBe("SESSION");
  });
});

describe("SesEmailProvider", () => {
  const message = { to: "a@example.com", subject: "s", text: "t" } as any;

  it("sends a signed request with no secret material in headers", async () => {
    const fetchImpl = jest.fn().mockResolvedValue({ ok: true, text: async () => "" });
    const provider = new SesEmailProvider({
      region: "us-east-1",
      from: "noreply@example.com",
      credentials: creds,
      fetchImpl: fetchImpl as any,
    });
    await provider.send(message);
    const [, init] = fetchImpl.mock.calls[0];
    expect(init.headers.Authorization).toMatch(/^AWS4-HMAC-SHA256 /);
    expect(JSON.stringify(init.headers)).not.toContain(SECRET);
  });

  it("surfaces SES 4xx as a typed SesSendError", async () => {
    const fetchImpl = jest.fn().mockResolvedValue({ ok: false, status: 403, text: async () => "denied" });
    const provider = new SesEmailProvider({
      region: "us-east-1",
      from: "noreply@example.com",
      credentials: creds,
      fetchImpl: fetchImpl as any,
    });
    await expect(provider.send(message)).rejects.toBeInstanceOf(SesSendError);
  });
});

describe("resolveSesCredentials", () => {
  it("prefers the standard AWS provider-chain env vars", () => {
    expect(
      resolveSesCredentials({
        AWS_ACCESS_KEY_ID: "A",
        AWS_SECRET_ACCESS_KEY: "S",
        AWS_SESSION_TOKEN: "T",
        AWS_SES_ACCESS_KEY_ID: "legacy",
      } as any)
    ).toEqual({ accessKeyId: "A", secretAccessKey: "S", sessionToken: "T" });
  });
});
