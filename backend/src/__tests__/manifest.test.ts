import fs from "fs";
import os from "os";
import path from "path";
import { Keypair } from "@stellar/stellar-sdk";
import {
  DeploymentManifest,
  ManifestVerificationError,
  canonicalJson,
  isSignedManifest,
  loadDeploymentManifest,
  loadVerifiedDeploymentManifest,
  signManifest,
  verifySignedManifest,
} from "../services/manifest";

const SAMPLE_MANIFEST: DeploymentManifest = {
  network: "testnet",
  rpcUrl: "https://soroban-testnet.stellar.org",
  networkPassphrase: "Test SDF Network ; September 2015",
  contracts: {
    globeWallet: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4",
    tokenWrapper: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM",
  },
  wasmHashes: {
    globeWallet: "0123456789abcdef",
    tokenWrapper: "fedcba9876543210",
  },
  deployedAt: "2026-01-01T00:00:00.000Z",
  gitSha: "3603cc0",
  ledgerSequence: 123456,
};

describe("Manifest signature verification (#417)", () => {
  const releaseKey = Keypair.random();
  const rotatedKey = Keypair.random();
  const untrustedKey = Keypair.random();

  it("produces deterministic canonical JSON regardless of object key order", () => {
    const a = { b: 2, a: 1, nested: { z: true, y: [1, { d: 4, c: 3 }] } };
    const b = { nested: { y: [1, { c: 3, d: 4 }], z: true }, a: 1, b: 2 };
    expect(canonicalJson(a)).toBe(canonicalJson(b));
  });

  it("verifies a validly signed manifest against pinned keys", () => {
    const signed = signManifest(SAMPLE_MANIFEST, releaseKey.secret());
    expect(isSignedManifest(signed)).toBe(true);

    const verified = verifySignedManifest(signed, [releaseKey.publicKey()]);
    expect(verified).toEqual(SAMPLE_MANIFEST);
  });

  it("supports key rotation with multiple pinned public keys", () => {
    const signed = signManifest(SAMPLE_MANIFEST, rotatedKey.secret());
    const verified = verifySignedManifest(signed, [
      releaseKey.publicKey(),
      rotatedKey.publicKey(),
    ]);
    expect(verified).toEqual(SAMPLE_MANIFEST);
  });

  it("rejects unsigned manifests (fail closed)", () => {
    expect(() =>
      verifySignedManifest(SAMPLE_MANIFEST, [releaseKey.publicKey()])
    ).toThrow(ManifestVerificationError);

    expect(() =>
      verifySignedManifest(
        { manifest: SAMPLE_MANIFEST, publicKey: releaseKey.publicKey(), signature: "" },
        [releaseKey.publicKey()]
      )
    ).toThrow(ManifestVerificationError);
  });

  it("rejects manifests when no trusted keys are pinned", () => {
    const signed = signManifest(SAMPLE_MANIFEST, releaseKey.secret());
    expect(() => verifySignedManifest(signed, [])).toThrow(
      "no trusted manifest keys are pinned"
    );
  });

  it("rejects manifests signed by an untrusted key", () => {
    const signed = signManifest(SAMPLE_MANIFEST, untrustedKey.secret());
    expect(() => verifySignedManifest(signed, [releaseKey.publicKey()])).toThrow(
      "manifest signed by an untrusted key"
    );
  });

  it("rejects tampered manifests", () => {
    const signed = signManifest(SAMPLE_MANIFEST, releaseKey.secret());
    const tampered = {
      ...signed,
      manifest: {
        ...signed.manifest,
        contracts: {
          ...signed.manifest.contracts,
          globeWallet: "CBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB2",
        },
      },
    };
    expect(() => verifySignedManifest(tampered, [releaseKey.publicKey()])).toThrow(
      "manifest signature is invalid"
    );
  });

  it("rejects unsigned on-disk manifests when requireSignature is enabled", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "manifest-test-"));
    const deploymentsDir = path.join(tmpDir, "contract", "deployments");
    fs.mkdirSync(deploymentsDir, { recursive: true });
    const manifestFile = path.join(deploymentsDir, "customnet.json");
    fs.writeFileSync(manifestFile, JSON.stringify(SAMPLE_MANIFEST), "utf-8");

    const cwdSpy = jest.spyOn(process, "cwd").mockReturnValue(tmpDir);
    try {
      expect(() =>
        loadDeploymentManifest("customnet", {
          trustedPublicKeys: [releaseKey.publicKey()],
          requireSignature: true,
        })
      ).toThrow(ManifestVerificationError);

      expect(() =>
        loadVerifiedDeploymentManifest("customnet", [releaseKey.publicKey()])
      ).toThrow(ManifestVerificationError);

      const signed = signManifest(SAMPLE_MANIFEST, releaseKey.secret());
      fs.writeFileSync(manifestFile, JSON.stringify(signed), "utf-8");

      const loaded = loadVerifiedDeploymentManifest("customnet", [releaseKey.publicKey()]);
      expect(loaded).toEqual(SAMPLE_MANIFEST);
    } finally {
      cwdSpy.mockRestore();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
