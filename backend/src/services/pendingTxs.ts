import {
  FeeBumpTransaction,
  Keypair,
  Transaction,
  TransactionBuilder,
  xdr as Xdr,
} from "@stellar/stellar-sdk";
import { Queryable, TransactionalPool, withAccountContext, withServiceRole } from "../db";
import { AppError } from "../errors/appError";

/**
 * #74 — pending multisig transactions. One co-signer posts a transaction
 * that needs more signatures than they hold; the other signers fetch it,
 * sign it client-side and post their signed copy back. Signatures are
 * merged here, and once the collected weight reaches the account's
 * threshold the transaction is "ready" for any signer to submit.
 */

export type PendingTxStatus = "pending" | "ready" | "submitted" | "cancelled" | "expired";

export interface PendingTx {
  id: string;
  account: string;
  xdr: string;
  requiredWeight: number;
  collectedSigners: string[];
  createdBy: string;
  expiresAt: string | null;
  status: PendingTxStatus;
  createdAt: string;
  updatedAt: string;
}

export interface AccountSigners {
  lowThreshold: number;
  mediumThreshold: number;
  highThreshold: number;
  signers: Array<{ key: string; weight: number }>;
}

/** Operations that need the account's high threshold (SEP-0001 / CAP-0006). */
const HIGH_THRESHOLD_OPS = new Set(["setOptions", "accountMerge"]);

export function parseClassicTransaction(xdr: string, networkPassphrase: string): Transaction {
  let tx: Transaction | FeeBumpTransaction;
  try {
    tx = TransactionBuilder.fromXDR(xdr, networkPassphrase);
  } catch {
    throw new AppError("xdr is not a valid transaction envelope", { code: "INVALID_TRANSACTION", status: 400 });
  }
  if (tx instanceof FeeBumpTransaction) {
    throw new AppError("Fee-bump envelopes cannot be co-signed; share the inner transaction", {
      code: "INVALID_TRANSACTION",
      status: 400,
    });
  }
  return tx;
}

export function requiredWeightFor(tx: Transaction, account: AccountSigners): number {
  const high = tx.operations.some((op) => HIGH_THRESHOLD_OPS.has(op.type));
  // A threshold of 0 still needs one valid signature to be accepted.
  return Math.max(1, high ? account.highThreshold : account.mediumThreshold);
}

/** Account signers whose ed25519 key produced one of the tx's signatures. */
export function verifiedSigners(tx: Transaction, account: AccountSigners): string[] {
  const hash = tx.hash();
  const found: string[] = [];
  for (const signer of account.signers) {
    if (signer.weight <= 0 || !signer.key.startsWith("G")) continue;
    const kp = Keypair.fromPublicKey(signer.key);
    const hint = kp.signatureHint();
    const signed = tx.signatures.some(
      (sig) => Buffer.from(sig.hint.value).equals(Buffer.from(hint)) && kp.verify(hash, sig.signature)
    );
    if (signed) found.push(signer.key);
  }
  return found;
}

/**
 * #414 — Validate every signature attached to an uploaded transaction against
 * the account's active ed25519 signers before storing or merging.
 *
 * Rejects:
 * - Any signature whose 4-byte hint does not match a known active (weight > 0) signer (`UNKNOWN_SIGNER`, 400)
 * - Any signature whose hint matches a known signer but fails ed25519 verification (`INVALID_SIGNATURE`, 400)
 *
 * Returns the deduplicated list of verified signer public keys.
 */
export function validateUploadedSignatures(tx: Transaction, account: AccountSigners): string[] {
  if (tx.signatures.length === 0) {
    return [];
  }

  const hash = tx.hash();
  const activeSigners = account.signers
    .filter((s) => s.weight > 0 && s.key.startsWith("G"))
    .map((s) => {
      const kp = Keypair.fromPublicKey(s.key);
      return {
        key: s.key,
        kp,
        hint: Buffer.from(kp.signatureHint()),
      };
    });

  const verified = new Set<string>();

  for (const sig of tx.signatures) {
    const sigHint = Buffer.from(sig.hint.value);
    const candidates = activeSigners.filter((s) => sigHint.equals(s.hint));

    if (candidates.length === 0) {
      throw new AppError("Transaction contains a signature from an unknown signer", {
        code: "UNKNOWN_SIGNER",
        status: 400,
      });
    }

    let matchedKey: string | null = null;
    for (const candidate of candidates) {
      try {
        if (candidate.kp.verify(hash, sig.signature)) {
          matchedKey = candidate.key;
          break;
        }
      } catch {
        // Malformed signature bytes — fall through to INVALID_SIGNATURE
      }
    }

    if (!matchedKey) {
      throw new AppError("Transaction contains an invalid signature", {
        code: "INVALID_SIGNATURE",
        status: 400,
      });
    }

    verified.add(matchedKey);
  }

  return [...verified];
}

export function weightOf(signers: string[], account: AccountSigners): number {
  return account.signers
    .filter((s) => signers.includes(s.key))
    .reduce((sum, s) => sum + s.weight, 0);
}

/** Add `incoming`'s signatures to `base` (same transaction hash required). */
export function mergeSignatures(base: Transaction, incoming: Transaction): Transaction {
  if (!Buffer.from(base.hash()).equals(Buffer.from(incoming.hash()))) {
    throw new AppError("Signed transaction does not match the pending transaction", {
      code: "INVALID_TRANSACTION",
      status: 409,
    });
  }
  const seen = new Set(base.signatures.map((s) => s.toXDR("base64")));
  for (const sig of incoming.signatures) {
    if (!seen.has(sig.toXDR("base64"))) {
      base.signatures.push(Xdr.DecoratedSignature.fromXDR(sig.toXDR()));
      seen.add(sig.toXDR("base64"));
    }
  }
  return base;
}

export function expiryOf(tx: Transaction): string | null {
  const max = Number(tx.timeBounds?.maxTime ?? 0);
  return max > 0 ? new Date(max * 1000).toISOString() : null;
}

export interface PendingTxStore {
  create(row: Omit<PendingTx, "id" | "createdAt" | "updatedAt">): Promise<PendingTx>;
  get(id: string): Promise<PendingTx | null>;
  /**
   * Optional lookup used exclusively by `routes/pendingTx.ts` before verifying
   * on-chain multisig signer weights (`assertSigner`), since a co-signer's JWT
   * `sub` differs from the source account's `pending_txs.account`.
   */
  getForSignerCheck?(id: string): Promise<PendingTx | null>;
  withAccountScope?<T>(account: string, fn: (scopedStore: PendingTxStore) => Promise<T>): Promise<T>;
  listForAccount(account: string): Promise<PendingTx[]>;
  update(
    id: string,
    patch: Pick<PendingTx, "xdr" | "collectedSigners" | "status">
  ): Promise<PendingTx>;
}

interface PendingTxRow {
  id: string;
  account: string;
  xdr: string;
  required_weight: number;
  collected_signers: string[];
  created_by: string;
  expires_at: Date | null;
  status: PendingTxStatus;
  created_at: Date;
  updated_at: Date;
}

/** Postgres-backed store over the pending_txs table created in db.ts. */
export class PgPendingTxStore implements PendingTxStore {
  constructor(private readonly db: Queryable & { connect?: TransactionalPool["connect"] }) {}

  async getForSignerCheck(id: string): Promise<PendingTx | null> {
    if (!/^\d+$/.test(id)) return null;
    return withServiceRole(
      async (tx) => {
        const { rows } = await tx.query<PendingTxRow>(
          "SELECT * FROM pending_txs WHERE id = $1",
          [id]
        );
        return rows[0] ? this.toPendingTx(rows[0]) : null;
      },
      { jobName: "pendingTx.signerCheck", db: this.db }
    );
  }

  async withAccountScope<T>(
    account: string,
    fn: (scopedStore: PendingTxStore) => Promise<T>
  ): Promise<T> {
    return withAccountContext(
      account,
      (tx) => fn(new PgPendingTxStore(tx)),
      this.db
    );
  }

  private toPendingTx(row: PendingTxRow): PendingTx {
    const expired =
      row.status === "pending" && row.expires_at !== null && row.expires_at.getTime() <= Date.now();
    return {
      id: String(row.id),
      account: row.account,
      xdr: row.xdr,
      requiredWeight: row.required_weight,
      collectedSigners: row.collected_signers,
      createdBy: row.created_by,
      expiresAt: row.expires_at?.toISOString() ?? null,
      status: expired ? "expired" : row.status,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
    };
  }

  async create(row: Omit<PendingTx, "id" | "createdAt" | "updatedAt">): Promise<PendingTx> {
    const { rows } = await this.db.query<PendingTxRow>(
      `INSERT INTO pending_txs (account, xdr, required_weight, collected_signers, created_by, expires_at, status)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7)
       RETURNING *`,
      [
        row.account,
        row.xdr,
        row.requiredWeight,
        JSON.stringify(row.collectedSigners),
        row.createdBy,
        row.expiresAt,
        row.status,
      ]
    );
    return this.toPendingTx(rows[0]);
  }

  async get(id: string): Promise<PendingTx | null> {
    if (!/^\d+$/.test(id)) return null;
    const { rows } = await this.db.query<PendingTxRow>("SELECT * FROM pending_txs WHERE id = $1", [id]);
    return rows[0] ? this.toPendingTx(rows[0]) : null;
  }

  async listForAccount(account: string): Promise<PendingTx[]> {
    const { rows } = await this.db.query<PendingTxRow>(
      `SELECT * FROM pending_txs
       WHERE account = $1 AND status IN ('pending', 'ready')
       ORDER BY created_at DESC
       LIMIT 100`,
      [account]
    );
    return rows.map((row) => this.toPendingTx(row));
  }

  async update(
    id: string,
    patch: Pick<PendingTx, "xdr" | "collectedSigners" | "status">
  ): Promise<PendingTx> {
    const { rows } = await this.db.query<PendingTxRow>(
      `UPDATE pending_txs
       SET xdr = $2, collected_signers = $3::jsonb, status = $4, updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [id, patch.xdr, JSON.stringify(patch.collectedSigners), patch.status]
    );
    return this.toPendingTx(rows[0]);
  }
}
