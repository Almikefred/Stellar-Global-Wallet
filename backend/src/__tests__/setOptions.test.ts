import { Keypair } from "@stellar/stellar-sdk";
import { LockoutError } from "../errors/appError";
import { MAX_WEIGHT, isValidWeight, simulateSetOptions } from "../services/setOptions";

describe("setOptions lockout prevention (#415)", () => {
  const masterKey = Keypair.random().publicKey();
  const cosignerA = Keypair.random().publicKey();
  const cosignerB = Keypair.random().publicKey();

  function makeAccount(
    signers: Array<{ key: string; weight: number; type?: string }>,
    thresholds = { low_threshold: 1, med_threshold: 2, high_threshold: 3 }
  ) {
    return {
      account_id: masterKey,
      signers: signers.map((s) => ({
        key: s.key,
        weight: s.weight,
        type: s.type ?? "ed25519_public_key",
      })),
      thresholds,
    } as Parameters<typeof simulateSetOptions>[0];
  }

  it("rejects configurations where sum of weights < high threshold", () => {
    const account = makeAccount(
      [
        { key: masterKey, weight: 1 },
        { key: cosignerA, weight: 1 },
      ],
      { low_threshold: 1, med_threshold: 1, high_threshold: 2 }
    );

    expect(() =>
      simulateSetOptions(account, {
        sourcePublicKey: masterKey,
        highThreshold: 3,
      })
    ).toThrow(LockoutError);
  });

  it("rejects removing a signer when remaining weight drops below high threshold", () => {
    const account = makeAccount(
      [
        { key: masterKey, weight: 1 },
        { key: cosignerA, weight: 1 },
        { key: cosignerB, weight: 1 },
      ],
      { low_threshold: 1, med_threshold: 2, high_threshold: 3 }
    );

    expect(() =>
      simulateSetOptions(account, {
        sourcePublicKey: masterKey,
        removeSigners: [cosignerB],
      })
    ).toThrow(LockoutError);
  });

  it("rejects setting master weight to zero when there are no other signers", () => {
    const account = makeAccount([{ key: masterKey, weight: 1 }], {
      low_threshold: 0,
      med_threshold: 0,
      high_threshold: 0,
    });

    expect(() =>
      simulateSetOptions(account, {
        sourcePublicKey: masterKey,
        masterWeight: 0,
      })
    ).toThrow(LockoutError);
  });

  it("rejects removing the last remaining co-signer when master weight is zero", () => {
    const account = makeAccount(
      [
        { key: masterKey, weight: 0 },
        { key: cosignerA, weight: 2 },
      ],
      { low_threshold: 1, med_threshold: 1, high_threshold: 2 }
    );

    expect(() =>
      simulateSetOptions(account, {
        sourcePublicKey: masterKey,
        removeSigners: [cosignerA],
      })
    ).toThrow(LockoutError);
  });

  it("allows setting master weight to zero when other signers satisfy thresholds, with a warning", () => {
    const account = makeAccount(
      [
        { key: masterKey, weight: 1 },
        { key: cosignerA, weight: 2 },
        { key: cosignerB, weight: 2 },
      ],
      { low_threshold: 1, med_threshold: 2, high_threshold: 3 }
    );

    const result = simulateSetOptions(account, {
      sourcePublicKey: masterKey,
      masterWeight: 0,
    });

    expect(result.signers).toHaveLength(2);
    expect(result.thresholds.high).toBe(3);
    expect(result.warnings.some((w) => w.includes("master key will have no weight"))).toBe(true);
  });

  it("ignores attempts to remove the master key via removeSigners", () => {
    const account = makeAccount([{ key: masterKey, weight: 2 }], {
      low_threshold: 1,
      med_threshold: 2,
      high_threshold: 2,
    });

    const result = simulateSetOptions(account, {
      sourcePublicKey: masterKey,
      removeSigners: [masterKey],
    });

    expect(result.signers).toEqual([{ key: masterKey, weight: 2 }]);
  });

  it("validates single-byte signer weights", () => {
    expect(isValidWeight(0)).toBe(true);
    expect(isValidWeight(MAX_WEIGHT)).toBe(true);
    expect(isValidWeight(-1)).toBe(false);
    expect(isValidWeight(256)).toBe(false);
    expect(isValidWeight(1.5)).toBe(false);
    expect(isValidWeight(NaN)).toBe(false);
    expect(isValidWeight("1")).toBe(false);
  });
});
