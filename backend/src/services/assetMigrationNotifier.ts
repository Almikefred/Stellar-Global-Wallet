/**
 * Tells a user when `migrate_user_assets` trims an asset from their list (#178).
 *
 * The contract keeps the spend limit of a trimmed asset (the token can still
 * be sent, so the limit must still apply) and emits one event per trimmed asset:
 *
 *   topics = ("migration", "asset_untracked")
 *   value  = (user: Address, asset_code: String, limit: i128)
 *
 * `recoveryNotifier` already polls this contract's events, so it passes these
 * on to `notifyAssetUntracked`.
 *
 * Idempotency (#410): the poller's event-id dedup only lives 48 hours, but
 * Soroban RPC keeps events for about 7 days, so a restart that rewinds the
 * cursor could push the same notice again. Before sending we claim a record
 * keyed by contract + event id that outlives RPC retention. If the push
 * throws, the record is released so the next attempt can still deliver.
 *
 * Cache invalidation: after processing asset untracking events, bust the
 * contract cache so subsequent reads reflect the new on-chain state.
 */

import { getDevicesForAccounts } from "./deviceRegistry";
import { sendPushToAll } from "./pushSender";
import { tNotification } from "./i18nHelper";
import { bustContractCache } from "./sorobanCache";
import { createClient } from "redis";
import { config } from "../config";

/** Longer than Soroban RPC event retention, so a replay can never re-notify. */
export const NOTIFIED_TTL_SECONDS = 30 * 24 * 60 * 60;

/** Where "already notified" records live; Redis in production, fake in tests. */
export interface NotifiedStore {
  /** Returns true only for the first claim of `key`. */
  claim(key: string, ttlSeconds: number): Promise<boolean>;
  release(key: string): Promise<void>;
}

let redis: ReturnType<typeof createClient> | undefined;

async function connectedRedis() {
  if (!redis) {
    redis = createClient({ url: config.REDIS_URL });
    redis.on("error", (err: Error) => console.error("[asset-migration-notifier] redis error", err.message));
  }
  if (!redis.isOpen) await redis.connect();
  return redis;
}

const redisNotifiedStore: NotifiedStore = {
  async claim(key, ttlSeconds) {
    const client = await connectedRedis();
    return (await client.set(key, "1", { NX: true, EX: ttlSeconds })) === "OK";
  },
  async release(key) {
    const client = await connectedRedis();
    await client.del(key);
  },
};

let store: NotifiedStore = redisNotifiedStore;

export function notifiedKey(contractId: string, eventId: string): string {
  return `orbit-wal:${config.STELLAR_NETWORK}:asset-untracked-notified:${contractId}:${eventId}`;
}

export interface AssetUntrackedEvent {
  user: string;
  assetCode: string;
  /** Stroops as a string; "0" means the asset had no limit. */
  limit: string;
}

interface EventValue {
  type?: string;
  value?: unknown;
}

function unwrap(v: unknown): unknown {
  if (v && typeof v === "object" && "value" in (v as object)) {
    return (v as EventValue).value;
  }
  return v;
}

/** Parses the event value; returns null for any shape we don't recognise. */
export function parseAssetUntrackedEvent(value: unknown): AssetUntrackedEvent | null {
  const raw = unwrap(value);
  if (!Array.isArray(raw) || raw.length < 3) return null;
  const [userRaw, codeRaw, limitRaw] = raw.map(unwrap);
  if (typeof userRaw !== "string" || !/^[GC][A-Z2-7]{55}$/.test(userRaw)) return null;
  if (typeof codeRaw !== "string" || codeRaw.length === 0 || codeRaw.length > 12) return null;
  let limit: bigint;
  try {
    if (typeof limitRaw !== "bigint" && typeof limitRaw !== "number" && typeof limitRaw !== "string") {
      return null;
    }
    limit = BigInt(limitRaw);
  } catch {
    return null;
  }
  if (limit < 0n) return null;
  return { user: userRaw, assetCode: codeRaw, limit: limit.toString() };
}

export function isAssetUntrackedTopic(topic0: string | null, topic1: string | null): boolean {
  return topic0 === "migration" && topic1 === "asset_untracked";
}

/** Push to every device of the user. Returns the number of devices notified. */
export async function notifyAssetUntracked(
  value: unknown,
  meta: { eventId: string; contractId: string }
): Promise<number> {
  const parsed = parseAssetUntrackedEvent(value);
  if (!parsed) {
    console.warn("[asset-migration-notifier] unrecognised event value", meta.eventId);
    return 0;
  }
  const devices = await getDevicesForAccounts([parsed.user]);
  if (devices.length === 0) return 0;

  const key = notifiedKey(meta.contractId, meta.eventId);
  if (!(await store.claim(key, NOTIFIED_TTL_SECONDS))) return 0;

  const locale = devices[0]?.locale ?? "en";
  const limited = parsed.limit !== "0";
  const bodyKey = limited ? "migration.asset_untracked.body_limited" : "migration.asset_untracked.body";
  try {
    await sendPushToAll(devices, {
      title: tNotification("migration.asset_untracked.title", locale),
      body: tNotification(bodyKey, locale, { asset: parsed.assetCode }),
      data: {
        eventId: meta.eventId,
        contractId: meta.contractId,
        assetCode: parsed.assetCode,
        limit: parsed.limit,
      },
    });
  } catch (err) {
    await store.release(key);
    throw err;
  }

  // Cache invalidation: bust the contract cache when detecting state-mutating
  // migration events so subsequent reads reflect the new on-chain state.
  bustContractCache(meta.contractId).catch((err: Error) => {
    console.error(
      `[asset-migration-notifier] failed to bust cache for ${meta.contractId}`,
      err.message
    );
  });

  return devices.length;
}

/** Test-only seam: swap the idempotency store (pass undefined to restore Redis). */
export const __testing = {
  setStore(next: NotifiedStore | undefined): void {
    store = next ?? redisNotifiedStore;
  },
};
