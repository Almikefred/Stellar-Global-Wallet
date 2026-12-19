import fs from "fs";
import path from "path";
import { Keypair } from "@stellar/stellar-sdk";

export interface DeploymentManifest {
  network: string;
  rpcUrl: string;
  networkPassphrase: string;
  contracts: {
    globeWallet: string;
    tokenWrapper: string;
  };
  wasmHashes: {
    globeWallet: string;
    tokenWrapper: string;
  };
  deployedAt: string;
  gitSha: string;
  /** Ledger sequence at deploy time; used to detect testnet resets (issue #285). */
  ledgerSequence?: number;
}

export interface SignedManifest<T = DeploymentManifest> {
  manifest: T;
  /** Stellar public key (G...) of the key that produced `signature`. */
  publicKey: string;
  /** Base64 ed25519 signature over `canonicalJson(manifest)`. */
  signature: string;
}

export class ManifestVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ManifestVerificationError";
  }
}

/**
 * Deterministic JSON: object keys sorted recursively, no whitespace, so the
 * signer and verifier hash the same bytes regardless of key order (issue #417).
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v === undefined ? null : v)).join(",")}]`;
  }
  const entries = Object.keys(value as Record<string, unknown>)
    .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`);
  return `{${entries.join(",")}}`;
}

/** Type guard for the signed manifest envelope shape. */
export function isSignedManifest<T = DeploymentManifest>(value: unknown): value is SignedManifest<T> {
  if (!value || typeof value !== "object") {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    "manifest" in candidate &&
    candidate.manifest !== undefined &&
    candidate.manifest !== null &&
    typeof candidate.publicKey === "string" &&
    candidate.publicKey.trim().length > 0 &&
    typeof candidate.signature === "string" &&
    candidate.signature.trim().length > 0
  );
}

/** Sign a deployment manifest with an ed25519 Stellar secret key (issue #417). */
export function signManifest<T>(manifest: T, secretKey: string): SignedManifest<T> {
  const keypair = Keypair.fromSecret(secretKey);
  const signature = keypair.sign(Buffer.from(canonicalJson(manifest), "utf8"));
  return {
    manifest,
    publicKey: keypair.publicKey(),
    signature: Buffer.from(signature).toString("base64"),
  };
}

/**
 * Verify a signed manifest against pinned trusted public keys (issue #417).
 * Fails closed: throws `ManifestVerificationError` if no keys are pinned,
 * the manifest is unsigned, the signing key is untrusted, or the signature
 * does not verify against `canonicalJson(manifest)`.
 */
export function verifySignedManifest<T = DeploymentManifest>(
  signed: unknown,
  trustedPublicKeys: readonly string[],
): T {
  if (trustedPublicKeys.length === 0) {
    throw new ManifestVerificationError("no trusted manifest keys are pinned");
  }
  if (!isSignedManifest<T>(signed)) {
    throw new ManifestVerificationError("manifest is not signed");
  }
  if (!trustedPublicKeys.includes(signed.publicKey)) {
    throw new ManifestVerificationError("manifest signed by an untrusted key");
  }
  let valid = false;
  try {
    valid = Keypair.fromPublicKey(signed.publicKey).verify(
      Buffer.from(canonicalJson(signed.manifest), "utf8"),
      Buffer.from(signed.signature, "base64"),
    );
  } catch {
    valid = false;
  }
  if (!valid) {
    throw new ManifestVerificationError("manifest signature is invalid");
  }
  return signed.manifest;
}

/**
 * Reads pinned manifest signing public keys from `MANIFEST_TRUSTED_PUBLIC_KEYS`
 * (comma-separated Stellar G-addresses).
 */
export function getTrustedManifestKeys(): string[] {
  const raw = process.env.MANIFEST_TRUSTED_PUBLIC_KEYS ?? "";
  return raw
    .split(",")
    .map((k) => k.trim())
    .filter((k) => k.length > 0);
}

export interface LoadManifestOptions {
  /** Override pinned public keys (defaults to `MANIFEST_TRUSTED_PUBLIC_KEYS`). */
  trustedPublicKeys?: readonly string[];
  /**
   * When true (or when trusted keys are configured / `MANIFEST_REQUIRE_SIGNATURE=true`),
   * unsigned or invalidly signed manifests are rejected with `ManifestVerificationError`.
   */
  requireSignature?: boolean;
}

/**
 * Loads the deployment manifest for a specified network (issue #84, #417).
 * Checks multiple relative paths to ensure reliability across dev, test, and container environments.
 * When signature verification is required or trusted keys are configured, fails closed
 * by throwing `ManifestVerificationError` on unsigned or tampered manifests.
 */
export function loadDeploymentManifest(
  network = "testnet",
  options: LoadManifestOptions = {},
): DeploymentManifest | null {
  const trustedKeys = options.trustedPublicKeys ?? getTrustedManifestKeys();
  const requireSignature =
    options.requireSignature ??
    (process.env.MANIFEST_REQUIRE_SIGNATURE === "true" || trustedKeys.length > 0);

  const possiblePaths = [
    path.resolve(__dirname, `../../../../contract/deployments/${network}.json`),
    path.resolve(__dirname, `../../../contract/deployments/${network}.json`),
    path.resolve(process.cwd(), `contract/deployments/${network}.json`),
    path.resolve(process.cwd(), `../contract/deployments/${network}.json`),
  ];

  for (const manifestPath of possiblePaths) {
    if (!fs.existsSync(manifestPath)) {
      continue;
    }

    let parsed: unknown;
    try {
      const raw = fs.readFileSync(manifestPath, "utf-8");
      parsed = JSON.parse(raw);
    } catch (err) {
      if (requireSignature) {
        throw new ManifestVerificationError(
          `failed to parse deployment manifest at ${manifestPath}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      continue;
    }

    if (requireSignature) {
      return verifySignedManifest<DeploymentManifest>(parsed, trustedKeys);
    }

    if (isSignedManifest<DeploymentManifest>(parsed)) {
      return parsed.manifest;
    }

    return parsed as DeploymentManifest;
  }

  return null;
}

/**
 * Strictly loads and verifies a signed deployment manifest (issue #417).
 * Always fails closed: throws `ManifestVerificationError` if the manifest is
 * missing, unsigned, untrusted, or has an invalid signature.
 */
export function loadVerifiedDeploymentManifest(
  network = "testnet",
  trustedPublicKeys: readonly string[] = getTrustedManifestKeys(),
): DeploymentManifest {
  const manifest = loadDeploymentManifest(network, {
    trustedPublicKeys,
    requireSignature: true,
  });
  if (!manifest) {
    throw new ManifestVerificationError(`deployment manifest not found for network "${network}"`);
  }
  return manifest;
}

/**
 * Resolves the on-disk path of a network's deployment manifest, or null if
 * none of the candidate locations exist (issue #285).
 */
export function resolveDeploymentManifestPath(network = "testnet"): string | null {
  const possiblePaths = [
    path.resolve(__dirname, `../../../../contract/deployments/${network}.json`),
    path.resolve(__dirname, `../../../contract/deployments/${network}.json`),
    path.resolve(process.cwd(), `contract/deployments/${network}.json`),
    path.resolve(process.cwd(), `../contract/deployments/${network}.json`),
  ];

  for (const manifestPath of possiblePaths) {
    try {
      if (fs.existsSync(manifestPath)) {
        return manifestPath;
      }
    } catch {
      // Continue search on error
    }
  }

  return null;
}

export interface ResetDetectionInput {
  /** Ledger sequence recorded in the manifest at deploy time. */
  manifestLedgerSequence?: number;
  /** Current ledger sequence reported by the RPC. */
  currentLedgerSequence: number;
  /** Whether the manifest's globeWallet contract still exists on-chain. */
  contractExists: boolean;
}

export interface ResetDetectionResult {
  reset: boolean;
  reasons: string[];
}

/**
 * Detects a testnet reset by comparing the manifest against live chain state
 * (issue #285). A reset is signalled when the ledger sequence has dropped below
 * the deploy-time sequence, or when the deployed contract is missing on-chain.
 */
export function detectTestnetReset(input: ResetDetectionInput): ResetDetectionResult {
  const reasons: string[] = [];

  if (!input.contractExists) {
    reasons.push("contract_missing");
  }

  if (
    typeof input.manifestLedgerSequence === "number" &&
    input.currentLedgerSequence < input.manifestLedgerSequence
  ) {
    reasons.push("ledger_sequence_drop");
  }

  return { reset: reasons.length > 0, reasons };
}

/**
 * Persists an updated deployment manifest after a redeploy/reseed (issue #285).
 * Writes atomically to the resolved manifest path so clients pick up the new
 * contract IDs on their next read.
 */
export function writeDeploymentManifest(
  manifest: DeploymentManifest,
  network = manifest.network,
): boolean {
  const manifestPath = resolveDeploymentManifestPath(network);
  if (!manifestPath) {
    return false;
  }

  const tmpPath = `${manifestPath}.tmp`;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf-8");
    fs.renameSync(tmpPath, manifestPath);
    return true;
  } catch {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // Best-effort cleanup
    }
    return false;
  }
}
