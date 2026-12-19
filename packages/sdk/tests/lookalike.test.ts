import { test } from "node:test";
import assert from "node:assert/strict";

import {
  detectLookalike,
  precheckDestination,
  normalizeConfusables,
  hasConfusables,
  isConfusableLookalike,
} from "../src/security/index.js";

const REAL_CONTACT = "GABCD111111111111111111111111111111111111111111WXYZ";
// Crafted to share REAL_CONTACT's first 4 and last 4 characters but differ
// in the middle — the classic address-poisoning pattern.
const CRAFTED_LOOKALIKE = "GABCD222222222222222222222222222222222222222222WXYZ";
const UNRELATED = "GQRST999999999999999999999999999999999999999999LMNO";

test("detectLookalike flags a crafted lookalike against a known address", () => {
  const match = detectLookalike(CRAFTED_LOOKALIKE, [REAL_CONTACT]);
  assert.deepEqual(match, { address: CRAFTED_LOOKALIKE, matchedAgainst: REAL_CONTACT });
});

test("detectLookalike does not flag an exact match", () => {
  assert.equal(detectLookalike(REAL_CONTACT, [REAL_CONTACT]), null);
});

test("detectLookalike does not flag an unrelated address", () => {
  assert.equal(detectLookalike(UNRELATED, [REAL_CONTACT]), null);
});

test("detectLookalike returns null with no known addresses", () => {
  assert.equal(detectLookalike(CRAFTED_LOOKALIKE, []), null);
});

test("precheckDestination checks both contacts and recent counterparties", () => {
  const viaContact = precheckDestination(CRAFTED_LOOKALIKE, [REAL_CONTACT], []);
  assert.deepEqual(viaContact, { address: CRAFTED_LOOKALIKE, matchedAgainst: REAL_CONTACT });

  const viaRecent = precheckDestination(CRAFTED_LOOKALIKE, [], [REAL_CONTACT]);
  assert.deepEqual(viaRecent, { address: CRAFTED_LOOKALIKE, matchedAgainst: REAL_CONTACT });

  assert.equal(precheckDestination(UNRELATED, [REAL_CONTACT], [REAL_CONTACT]), null);
});

test("normalizeConfusables maps Cyrillic and Greek homoglyphs to ASCII", () => {
  // Cyrillic С (U+0421) and Greek Α (U+0391)
  assert.equal(normalizeConfusables("USD\u0421"), "USDC");
  assert.equal(normalizeConfusables("\u0391BC"), "ABC");
});

test("hasConfusables detects Cyrillic and Greek lookalikes", () => {
  assert.equal(hasConfusables("USD\u0421"), true);
  assert.equal(hasConfusables("\u0391BC"), true);
  assert.equal(hasConfusables("USDC"), false);
});

test("isConfusableLookalike flags Cyrillic 'USDС' against 'USDC'", () => {
  assert.equal(isConfusableLookalike("USD\u0421", "USDC"), true);
  assert.equal(isConfusableLookalike("USDC", "USDC"), false);
  assert.equal(isConfusableLookalike("EURC", "USDC"), false);
});

test("isConfusableLookalike flags Greek lookalike domains", () => {
  // Greek omicron (U+03BF) in place of ASCII 'o'
  assert.equal(isConfusableLookalike("stellar\u03BFrgs", "stellarorgs"), true);
});
