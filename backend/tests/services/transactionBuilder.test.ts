/**
 * Unit tests for the pure Stellar transaction builders (#384). Everything
 * here is offline: accounts are constructed locally, no Horizon calls.
 */
import * as StellarSdk from "@stellar/stellar-sdk";
import { config } from "../../src/config";
import {
  accountRequiresMemo,
  baseAccountId,
  buildPathPaymentStrictReceiveTransaction,
  buildPathPaymentStrictSendTransaction,
  buildPaymentTransaction,
  buildTransaction,
  buildTrustlineTransaction,
  parseAsset,
  parsePathAssets,
} from "../../src/services/transactionBuilder";
import { BUILD_TIMEOUT_SECONDS } from "../../src/services/transactionEnvelope";

const SOURCE = StellarSdk.Keypair.random().publicKey();
const DEST = StellarSdk.Keypair.random().publicKey();
const ISSUER = StellarSdk.Keypair.random().publicKey();

function account(seq = "100"): StellarSdk.Horizon.AccountResponse {
  return new StellarSdk.Account(SOURCE, seq) as unknown as StellarSdk.Horizon.AccountResponse;
}

const USDC = new StellarSdk.Asset("USDC", ISSUER);

describe("parseAsset", () => {
  it("treats empty and XLM (any case) as native", () => {
    expect(parseAsset().isNative()).toBe(true);
    expect(parseAsset("xlm").isNative()).toBe(true);
  });

  it("parses CODE:ISSUER", () => {
    const a = parseAsset(`USDC:${ISSUER}`);
    expect(a.getCode()).toBe("USDC");
    expect(a.getIssuer()).toBe(ISSUER);
  });

  it.each([
    ["USDC", "Invalid asset format"],
    [`USDC:${ISSUER}:x`, "Invalid asset format"],
    [`TOOLONGASSETCODE:${ISSUER}`, "Invalid asset code"],
    [`US-D:${ISSUER}`, "Invalid asset code"],
    ["USDC:GNOTANADDRESS", "Invalid asset issuer"],
  ])("rejects %s", (input, msg) => {
    expect(() => parseAsset(input)).toThrow(msg);
  });

  it("parsePathAssets maps each entry and fails on any bad one", () => {
    expect(parsePathAssets(["XLM", `USDC:${ISSUER}`]).map((a) => a.getCode())).toEqual(["XLM", "USDC"]);
    expect(() => parsePathAssets(["XLM", "bad"])).toThrow();
  });
});

describe("baseAccountId", () => {
  it("returns G addresses unchanged", () => {
    expect(baseAccountId(DEST)).toBe(DEST);
  });

  it("unwraps muxed M addresses to their base account", () => {
    const muxed = new StellarSdk.MuxedAccount(new StellarSdk.Account(DEST, "0"), "42").accountId();
    expect(muxed.startsWith("M")).toBe(true);
    expect(baseAccountId(muxed)).toBe(DEST);
  });
});

describe("accountRequiresMemo (SEP-29)", () => {
  it("is true only for config.memo_required = MQ==", () => {
    expect(accountRequiresMemo({ data_dict: { "config.memo_required": "MQ==" } } as never)).toBe(true);
    expect(accountRequiresMemo({ data_dict: { "config.memo_required": "MA==" } } as never)).toBe(false);
    expect(accountRequiresMemo({} as never)).toBe(false);
  });
});

function expectEnvelope(tx: StellarSdk.Transaction, ops: number) {
  expect(tx.source).toBe(SOURCE);
  expect(tx.sequence).toBe("101");
  expect(tx.fee).toBe(String(Number(StellarSdk.BASE_FEE) * ops));
  expect(tx.networkPassphrase).toBe(config.NETWORK_PASSPHRASE);
  expect(tx.signatures).toHaveLength(0);
  const { minTime, maxTime } = tx.timeBounds!;
  expect(Number(minTime)).toBe(0);
  const now = Math.floor(Date.now() / 1000);
  expect(Number(maxTime)).toBeGreaterThan(now);
  expect(Number(maxTime)).toBeLessThanOrEqual(now + BUILD_TIMEOUT_SECONDS + 1);
}

describe("buildPaymentTransaction", () => {
  it("builds a native payment", () => {
    const tx = buildPaymentTransaction(account(), DEST, "12.5");
    expectEnvelope(tx, 1);
    const op = tx.operations[0] as StellarSdk.Operation.Payment;
    expect(op).toMatchObject({ type: "payment", destination: DEST, amount: "12.5000000" });
    expect(op.asset.isNative()).toBe(true);
    expect(tx.memo.type).toBe("none");
  });

  it("supports credit assets, muxed destinations and text memos", () => {
    const muxed = new StellarSdk.MuxedAccount(new StellarSdk.Account(DEST, "0"), "7").accountId();
    const tx = buildPaymentTransaction(account(), muxed, "1", `USDC:${ISSUER}`, "invoice 9");
    const op = tx.operations[0] as StellarSdk.Operation.Payment;
    expect(op.destination).toBe(DEST);
    expect(op.asset.getCode()).toBe("USDC");
    expect(tx.memo.value?.toString()).toBe("invoice 9");
  });

  it("round-trips through XDR", () => {
    const tx = buildPaymentTransaction(account(), DEST, "3");
    const back = new StellarSdk.Transaction(tx.toXDR(), config.NETWORK_PASSPHRASE);
    expect(back.hash().equals(tx.hash())).toBe(true);
  });

  it("rejects invalid amounts and assets", () => {
    expect(() => buildPaymentTransaction(account(), DEST, "-1")).toThrow();
    expect(() => buildPaymentTransaction(account(), DEST, "1", "BAD")).toThrow("Invalid asset format");
  });

  it("rejects memos longer than 28 bytes", () => {
    expect(() => buildPaymentTransaction(account(), DEST, "1", undefined, "x".repeat(29))).toThrow();
  });
});

describe("path payments", () => {
  it("builds strict-send with path and destMin", () => {
    const tx = buildPathPaymentStrictSendTransaction(
      account(), StellarSdk.Asset.native(), "100", DEST, USDC, "9.5", [USDC], "swap"
    );
    expectEnvelope(tx, 1);
    const op = tx.operations[0] as StellarSdk.Operation.PathPaymentStrictSend;
    expect(op).toMatchObject({ type: "pathPaymentStrictSend", sendAmount: "100.0000000", destMin: "9.5000000", destination: DEST });
    expect(op.path).toHaveLength(1);
    expect(tx.memo.value?.toString()).toBe("swap");
  });

  it("builds strict-receive with sendMax and destAmount", () => {
    const tx = buildPathPaymentStrictReceiveTransaction(
      account(), StellarSdk.Asset.native(), "20", DEST, USDC, "2"
    );
    const op = tx.operations[0] as StellarSdk.Operation.PathPaymentStrictReceive;
    expect(op).toMatchObject({ type: "pathPaymentStrictReceive", sendMax: "20.0000000", destAmount: "2.0000000" });
    expect(op.path).toEqual([]);
  });
});

describe("buildTrustlineTransaction", () => {
  it("defaults to the maximum limit", () => {
    const tx = buildTrustlineTransaction(account(), { code: "USDC", issuer: ISSUER });
    expectEnvelope(tx, 1);
    const op = tx.operations[0] as StellarSdk.Operation.ChangeTrust;
    expect(op.type).toBe("changeTrust");
    expect(op.limit).toBe("922337203685.4775807");
  });

  it("honours an explicit limit, including 0 (remove trustline)", () => {
    const tx = buildTrustlineTransaction(account(), { code: "USDC", issuer: ISSUER }, "0");
    expect((tx.operations[0] as StellarSdk.Operation.ChangeTrust).limit).toBe("0.0000000");
  });

  it.each([
    [{ code: "XLM", issuer: ISSUER }, "Invalid trustline asset code"],
    [{ code: "", issuer: ISSUER }, "Invalid trustline asset code"],
    [{ code: "USDC", issuer: "nope" }, "Invalid trustline asset issuer"],
  ])("rejects %o", (asset, msg) => {
    expect(() => buildTrustlineTransaction(account(), asset)).toThrow(msg);
  });
});

describe("buildTransaction", () => {
  it("adds every operation in order, with a custom timeout", () => {
    const ops = [
      StellarSdk.Operation.payment({ destination: DEST, asset: StellarSdk.Asset.native(), amount: "1" }),
      StellarSdk.Operation.manageData({ name: "k", value: "v" }),
    ];
    const tx = buildTransaction(account(), ops, "m", 60);
    expect(tx.operations.map((o) => o.type)).toEqual(["payment", "manageData"]);
    expect(tx.fee).toBe(String(Number(StellarSdk.BASE_FEE) * 2));
    expect(Number(tx.timeBounds!.maxTime)).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 61);
  });

  it("refuses to build with no operations", () => {
    expect(() => buildTransaction(account(), [])).toThrow();
  });
});
