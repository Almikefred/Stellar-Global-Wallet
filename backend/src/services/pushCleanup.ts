/**
 * Push notification cleanup worker (#124).
 *
 * Runs periodically to:
 *   - Prune expired Expo tokens (based on expires_at)
 *   - Process Expo push receipts (stored ticket ids) and prune tokens whose
 *     receipt reports DeviceNotRegistered
 *
 * Start this worker in index.ts alongside startPaymentNotifier().
 */

import { pool } from "../db";
import { getValidDevicesForAccount, pruneInvalidTokens } from "./deviceRegistry";
import { sendPush, fetchExpoReceipts, EXPO_RECEIPT_BATCH, ExpoReceipt } from "./pushSender";
import { metrics } from "./metrics";

const CLEANUP_INTERVAL_MS = 60 * 60 * 1000; // Every hour
/** Expo recommends waiting ~15 minutes before fetching receipts. */
const RECEIPT_MIN_AGE_MINUTES = 15;
/** Receipts are only kept by Expo for ~24h; drop older tickets. */
const RECEIPT_MAX_AGE_HOURS = 24;

/**
 * Starts the push notification cleanup worker. This function never returns
 * (it loops forever, sleeping between runs). Call it once at startup
 * from index.ts.
 */
export async function startPushCleanupWorker(): Promise<void> {
  console.log("[push-cleanup] starting");

  // eslint-disable-next-line no-constant-condition
  while (true) {
    try {
      await runCleanup();
    } catch (err) {
      console.error("[push-cleanup] error during cleanup", (err as Error).message);
    }
    await sleep(CLEANUP_INTERVAL_MS);
  }
}

async function runCleanup(): Promise<void> {
  // Prune expired tokens
  const expired = await pruneExpiredTokens();
  console.log(`[push-cleanup] pruned ${expired} expired token(s)`);

  const { processed, pruned } = await processPendingReceipts();
  console.log(`[push-cleanup] processed ${processed} receipt(s), pruned ${pruned} token(s)`);
}

/** True when an Expo receipt means the token is dead and must be removed. */
export function isDeviceNotRegistered(receipt: ExpoReceipt | undefined): boolean {
  return !!receipt && receipt.status === "error" && receipt.details?.error === "DeviceNotRegistered";
}

/**
 * Fetches receipts for stored push tickets in batches and prunes tokens
 * whose receipt reports DeviceNotRegistered. Processed tickets and tickets
 * older than Expo's retention window are deleted.
 */
export async function processPendingReceipts(
  fetchReceipts: (ids: string[]) => Promise<Record<string, ExpoReceipt>> = fetchExpoReceipts
): Promise<{ processed: number; pruned: number }> {
  let processed = 0;
  let pruned = 0;

  await pool.query(
    `DELETE FROM push_tickets WHERE created_at < NOW() - ($1 || ' hours')::interval`,
    [String(RECEIPT_MAX_AGE_HOURS)]
  );

  const { rows } = await pool.query<{ ticket_id: string; account: string; token: string }>(
    `SELECT ticket_id, account, token FROM push_tickets
     WHERE created_at < NOW() - ($1 || ' minutes')::interval
     ORDER BY created_at ASC`,
    [String(RECEIPT_MIN_AGE_MINUTES)]
  );

  for (let i = 0; i < rows.length; i += EXPO_RECEIPT_BATCH) {
    const batch = rows.slice(i, i + EXPO_RECEIPT_BATCH);
    let receipts: Record<string, ExpoReceipt>;
    try {
      receipts = await fetchReceipts(batch.map((r) => r.ticket_id));
    } catch (err) {
      console.error("[push-cleanup] receipt fetch failed", (err as Error).message);
      continue; // retry on the next run
    }

    const done: string[] = [];
    const deadByAccount = new Map<string, string[]>();
    for (const row of batch) {
      const receipt = receipts[row.ticket_id];
      if (!receipt) continue; // not ready yet
      done.push(row.ticket_id);
      if (isDeviceNotRegistered(receipt)) {
        const list = deadByAccount.get(row.account) ?? [];
        list.push(row.token);
        deadByAccount.set(row.account, list);
      } else if (receipt.status === "error") {
        console.warn(
          `[push-cleanup] receipt error for ticket ${row.ticket_id}: ${receipt.details?.error ?? receipt.message}`
        );
      }
    }

    for (const [account, tokens] of deadByAccount) {
      const n = await pruneInvalidTokens(account, tokens);
      pruned += n;
      if (n > 0) metrics.pushTokensPruned.inc({ platform: "expo" }, n);
    }

    if (done.length > 0) {
      await pool.query(`DELETE FROM push_tickets WHERE ticket_id = ANY($1)`, [done]);
    }
    processed += done.length;
  }

  return { processed, pruned };
}

/**
 * Prunes tokens that have expired (expires_at < NOW).
 * Returns count of pruned tokens.
 */
async function pruneExpiredTokens(): Promise<number> {
  const { rowCount } = await pool.query(
    `DELETE FROM devices WHERE expires_at IS NOT NULL AND expires_at < NOW()`
  );
  const count = (rowCount ?? 0);
  if (count > 0) {
    metrics.pushTokensExpired.inc({ platform: "expo" }, count);
  }
  return count;
}

/**
 * Process a batch of devices to check for invalid tokens.
 * This would integrate with Expo's receipt system if we stored them.
 */
export async function processReceiptsForDevices(
  devices: Array<{ id: string; account: string; token: string; platform: string }>
): Promise<{ pruned: string[]; failed: string[] }> {
  const pruned: string[] = [];
  const failed: string[] = [];

  for (const device of devices) {
    if (device.platform !== "expo") continue;

    // Simulate a delivery check
    try {
      const deviceObj = {
        id: device.id,
        account: device.account,
        platform: device.platform as "expo",
        token: device.token,
        locale: "en",
        createdAt: new Date(),
        lastSeenAt: new Date(),
        expiresAt: null,
      };

      // Send a minimal "ping" notification
      const result = await sendPush(deviceObj, {
        title: "Ping",
        body: "Verify this device still receives notifications",
      });

      if (!result.success) {
        failed.push(device.token);
        if (result.pruned) pruned.push(...result.pruned);
      }
    } catch (err) {
      console.error(`[push-cleanup] error checking device ${device.id}`, (err as Error).message);
      failed.push(device.token);
    }
  }

  return { pruned, failed };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
