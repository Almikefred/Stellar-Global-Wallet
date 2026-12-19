import {
  Account,
  Asset,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  xdr as Xdr,
} from "@stellar/stellar-sdk";
import { AppError } from "../errors/appError";
import {
  AccountSigners,
  mergeSignatures,
  validateUploadedSignatures,
} from "../services/pendingTxs";

describe("Pending multisig signature validation on upload (#414)", () => {
  const sourceKp = Keypair.random();
  const cosignerKp = Keypair.random();
  const unknownKp = Keypair.random();
  const zeroWeightKp = Keypair.random();

  const accountSigners: AccountSigners = {
    lowThreshold: 1,
    mediumThreshold: 2,
    highThreshold: 2,
    signers: [
      { key: sourceKp.publicKey(), weight: 1 },
      { key: cosignerKp.publicKey(), weight: 1 },
      { key: zeroWeightKp.publicKey(), weight: 0 },
    ],
  };

  function buildTx() {
    const sourceAccount = new Account(sourceKp.publicKey(), "100");
    return new TransactionBuilder(sourceAccount, {
      fee: "100",
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(
        Operation.payment({
          destination: cosignerKp.publicKey(),
          asset: Asset.native(),
          amount: "10",
        })
      )
      .setTimeout(60)
      .build();
  }

  it("accepts a transaction with no signatures", () => {
    const tx = buildTx();
    expect(validateUploadedSignatures(tx, accountSigners)).toEqual([]);
  });

  it("accepts valid signatures from known active signers", () => {
    const tx = buildTx();
    tx.sign(sourceKp);
    expect(validateUploadedSignatures(tx, accountSigners)).toEqual([sourceKp.publicKey()]);

    const tx2 = buildTx();
    tx2.sign(cosignerKp);
    const merged = mergeSignatures(tx, tx2);
    expect(validateUploadedSignatures(merged, accountSigners)).toEqual(
      expect.arrayContaining([sourceKp.publicKey(), cosignerKp.publicKey()])
    );
  });

  it("rejects a signature from an unknown signer with UNKNOWN_SIGNER", () => {
    const tx = buildTx();
    tx.sign(unknownKp);

    expect(() => validateUploadedSignatures(tx, accountSigners)).toThrow(AppError);
    try {
      validateUploadedSignatures(tx, accountSigners);
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      expect((err as AppError).code).toBe("UNKNOWN_SIGNER");
      expect((err as AppError).status).toBe(400);
    }
  });

  it("rejects a signature from a zero-weight signer", () => {
    const tx = buildTx();
    tx.sign(zeroWeightKp);

    try {
      validateUploadedSignatures(tx, accountSigners);
      fail("Expected UNKNOWN_SIGNER error");
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      expect((err as AppError).code).toBe("UNKNOWN_SIGNER");
    }
  });

  it("rejects a corrupted signature with a valid signer hint with INVALID_SIGNATURE", () => {
    const tx = buildTx();
    const forgedSig = new Xdr.DecoratedSignature({
      hint: sourceKp.signatureHint(),
      signature: Buffer.alloc(64, 0xab),
    });
    tx.signatures.push(forgedSig);

    try {
      validateUploadedSignatures(tx, accountSigners);
      fail("Expected INVALID_SIGNATURE error");
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      expect((err as AppError).code).toBe("INVALID_SIGNATURE");
      expect((err as AppError).status).toBe(400);
    }
  });
});
