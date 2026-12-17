import * as StellarSdk from "@stellar/stellar-sdk";
import { config } from "../../config";
import { AppError, ValidationError } from "../../errors/appError";
import { SorobanService, ContractCallResult, PreparedInvocation } from "../soroban";
import {
  SorobanContractError,
  SorobanNotConfiguredError,
  SorobanSimulationError,
  SorobanTransactionError,
} from "../sorobanErrors";
import type { SubmitSignedPending, SubmitSignedResult } from "../transactionEnvelope";
import { deriveSacContractId } from "./sacVerification";
import { getDefaultWasmUploadChecker, WasmUploadChecker } from "./wasmRegistry";
import { describeGlobeWalletError, extractContractErrorCode, getGlobeWalletApiCode } from "./globeWalletErrors";
import type {
  AssetInfo,
  AllowedTokenInfo,
  RecoveryConfigView,
  RecoveryProposalView,
  RecoveryState,
  SpendAllowance,
} from "@stellar-global-wallet/types";

// Re-exported for backward compatibility — this used to be declared locally
// here. The canonical definition now lives in packages/types (issue #107)
// so it can be shared with future SDK/client packages.
export type { AssetInfo, AllowedTokenInfo, RecoveryConfigView, RecoveryProposalView, RecoveryState, SpendAllowance };

/** Average ledger close time used for ETA estimates (same figure as getPendingUpgrade). */
const SECONDS_PER_LEDGER = 5;

/** Raw `scValToNative` shape of the contract's `RecoveryConfig`. */
interface RawRecoveryConfig {
  threshold: number;
  delay_in_ledgers: number;
}

/** Raw `scValToNative` shape of the contract's `RecoveryProposal`. */
interface RawRecoveryProposal {
  new_admin: string;
  approvals: string[];
  ready_at?: number | null;
}

/** Raw `scValToNative` shape of the contract's `SpendAllowance` (#50, #177). */
export interface RawSpendAllowance {
  limit: bigint | number | string;
  spent: bigint | number | string;
  remaining: bigint | number | string;
  window_start: bigint | number | string;
  window_resets_at: bigint | number | string;
  /** Absent on contracts deployed before #177; 0 when nothing is counted. */
  next_refill_at?: bigint | number | string;
}

/** Simulation-only source for reads with no natural caller; never needs to exist on-chain. */
function readOnlySource(): string {
  return StellarSdk.Keypair.random().publicKey();
}

function unixSecondsToIso(value: bigint | number | string): string {
  return new Date(Number(value) * 1000).toISOString();
}

/**
 * Adds quorum and timelock fields to a raw proposal. `latestLedger` is null
 * when RPC couldn't report it; the ETA fields are then null too, but the
 * on-chain facts (approvals, readyAtLedger) are still returned.
 */
export function deriveRecoveryProposal(
  raw: RawRecoveryProposal,
  config: RecoveryConfigView | null,
  latestLedger: number | null,
  now: number = Date.now()
): RecoveryProposalView {
  const approvals = raw.approvals ?? [];
  const threshold = config?.threshold ?? null;
  const readyAtLedger = raw.ready_at ?? null;
  const ledgersRemaining =
    readyAtLedger !== null && latestLedger !== null ? Math.max(0, readyAtLedger - latestLedger) : null;
  return {
    newAdmin: raw.new_admin,
    approvals,
    approvalsCount: approvals.length,
    threshold,
    approvalsRemaining: threshold !== null ? Math.max(0, threshold - approvals.length) : null,
    quorumReached: threshold !== null && approvals.length >= threshold,
    readyAtLedger,
    latestLedger,
    ledgersRemaining,
    executableAt:
      ledgersRemaining !== null ? new Date(now + ledgersRemaining * SECONDS_PER_LEDGER * 1000).toISOString() : null,
    executable: readyAtLedger !== null && latestLedger !== null && latestLedger >= readyAtLedger,
  };
}

/** Converts the contract's i128/u64 view into the API's string-amount shape. */
export function toSpendAllowance(assetCode: string, raw: RawSpendAllowance): SpendAllowance {
  const limit = BigInt(raw.limit);
  const unlimited = limit === 0n;
  return {
    assetCode,
    unlimited,
    limit: limit.toString(),
    spent: BigInt(raw.spent).toString(),
    remaining: unlimited ? null : BigInt(raw.remaining).toString(),
    windowStartsAt: unixSecondsToIso(raw.window_start),
    windowResetsAt: unixSecondsToIso(raw.window_resets_at),
    nextRefillAt:
      raw.next_refill_at === undefined || BigInt(raw.next_refill_at) === 0n
        ? null
        : unixSecondsToIso(raw.next_refill_at),
  };
}

function requireContractId(override?: string): string {
  const id = override ?? config.GLOBE_WALLET_CONTRACT_ID;
  if (!id) {
    throw new SorobanNotConfiguredError();
  }
  return id;
}

/** Re-throws Soroban errors with contract-specific error codes translated to readable names. */
function withWalletErrorTranslation<T>(promise: Promise<T>): Promise<T> {
  return promise.catch((err: unknown) => {
    if (err instanceof SorobanSimulationError) {
      throw new SorobanSimulationError(describeGlobeWalletError(err.raw ?? err.message), err.raw);
    }
    if (err instanceof SorobanTransactionError) {
      throw new SorobanTransactionError(describeGlobeWalletError(err.message), err.hash);
    }
    throw err;
  });
}

/**
 * Re-throws a simulation failure caused by a known `WalletError` as a
 * {@link SorobanContractError} carrying the stable API code (e.g.
 * SPEND_LIMIT_EXCEEDED), so clients can branch on `error.code`. Anything else
 * passes through untouched.
 */
function withContractErrorCodes<T>(promise: Promise<T>): Promise<T> {
  return promise.catch((err: unknown) => {
    if (err instanceof SorobanSimulationError) {
      const raw = err.raw ?? err.message;
      const contractErrorCode = extractContractErrorCode(raw);
      const apiCode = getGlobeWalletApiCode(raw);
      if (contractErrorCode !== null && apiCode) {
        throw new SorobanContractError(describeGlobeWalletError(raw), apiCode, contractErrorCode, err.raw);
      }
    }
    throw err;
  });
}

/**
 * Typed access to the deployed `globe-wallet` Soroban contract
 * (Orbit-Wal/contract, contracts/globe-wallet). Encodes/decodes ScVal
 * arguments for the specific functions this backend calls; generic
 * simulate/invoke/poll mechanics live in {@link SorobanService}.
 */
export class GlobeWalletContract {
  constructor(
    private readonly soroban: SorobanService,
    private readonly contractIdOverride?: string,
    private readonly wasmUploadChecker?: WasmUploadChecker
  ) {}

  /**
   * Refuses to build an upgrade transaction for a WASM hash that has not been
   * uploaded to this network (#366): `execute_upgrade` would otherwise trap
   * the host instead of returning a typed error.
   */
  private async assertWasmUploaded(wasmHash: string): Promise<void> {
    const check = this.wasmUploadChecker ?? getDefaultWasmUploadChecker();
    if (!(await check(wasmHash.toLowerCase()))) {
      throw new ValidationError(
        [
          {
            location: "body",
            path: "wasmHash",
            message: "no contract code with this hash is uploaded on this network; upload the WASM first",
            value: wasmHash,
          },
        ],
        "WASM hash is not uploaded"
      );
    }
  }

  private contractId(): string {
    return requireContractId(this.contractIdOverride);
  }

  private prepareWalletInvocation(params: {
    method: string;
    sourcePublicKey: string;
    args: StellarSdk.xdr.ScVal[];
  }): Promise<PreparedInvocation> {
    return withWalletErrorTranslation(
      withContractErrorCodes(
        this.soroban.prepareInvocation({
          contractId: this.contractId(),
          ...params,
        })
      )
    );
  }

  /**
   * The contract keys spend limits by the token's contract address (its
   * Stellar Asset Contract), not by an asset-code string. Resolve:
   *   - a C... contract id -> itself
   *   - "XLM" without issuer -> the native SAC
   *   - code + issuer -> that asset's SAC
   *   - code alone -> the SAC of the matching asset on the user's whitelist
   */
  async resolveTokenId(userPublicKey: string, assetCode: string, assetIssuer?: string | null): Promise<string> {
    if (StellarSdk.StrKey.isValidContract(assetCode)) return assetCode;
    const passphrase = config.SOROBAN_NETWORK_PASSPHRASE;
    if (assetIssuer) {
      if (!StellarSdk.StrKey.isValidEd25519PublicKey(assetIssuer)) {
        throw new AppError("assetIssuer must be a valid G... address", { code: "VALIDATION_ERROR", status: 400 });
      }
      return deriveSacContractId(assetCode, assetIssuer, passphrase);
    }
    if (assetCode.toUpperCase() === "XLM") return deriveSacContractId("XLM", null, passphrase);
    const assets = await this.getAssets(userPublicKey);
    const match = assets.find((a) => a.code.toUpperCase() === assetCode.toUpperCase() && a.issuer);
    if (!match) {
      throw new AppError(
        `${assetCode} is not on this wallet's asset list; pass assetIssuer (or the token contract id) to identify it`,
        { code: "ASSET_ISSUER_NOT_FOUND", status: 400 }
      );
    }
    return deriveSacContractId(match.code, match.issuer as string, passphrase);
  }

  /** Builds unsigned XDR for registering a wallet asset (#8). */
  async buildAddAssetTx(params: {
    user: string;
    asset: AssetInfo;
  }): Promise<string> {
    const contractId = this.contractId();
    const { user, asset } = params;
    const currentAssets = await this.getAssets(user);
    if (currentAssets.some((current) => current.code.toLowerCase() === asset.code.toLowerCase())) {
      throw new AppError("This asset has already been added to the wallet", {
        code: "ASSET_ALREADY_ADDED",
        status: 409,
      });
    }
    const assetInfo = StellarSdk.xdr.ScVal.scvMap([
      new StellarSdk.xdr.ScMapEntry({
        key: StellarSdk.xdr.ScVal.scvSymbol("code"),
        val: StellarSdk.nativeToScVal(asset.code, { type: "string" }),
      }),
      new StellarSdk.xdr.ScMapEntry({
        key: StellarSdk.xdr.ScVal.scvSymbol("issuer"),
        val:
          asset.issuer === null
            ? StellarSdk.xdr.ScVal.scvVoid()
            : StellarSdk.nativeToScVal(asset.issuer, { type: "address" }),
      }),
    ]);
    return this.soroban.buildUnsignedTransaction({
      contractId,
      method: "add_asset",
      sourcePublicKey: user,
      args: [
        StellarSdk.nativeToScVal(user, { type: "address" }),
        assetInfo,
      ],
    });
  }

  /** Builds unsigned XDR for removing a wallet asset (#8). */
  async buildRemoveAssetTx(params: {
    user: string;
    assetCode: string;
  }): Promise<string> {
    const contractId = this.contractId();
    const { user, assetCode } = params;
    const allowance = await this.getSpendAllowance(user, assetCode);
    if (!allowance.unlimited) {
      throw new AppError("Remove the asset's spend limit before removing it", {
        code: "ASSET_HAS_ACTIVE_SPEND_LIMIT",
        status: 409,
      });
    }
    return this.soroban.buildUnsignedTransaction({
      contractId,
      method: "remove_asset",
      sourcePublicKey: user,
      args: [
        StellarSdk.nativeToScVal(user, { type: "address" }),
        StellarSdk.nativeToScVal(assetCode, { type: "string" }),
      ],
    });
  }

  /** Read-only: the caller's whitelisted assets. Free — simulated, never submitted. */
  async getAssets(userPublicKey: string): Promise<AssetInfo[]> {
    const contractId = this.contractId();
    return withWalletErrorTranslation(
      this.soroban.simulate<AssetInfo[]>({
        contractId,
        method: "get_assets",
        sourcePublicKey: userPublicKey,
        args: [StellarSdk.nativeToScVal(userPublicKey, { type: "address" })],
      })
    );
  }

  /** Read-only: the current guardian set (#51). Empty array when none are registered. */
  async getGuardians(): Promise<string[]> {
    const contractId = this.contractId();
    const guardians = await withWalletErrorTranslation(
      this.soroban.simulate<string[] | null>({
        contractId,
        method: "guardians",
        sourcePublicKey: readOnlySource(),
        args: [],
      })
    );
    return guardians ?? [];
  }

  /** Read-only: recovery threshold and timelock (#51). Null when recovery isn't configured. */
  async getRecoveryConfig(): Promise<RecoveryConfigView | null> {
    const contractId = this.contractId();
    const raw = await withWalletErrorTranslation(
      this.soroban.simulate<RawRecoveryConfig | null | undefined>({
        contractId,
        method: "recovery_config",
        sourcePublicKey: readOnlySource(),
        args: [],
      })
    );
    if (!raw) return null;
    return { threshold: Number(raw.threshold), delayInLedgers: Number(raw.delay_in_ledgers) };
  }

  /**
   * Read-only: the active recovery proposal with approvals-vs-threshold and
   * timelock ETA (#51). Null when no recovery is in progress.
   */
  async getRecoveryProposal(config?: RecoveryConfigView | null): Promise<RecoveryProposalView | null> {
    const contractId = this.contractId();
    const [raw, resolvedConfig] = await Promise.all([
      withWalletErrorTranslation(
        this.soroban.simulate<RawRecoveryProposal | null | undefined>({
          contractId,
          method: "recovery_proposal",
          sourcePublicKey: readOnlySource(),
          args: [],
        })
      ),
      config !== undefined ? Promise.resolve(config) : this.getRecoveryConfig(),
    ]);
    if (!raw) return null;

    let latestLedger: number | null = null;
    try {
      latestLedger = await this.soroban.getLatestLedger();
    } catch {
      latestLedger = null;
    }
    return deriveRecoveryProposal(
      { ...raw, ready_at: raw.ready_at === undefined || raw.ready_at === null ? null : Number(raw.ready_at) },
      resolvedConfig,
      latestLedger
    );
  }

  /** Guardians, config and proposal in one call for the recovery screen (#51). */
  async getRecoveryState(): Promise<RecoveryState> {
    const [guardians, config] = await Promise.all([this.getGuardians(), this.getRecoveryConfig()]);
    const proposal = await this.getRecoveryProposal(config);
    return {
      guardians,
      guardianCount: guardians.length,
      config,
      configured: config !== null,
      proposal,
    };
  }

  /**
   * Read-only: daily limit, spent-today and remaining for one asset (#50).
   * Window bounds come from the contract's own ledger-time calculation.
   */
  async getSpendAllowance(
    userPublicKey: string,
    assetCode: string,
    assetIssuer?: string | null
  ): Promise<SpendAllowance> {
    const contractId = this.contractId();
    const tokenId = await this.resolveTokenId(userPublicKey, assetCode, assetIssuer);
    const raw = await withWalletErrorTranslation(
      this.soroban.simulate<RawSpendAllowance>({
        contractId,
        method: "get_spend_allowance",
        sourcePublicKey: userPublicKey,
        args: [
          StellarSdk.nativeToScVal(userPublicKey, { type: "address" }),
          StellarSdk.nativeToScVal(tokenId, { type: "address" }),
        ],
      })
    );
    return toSpendAllowance(assetCode, raw);
  }

  /** {@link getSpendAllowance} for every asset on the user's whitelist (#50). */
  async getSpendAllowances(userPublicKey: string): Promise<SpendAllowance[]> {
    const assets = await this.getAssets(userPublicKey);
    return Promise.all(
      assets.map((asset) => this.getSpendAllowance(userPublicKey, asset.code, asset.issuer ?? null))
    );
  }

  /** Builds unsigned XDR to register a guardian (#5). */
  buildAddGuardianTx(params: { admin: string; guardian: string }): Promise<PreparedInvocation> {
    const { admin, guardian } = params;
    return this.prepareWalletInvocation({
      method: "add_guardian",
      sourcePublicKey: admin,
      args: [
        StellarSdk.nativeToScVal(admin, { type: "address" }),
        StellarSdk.nativeToScVal(guardian, { type: "address" }),
      ],
    });
  }

  /** Builds unsigned XDR to remove a guardian (#5). */
  buildRemoveGuardianTx(params: { admin: string; guardian: string }): Promise<PreparedInvocation> {
    const { admin, guardian } = params;
    return this.prepareWalletInvocation({
      method: "remove_guardian",
      sourcePublicKey: admin,
      args: [
        StellarSdk.nativeToScVal(admin, { type: "address" }),
        StellarSdk.nativeToScVal(guardian, { type: "address" }),
      ],
    });
  }

  /** Builds unsigned XDR to initiate social recovery (#6). */
  buildInitiateRecoveryTx(params: { guardian: string; newAdmin: string }): Promise<PreparedInvocation> {
    const { guardian, newAdmin } = params;
    return this.prepareWalletInvocation({
      method: "initiate_recovery",
      sourcePublicKey: guardian,
      args: [
        StellarSdk.nativeToScVal(guardian, { type: "address" }),
        StellarSdk.nativeToScVal(newAdmin, { type: "address" }),
      ],
    });
  }

  /** Builds unsigned XDR for a guardian to approve recovery (#6). */
  buildApproveRecoveryTx(params: { guardian: string }): Promise<PreparedInvocation> {
    const { guardian } = params;
    return this.prepareWalletInvocation({
      method: "approve_recovery",
      sourcePublicKey: guardian,
      args: [StellarSdk.nativeToScVal(guardian, { type: "address" })],
    });
  }

  /** Builds unsigned XDR for a guardian to revoke their recovery approval (#6). */
  buildRevokeRecoveryApprovalTx(params: { guardian: string }): Promise<PreparedInvocation> {
    const { guardian } = params;
    return this.prepareWalletInvocation({
      method: "revoke_recovery_approval",
      sourcePublicKey: guardian,
      args: [StellarSdk.nativeToScVal(guardian, { type: "address" })],
    });
  }

  /** Builds unsigned XDR to execute recovery; execution is permissionless (#6). */
  buildExecuteRecoveryTx(params: { sourcePublicKey: string }): Promise<PreparedInvocation> {
    return this.prepareWalletInvocation({
      method: "execute_recovery",
      sourcePublicKey: params.sourcePublicKey,
      args: [],
    });
  }

  /** Builds unsigned XDR for the admin to cancel pending recovery (#6). */
  buildCancelRecoveryTx(params: { admin: string }): Promise<PreparedInvocation> {
    const { admin } = params;
    return this.prepareWalletInvocation({
      method: "cancel_recovery",
      sourcePublicKey: admin,
      args: [StellarSdk.nativeToScVal(admin, { type: "address" })],
    });
  }

  /** Builds unsigned XDR to set an asset's daily spend limit (#7). */
  async buildSetSpendLimitTx(params: {
    user: string;
    assetCode: string;
    assetIssuer?: string | null;
    /** Limit in stroops, as a non-negative integer string; zero means unlimited. */
    limit: string;
  }): Promise<PreparedInvocation> {
    const { user, assetCode, limit } = params;
    const tokenId = await this.resolveTokenId(user, assetCode, params.assetIssuer);
    return this.prepareWalletInvocation({
      method: "set_spend_limit",
      sourcePublicKey: user,
      args: [
        StellarSdk.nativeToScVal(user, { type: "address" }),
        StellarSdk.nativeToScVal(tokenId, { type: "address" }),
        StellarSdk.nativeToScVal(BigInt(limit), { type: "i128" }),
      ],
    });
  }

  /**
   * Records a spend against the caller's daily limit for `assetCode`,
   * rejecting (via simulation, before any fee is paid) if it would exceed
   * that limit. `userSecretKey` both signs and authorizes — `record_spend`
   * calls `user.require_auth()` for this exact account.
   */
  async recordSpend(params: {
    userSecretKey: string;
    assetCode: string;
    /** Amount in the asset's smallest unit (stroops), as a decimal string. */
    amount: string;
  }): Promise<ContractCallResult<null>> {
    const contractId = this.contractId();
    const { userSecretKey, assetCode, amount } = params;
    const userPublicKey = StellarSdk.Keypair.fromSecret(userSecretKey).publicKey();
    const tokenId = await this.resolveTokenId(userPublicKey, assetCode);
    return withWalletErrorTranslation(
      this.soroban.invoke<null>({
        contractId,
        method: "record_spend",
        sourceSecretKey: userSecretKey,
        args: [
          StellarSdk.nativeToScVal(userPublicKey, { type: "address" }),
          StellarSdk.nativeToScVal(tokenId, { type: "address" }),
          StellarSdk.nativeToScVal(BigInt(amount), { type: "i128" }),
        ],
      })
    );
  }

  /**
   * Non-custodial {@link recordSpend}: simulates `record_spend` and returns
   * the assembled transaction unsigned for `userPublicKey` to sign (the
   * contract calls `user.require_auth()` for this exact account). A spend that
   * would break the daily limit fails here, in simulation, with the mapped
   * contract error code — before anyone signs.
   */
  async buildRecordSpend(params: {
    userPublicKey: string;
    assetCode: string;
    assetIssuer?: string | null;
    /** Amount in the asset's smallest unit (stroops), as an integer string. */
    amount: string;
  }): Promise<PreparedInvocation> {
    const { userPublicKey, assetCode, amount } = params;
    const tokenId = await this.resolveTokenId(userPublicKey, assetCode, params.assetIssuer);
    return this.prepareWalletInvocation({
      method: "record_spend",
      sourcePublicKey: userPublicKey,
      args: [
        StellarSdk.nativeToScVal(userPublicKey, { type: "address" }),
        StellarSdk.nativeToScVal(tokenId, { type: "address" }),
        // BigInt, not Number: amounts past 2^53 stroops must survive exactly.
        StellarSdk.nativeToScVal(BigInt(amount), { type: "i128" }),
      ],
    });
  }

  /** Submits a transaction signed by the user (from {@link buildRecordSpend} or any other build) and waits for the result. */
  async submitSigned(signedXdr: string): Promise<SubmitSignedResult | SubmitSignedPending> {
    return withWalletErrorTranslation(this.soroban.submitSigned({ signedXdr }));
  }

  /**
   * Emergency-pause status (#191): whether `send` is paused and who the
   * pauser is. Reads go through the 15-second simulate cache, so a fresh
   * pause can take up to that long to show here; the contract itself
   * enforces the pause immediately.
   */
  async getContractStatus(): Promise<{ sendsPaused: boolean; pauser: string | null }> {
    const contractId = this.contractId();
    const sourcePublicKey = readOnlySource();
    const [sendsPaused, pauser] = await Promise.all([
      withWalletErrorTranslation(
        this.soroban.simulate<boolean>({ contractId, method: "is_send_paused", sourcePublicKey, args: [] })
      ),
      withWalletErrorTranslation(
        this.soroban.simulate<string | null | undefined>({ contractId, method: "pauser", sourcePublicKey, args: [] })
      ),
    ]);
    return { sendsPaused: sendsPaused === true, pauser: pauser ?? null };
  }

  /**
   * Read current admin and pending admin candidate (if any) for settings screen (#80).
   * Pending state is null-safe.
   */
  async getAdminState(callerPublicKey?: string): Promise<{ admin: string; pendingAdmin: string | null }> {
    const contractId = this.contractId();
    const sourcePublicKey = callerPublicKey || StellarSdk.Keypair.random().publicKey();

    const admin = await withWalletErrorTranslation(
      this.soroban.simulate<string>({
        contractId,
        method: "admin",
        sourcePublicKey,
        args: [],
      })
    );

    let pendingAdmin: string | null = null;
    try {
      const res = await withWalletErrorTranslation(
        this.soroban.simulate<string | null>({
          contractId,
          method: "pending_admin",
          sourcePublicKey,
          args: [],
        })
      );
      pendingAdmin = res ?? null;
    } catch {
      pendingAdmin = null;
    }

    return { admin, pendingAdmin };
  }

  /**
   * Read pending contract upgrade proposal and execution ETA (#81).
   * Returns null if no upgrade is queued.
   */
  async getPendingUpgrade(callerPublicKey?: string): Promise<{
    wasmHash: string;
    proposedBy: string;
    readyAtLedger: number;
    executableAt: string | null;
  } | null> {
    const contractId = this.contractId();
    const sourcePublicKey = callerPublicKey || StellarSdk.Keypair.random().publicKey();

    try {
      const proposal = await withWalletErrorTranslation(
        this.soroban.simulate<{
          wasm_hash: Buffer | Uint8Array | string;
          proposed_by: string;
          ready_at: number;
        } | null>({
          contractId,
          method: "pending_upgrade",
          sourcePublicKey,
          args: [],
        })
      );

      if (!proposal) return null;

      let wasmHash = "";
      if (typeof proposal.wasm_hash === "string") {
        wasmHash = proposal.wasm_hash;
      } else if (proposal.wasm_hash && (proposal.wasm_hash instanceof Uint8Array || Buffer.isBuffer(proposal.wasm_hash))) {
        wasmHash = Buffer.from(proposal.wasm_hash).toString("hex");
      }

      const readyAtLedger = proposal.ready_at;
      let executableAt: string | null = null;

      try {
        const latest = await this.soroban.getLatestLedger();
        if (typeof latest === "number") {
          const ledgersRemaining = Math.max(0, readyAtLedger - latest);
          const secondsRemaining = ledgersRemaining * 5; // ~5 seconds per ledger on Stellar
          executableAt = new Date(Date.now() + secondsRemaining * 1000).toISOString();
        }
      } catch {
        executableAt = null;
      }

      return {
        wasmHash,
        proposedBy: proposal.proposed_by,
        readyAtLedger,
        executableAt,
      };
    } catch {
      return null;
    }
  }

  /**
   * Builds unsigned XDR to propose a new admin candidate (#80).
   */
  async buildProposeAdminTx(params: {
    currentAdmin: string;
    candidate: string;
  }): Promise<string> {
    const contractId = this.contractId();
    const { currentAdmin, candidate } = params;
    return this.soroban.buildUnsignedTransaction({
      contractId,
      method: "propose_admin",
      sourcePublicKey: currentAdmin,
      args: [
        StellarSdk.nativeToScVal(currentAdmin, { type: "address" }),
        StellarSdk.nativeToScVal(candidate, { type: "address" }),
      ],
    });
  }

  /**
   * Builds unsigned XDR to accept a pending admin transfer (#80).
   */
  async buildAcceptAdminTx(params: {
    candidate: string;
  }): Promise<string> {
    const contractId = this.contractId();
    const { candidate } = params;
    return this.soroban.buildUnsignedTransaction({
      contractId,
      method: "accept_admin",
      sourcePublicKey: candidate,
      args: [StellarSdk.nativeToScVal(candidate, { type: "address" })],
    });
  }

  /**
   * Builds unsigned XDR to cancel a pending admin transfer (#80).
   */
  async buildCancelAdminTransferTx(params: {
    currentAdmin: string;
  }): Promise<string> {
    const contractId = this.contractId();
    const { currentAdmin } = params;
    return this.soroban.buildUnsignedTransaction({
      contractId,
      method: "cancel_admin_transfer",
      sourcePublicKey: currentAdmin,
      args: [StellarSdk.nativeToScVal(currentAdmin, { type: "address" })],
    });
  }

  /**
   * A queued spend-limit increase (#176) for one asset: raised limits only
   * take effect after a delay, so the owner (or a guardian) can cancel it.
   */
  async getPendingSpendLimit(
    userPublicKey: string,
    assetCode: string,
    assetIssuer?: string | null
  ): Promise<{ tokenId: string; pending: { limit: string; unlimited: boolean; effectiveAt: string } | null }> {
    const tokenId = await this.resolveTokenId(userPublicKey, assetCode, assetIssuer);
    const raw = await withWalletErrorTranslation(
      this.soroban.simulate<{ limit: bigint | number | string; effective_at: bigint | number | string } | null | undefined>({
        contractId: this.contractId(),
        method: "pending_spend_limit",
        sourcePublicKey: userPublicKey,
        args: [
          StellarSdk.nativeToScVal(userPublicKey, { type: "address" }),
          StellarSdk.nativeToScVal(tokenId, { type: "address" }),
        ],
      })
    );
    if (!raw) return { tokenId, pending: null };
    const limit = BigInt(raw.limit);
    return {
      tokenId,
      pending: {
        limit: limit.toString(),
        unlimited: limit === 0n,
        effectiveAt: new Date(Number(raw.effective_at) * 1000).toISOString(),
      },
    };
  }

  /** Builds unsigned XDR cancelling a queued spend-limit increase; `caller` is the owner or a guardian. */
  async buildCancelPendingSpendLimitTx(params: {
    caller: string;
    user: string;
    assetCode: string;
    assetIssuer?: string | null;
  }): Promise<PreparedInvocation> {
    const tokenId = await this.resolveTokenId(params.user, params.assetCode, params.assetIssuer);
    return this.prepareWalletInvocation({
      method: "cancel_pending_spend_limit",
      sourcePublicKey: params.caller,
      args: [
        StellarSdk.nativeToScVal(params.caller, { type: "address" }),
        StellarSdk.nativeToScVal(params.user, { type: "address" }),
        StellarSdk.nativeToScVal(tokenId, { type: "address" }),
      ],
    });
  }

  /** The queued guardian addition/removal (#175), or null. */
  async getPendingGuardianChange(): Promise<{
    guardian: string;
    add: boolean;
    readyAtLedger: number;
    readyAt: string | null;
  } | null> {
    const raw = await withWalletErrorTranslation(
      this.soroban.simulate<{ guardian: string; add: boolean; ready_at: number } | null | undefined>({
        contractId: this.contractId(),
        method: "pending_guardian_change",
        sourcePublicKey: readOnlySource(),
        args: [],
      })
    );
    if (!raw) return null;
    const readyAtLedger = Number(raw.ready_at);
    let readyAt: string | null = null;
    try {
      const latest = await this.soroban.getLatestLedger();
      if (typeof latest === "number") {
        readyAt = new Date(Date.now() + Math.max(0, readyAtLedger - latest) * SECONDS_PER_LEDGER * 1000).toISOString();
      }
    } catch {
      readyAt = null;
    }
    return { guardian: raw.guardian, add: raw.add === true, readyAtLedger, readyAt };
  }

  /** Builds unsigned XDR applying a queued guardian change once ready; permissionless. */
  buildApplyGuardianChangeTx(params: { sourcePublicKey: string }): Promise<PreparedInvocation> {
    return this.prepareWalletInvocation({
      method: "apply_guardian_change",
      sourcePublicKey: params.sourcePublicKey,
      args: [],
    });
  }

  /** Builds unsigned XDR for the admin to cancel a queued guardian change. */
  buildCancelGuardianChangeTx(params: { admin: string }): Promise<PreparedInvocation> {
    return this.prepareWalletInvocation({
      method: "cancel_guardian_change",
      sourcePublicKey: params.admin,
      args: [StellarSdk.nativeToScVal(params.admin, { type: "address" })],
    });
  }

  /** Builds unsigned XDR setting the recovery quorum and timelock (admin only). */
  buildSetRecoveryConfigTx(params: { admin: string; threshold: number; delayInLedgers: number }): Promise<PreparedInvocation> {
    return this.prepareWalletInvocation({
      method: "set_recovery_config",
      sourcePublicKey: params.admin,
      args: [
        StellarSdk.nativeToScVal(params.admin, { type: "address" }),
        StellarSdk.nativeToScVal(params.threshold, { type: "u32" }),
        StellarSdk.nativeToScVal(params.delayInLedgers, { type: "u32" }),
      ],
    });
  }

  /** Builds unsigned XDR proposing a timelocked contract upgrade (Upgrader role). */
  async buildProposeUpgradeTx(params: { proposer: string; wasmHash: string; delayInLedgers: number }): Promise<PreparedInvocation> {
    await this.assertWasmUploaded(params.wasmHash);
    return this.prepareWalletInvocation({
      method: "propose_upgrade",
      sourcePublicKey: params.proposer,
      args: [
        StellarSdk.nativeToScVal(params.proposer, { type: "address" }),
        StellarSdk.xdr.ScVal.scvBytes(Buffer.from(params.wasmHash, "hex")),
        StellarSdk.nativeToScVal(params.delayInLedgers, { type: "u32" }),
      ],
    });
  }

  /** Builds unsigned XDR executing a proposed upgrade after its timelock (Upgrader role). */
  async buildExecuteUpgradeTx(params: { executor: string; wasmHash: string }): Promise<PreparedInvocation> {
    await this.assertWasmUploaded(params.wasmHash);
    return this.prepareWalletInvocation({
      method: "execute_upgrade",
      sourcePublicKey: params.executor,
      args: [
        StellarSdk.nativeToScVal(params.executor, { type: "address" }),
        StellarSdk.xdr.ScVal.scvBytes(Buffer.from(params.wasmHash, "hex")),
      ],
    });
  }
}
