import { test } from "node:test";
import assert from "node:assert/strict";
import { Asset } from "@stellar/stellar-sdk";

import {
  isTokenId,
  sacTokenId,
  formatTokenAmount,
  parseTokenAmount,
  normalizeTokenAmount,
  createTokenReader,
} from "../src/token/index.js";

const TESTNET = "Test SDF Network ; September 2015";
const USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";

test("sacTokenId matches the stellar-sdk SAC derivation", () => {
  assert.equal(sacTokenId("USDC", USDC_ISSUER, TESTNET), new Asset("USDC", USDC_ISSUER).contractId(TESTNET));
  assert.equal(sacTokenId("XLM", null, TESTNET), Asset.native().contractId(TESTNET));
});

test("different assets never share a token id (no code-based aliasing)", () => {
  assert.notEqual(sacTokenId("USDC", USDC_ISSUER, TESTNET), sacTokenId("XLM", null, TESTNET));
});

test("isTokenId accepts contract ids only", () => {
  assert.ok(isTokenId(sacTokenId("XLM", null, TESTNET)));
  assert.ok(!isTokenId(USDC_ISSUER));
  assert.ok(!isTokenId("XLM"));
});

test("formatTokenAmount normalises balances with token decimals", () => {
  assert.equal(formatTokenAmount(1234567n, 7), "0.1234567");
  assert.equal(formatTokenAmount(10000000n, 7), "1");
  assert.equal(formatTokenAmount(1500000n, 6), "1.5");
  assert.equal(formatTokenAmount(0n, 7), "0");
  assert.equal(formatTokenAmount(-2500000n, 6), "-2.5");
  assert.equal(formatTokenAmount(42n, 0), "42");
});

test("parseTokenAmount and normalizeTokenAmount round-trip decimals", () => {
  assert.equal(parseTokenAmount("1.5", 6), 1500000n);
  assert.equal(parseTokenAmount("0.1234567", 7), 1234567n);
  assert.equal(parseTokenAmount("42", 0), 42n);
  assert.equal(normalizeTokenAmount("1.5000000", 7), "1.5");
  assert.equal(normalizeTokenAmount("0.0000001", 7), "0.0000001");
});

test("createTokenReader caches metadata and balance reads", async () => {
  let calls = 0;
  const reader = createTokenReader({
    simulate: async () => {
      calls += 1;
      return { decimals: 7, name: "Stellar", balance: 1234567n };
    },
  });

  const first = await reader.getBalance("CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM");
  const second = await reader.getBalance("CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM");
  assert.equal(first, "0.1234567");
  assert.equal(second, "0.1234567");
  assert.equal(calls, 1);
});
