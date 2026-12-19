import { Router } from "express";
import { body, param, query } from "express-validator";
import { Account, MuxedAccount } from "@stellar/stellar-sdk";
import { assertValidRequest } from "../middleware/requestValidation";
import { StellarService } from "../services/stellar";
import { getUnifiedActivityFeed } from "../services/activityFeed";
import { isGAddress, publicKeyMessage } from "../utils/stellarAddress";
import { AppError } from "../errors/appError";
import { jwtAuth } from "../middleware/jwtAuth";
import { requireAccountMatch } from "../middleware/requireAccountMatch";
import { isValidMuxedId } from "../utils/muxed";
import { computeMultisigInfo, computeReserveBreakdown, spendableBalance } from "../services/accountInfo";
import { MAX_EXPORT_RANGE_MS, streamTransactionCsv } from "../services/transactionExport";
import { buildAccountClose, buildClaimableBalanceClaim, buildClaimableBalanceReclaim, listClaimableBalances } from "../services/claimableBalances";
import { isValidClaimableBalanceId } from "../utils/claimableBalanceId";
import { hasPaymentFilters } from "../services/paymentFilters";
import {
  parsePaymentFilters,
  validateAssetFilter,
  validateDateRange,
  validatePaymentDirectionFilter,
  validatePaymentTypeFilter,
} from "../validation/historyQuery";

// #24 — shared cursor pagination contract. `cursor` is an opaque paging token
// (e.g. a Horizon cursor) that is passed through untouched; `limit` is capped
// at MAX_PAGE_LIMIT. Lists respond with `items` + `nextCursor`.
export const MAX_PAGE_LIMIT = 100;
export const DEFAULT_PAGE_LIMIT = 20;

export interface PageQuery {
  cursor?: string;
  limit?: number;
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

/**
 * Build a `Page<T>` from a list of items and the opaque next-page token.
 * The cursor is never parsed — it is forwarded verbatim to the caller.
 */
export function paginate<T>(items: T[], nextCursor: string | null | undefined): Page<T> {
  return {
    items,
    nextCursor: nextCursor ?? null,
  };
}

/**
 * Validate and normalise a `PageQuery` from raw request query params.
 * Throws a 400 `VALIDATION_ERROR` when `limit` exceeds MAX_PAGE_LIMIT.
 */
export function parsePageQuery(raw: { cursor?: unknown; limit?: unknown }): PageQuery {
  const limit = raw.limit === undefined ? undefined : Number(raw.limit);
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_LIMIT)) {
    throw new AppError("limit must be an integer between 1 and 100", {
      code: "VALIDATION_ERROR",
      status: 400,
    });
  }
  const cursor = typeof raw.cursor === "string" && raw.cursor.length > 0 ? raw.cursor : undefined;
  return { cursor, limit };
}

/**
 * #439 — opaque pagination token for the merged activity feed.
 *
 * The feed merges multiple sources (payments, transactions, claimable
 * balances, …) so a raw per-source cursor is not enough to resume without
 * duplicates or gaps. The token encodes the last emitted item's sort key
 * (timestamp + id) and is HMAC-signed so tampered tokens are rejected.
 */
export interface ActivityCursorPayload {
  /** ISO-8601 timestamp of the last item emitted on the previous page. */
  t: string;
  /** Stable id of the last item emitted on the previous page. */
  id: string;
}

const ACTIVITY_CURSOR_SECRET = process.env.ACTIVITY_CURSOR_SECRET ?? "activity-cursor-dev-secret";

function signActivityCursor(encoded: string): string {
  // Lazy import keeps the crypto dependency local to cursor handling.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { createHmac } = require("crypto") as typeof import("crypto");
  return createHmac("sha256", ACTIVITY_CURSOR_SECRET).update(encoded).digest("base64url");
}

export function encodeActivityCursor(payload: ActivityCursorPayload): string {
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return `${encoded}.${signActivityCursor(encoded)}`;
}

export function decodeActivityCursor(token: string): ActivityCursorPayload {
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new AppError("invalid pagination cursor", { code: "VALIDATION_ERROR", status: 400 });
  }
  const [encoded, signature] = parts;
  const expected = signActivityCursor(encoded);
  if (signature.length !== expected.length || !timingSafeEqualStr(signature, expected)) {
    throw new AppError("invalid pagination cursor", { code: "VALIDATION_ERROR", status: 400 });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  } catch {
    throw new AppError("invalid pagination cursor", { code: "VALIDATION_ERROR", status: 400 });
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    typeof (parsed as ActivityCursorPayload).t !== "string" ||
    typeof (parsed as ActivityCursorPayload).id !== "string"
  ) {
    throw new AppError("invalid pagination cursor", { code: "VALIDATION_ERROR", status: 400 });
  }
  return parsed as ActivityCursorPayload;
}

function timingSafeEqualStr(a: string, b: string): boolean {
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/** type / asset / direction / since / until query filters (payments, activity). */
const paymentFilterValidators = [
  query("type").optional().custom(validatePaymentTypeFilter),
  query("asset").optional().custom(validateAssetFilter),
  query("direction").optional().custom(validatePaymentDirectionFilter),
  query("since").optional().isISO8601({ strict: true }).withMessage("since must be an ISO-8601 date"),
  query("until")
    .optional()
    .isISO8601({ strict: true })
    .withMessage("until must be an ISO-8601 date")
    .bail()
    .custom((until: unknown, meta: { req: { query?: Record<string, unknown> } }) => validateDateRange(until, meta.req.query?.since)),
];

export function createAccountRouter(stellar: StellarService): Router {
  const accountRouter = Router();

  accountRouter.get(
    "/:publicKey",
    param("publicKey").custom(isGAddress).withMessage(publicKeyMessage),
    async (req, res, next) => {
      try {
        assertValidRequest(req);
        const account = await stellar.getAccount(req.params.publicKey);
        res.json(account);
      } catch (err) {
        next(err);
      }
    }
  );

  accountRouter.get(
    "/:publicKey/balances",
    param("publicKey").custom(isGAddress).withMessage(publicKeyMessage),
    async (req, res, next) => {
      try {
        assertValidRequest(req);
        const balances = await stellar.getBalances(req.params.publicKey);
        res.json({ balances });
      } catch (err) {
        next(err);
      }
    }
  );

  // #72 — multisig signers, weights, thresholds and per-level reachability
  // in a UI-ready shape for the multisig screen.
  accountRouter.get(
    "/:publicKey/signers",
    param("publicKey").custom(isGAddress).withMessage(publicKeyMessage),
    async (req, res, next) => {
      try {
        assertValidRequest(req);
        const account = await stellar.getAccount(req.params.publicKey);
        res.json(computeMultisigInfo(account));
      } catch (err) {
        next(err);
      }
    }
  );

  // #70 — reserve breakdown so clients can show spendable vs reserved.
  accountRouter.get(
    "/:publicKey/reserves",
    param("publicKey").custom(isGAddress).withMessage(publicKeyMessage),
    async (req, res, next) => {
      try {
        assertValidRequest(req);
        const account = await stellar.getAccount(req.params.publicKey);
        const reserves = computeReserveBreakdown(account);
        const balances = account.balances.map((b) => ({
          ...b,
          spendable: spendableBalance(b, reserves),
        }));
        res.json({ reserves, balances });
      } catch (err) {
        next(err);
      }
    }
  );

  // #71 — generate a muxed (M...) address for a base account and id so
  // exchanges/custodial services can tag deposits.
  accountRouter.post(
    "/:publicKey/muxed",
    param("publicKey").custom(isGAddress).withMessage(publicKeyMessage),
    body("id")
      .exists({ checkNull: true })
      .bail()
      .custom(isValidMuxedId)
      .withMessage("id must be a non-negative integer within the uint64 range"),
    async (req, res, next) => {
      try {
        assertValidRequest(req);
        const id = BigInt(req.body.id).toString();
        const muxed = new MuxedAccount(new Account(req.params.publicKey, "0"), id);
        res.json({
          address: muxed.accountId(),
          baseAccount: req.params.publicKey,
          id,
        });
      } catch (err) {
        next(err);
      }
    }
  );

  accountRouter.get(
    "/:publicKey/transactions",
    param("publicKey").custom(isGAddress).withMessage(publicKeyMessage),
    query("limit")
      .optional()
      .isInt({ min: 1, max: MAX_PAGE_LIMIT })
      .withMessage("limit must be an integer between 1 and 100")
      .toInt(),
    async (req, res, next) => {
      try {
        assertValidRequest(req);
        const { limit, cursor } = parsePageQuery({
          cursor: req.query.cursor,
          limit: req.query.limit,
        });
        const result = await stellar.getTransactions(req.params.publicKey, {
          limit: limit ?? DEFAULT_PAGE_LIMIT,
          cursor,
        });
        const page = paginate(result.transactions, result.next);
        res.json({
          ...page,
          // @deprecated — use `items` + `nextCursor`. Kept for one version.
          transactions: page.items,
          next: result.next,
          hasMore: result.hasMore,
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // #62 — CSV statement export (tax/accounting). Streams rows page by page;
  // `from`/`to` are ISO-8601 timestamps, default to the last 365 days, and
  // may span at most MAX_EXPORT_RANGE_MS. Authenticated because statements
  // are a user-facing download, unlike the public read endpoints above.
  accountRouter.get(
    "/:publicKey/transactions/export.csv",
    jwtAuth,
    requireAccountMatch((req) => req.params.publicKey),
    param("publicKey").custom(isGAddress).withMessage(publicKeyMessage),
    query("from").optional().isISO8601({ strict: true }).withMessage("from must be an ISO-8601 date"),
    query("to").optional().isISO8601({ strict: true }).withMessage("to must be an ISO-8601 date"),
    async (req, res, next) => {
      try {
        assertValidRequest(req);
        const to = req.q

/* … truncated 7313 chars — edit only what you need near the top … */
