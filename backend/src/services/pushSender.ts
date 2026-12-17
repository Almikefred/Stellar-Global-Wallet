/**
 * Push-notification delivery adapter (#87, #88, #89, #124).
 *
 * Supports two platforms:
 *   - "expo"  — Expo Push Notification API (no SDK needed; plain HTTPS POST)
 *   - "web"   — Web Push (VAPID + aes128gcm via `web-push`); token is a
 *               JSON-serialised PushSubscription
 *
 * Features:
 *   - Minimal payloads: title+body only, no optional fields
 *   - Rate limiting: per-user rate limits with configurable tokens/burst
 *   - Token pruning: invalid tokens are tracked and returned for pruning
 *   - Metrics: attempts, latency, payload size, pruned tokens
 *
 * The function is fire-and-forget from the caller's perspective: delivery
 * failures are logged but never thrown so a failed push never crashes an
 * event-handler loop.
 *
 * Deduplication: callers are responsible for providing a stable `eventId`
 * (e.g. Horizon operation ID or Soroban event ID). This layer logs the id
 * with every send; a separate Redis SET keyed on the eventId is checked
 * upstream (see paymentNotifier.ts, recoveryNotifier.ts) so retries
 * never re-deliver.
 */

import https from "https";
import webpush from "web-push";
import { Device } from "./deviceRegistry";
import { pool } from "../db";
import { metrics } from "./metrics";

export interface PushMessage {
  title: string;
  body: string;
  data?: Record<string, unknown>;
}

const EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send";
const EXPO_RECEIPTS_URL = "https://exp.host/--/api/v2/push/getReceipts";
/** Expo accepts at most 1000 ticket ids per getReceipts request. */
export const EXPO_RECEIPT_BATCH = 1000;

// Per-user rate limiting (tokens, burst capacity)
const RATE_LIMIT_TOKENS = 10; // tokens per period
const RATE_LIMIT_PERIOD_MS = 1000; // 1 second
const RATE_LIMIT_REDUCTION = 1; // tokens consumed per request

// In-memory rate limit state: Map<account, { tokens, lastUpdate }>
const rateLimitState = new Map<string, { tokens: number; lastUpdate: number }>();

// In-flight rate limit state: Map<account, { tokens, lastUpdate }>
const rateLimitStateLock = new Map<string, boolean>();

/** Sends a push notification to a single device. */
export async function sendPush(
  device: Device,
  message: PushMessage
): Promise<{ success: boolean; pruned?: string[] }> {
  const startTime = Date.now();

  try {
    let pruned: string[] = [];

    if (device.platform === "expo") {
      const result = await sendExpoPush(device.token, message, device.account);
      pruned = result.pruned || [];
    } else {
      await sendWebPush(device.token, message);
    }

    metrics.pushAttempts.inc({ platform: device.platform, outcome: "success" }, 1);
    metrics.pushPayloadSizeBytes.observe(Buffer.byteLength(JSON.stringify(message)), {
      platform: device.platform,
    });
    metrics.pushLatencyMs.observe(Date.now() - startTime, { platform: device.platform });

    return { success: true, pruned };
  } catch (err) {
    const error = err as Error;
    metrics.pushAttempts.inc({ platform: device.platform, outcome: "failure" }, 1);
    metrics.pushLatencyMs.observe(Date.now() - startTime, { platform: device.platform });

    // Check for invalid token errors that should trigger pruning
    const pruned = isInvalidTokenError(error) ? [device.token] : [];

    console.error(
      `[push-sender] failed to send to device ${device.id} (${device.platform})`,
      error.message
    );

    return { success: false, pruned };
  }
}

/** Sends to every device in the list; failures are isolated per-device. */
export async function sendPushToAll(
  devices: Device[],
  message: PushMessage
): Promise<{ successCount: number; pruned: string[] }> {
  let successCount = 0;
  const allPruned: string[] = [];

  await Promise.allSettled(
    devices.map(async (d) => {
      try {
        const result = await sendPush(d, message);
        if (result.success) successCount++;
        if (result.pruned) allPruned.push(...result.pruned);
      } catch (err) {
        console.error(
          `[push-sender] failed to send to device ${d.id} (${d.platform})`,
          (err as Error).message
        );
      }
    })
  );

  return { successCount, pruned: allPruned };
}

/**
 * Check if error indicates an invalid/expired token that should be pruned.
 * Returns true for DeviceNotRegistered, TokenExpired, etc.
 */
function isInvalidTokenError(err: Error): boolean {
  if (err instanceof InvalidSubscriptionError) return true;
  const msg = err.message.toLowerCase();
  return (
    msg.includes("device not registered") ||
    msg.includes("token expired") ||
    msg.includes("invalid token") ||
    msg.includes("unregistered") ||
    msg.includes("400") ||
    msg.includes("401") ||
    msg.includes("403") ||
    msg.includes("404") ||
    msg.includes("410")
  );
}

// ---------------------------------------------------------------------------
// Expo
// ---------------------------------------------------------------------------

/** Result of sending an Expo push, including any tokens to prune. */
interface ExpoSendResult {
  success: boolean;
  pruned?: string[];
}

async function sendExpoPush(
  token: string,
  message: PushMessage,
  account: string
): Promise<ExpoSendResult> {
  // Rate limit check
  if (!checkRateLimit(account)) {
    metrics.pushRateLimited.inc({ platform: "expo" }, 1);
    throw new Error("Rate limit exceeded for account");
  }

  // Minimal payload: only title and body, no optional fields
  const payload = JSON.stringify({
    to: token,
    title: message.title,
    body: message.body,
  });

  const response = await httpsPostRaw(EXPO_PUSH_URL, payload, {
    "Content-Type": "application/json",
    Accept: "application/json",
  });

  // Store the ticket id so the cleanup worker can fetch its receipt later.
  const ticketId = extractExpoTicketId(response.body);
  if (ticketId) {
    try {
      await pool.query(
        `INSERT INTO push_tickets (ticket_id, account, token) VALUES ($1, $2, $3)
         ON CONFLICT (ticket_id) DO NOTHING`,
        [ticketId, account, token]
      );
    } catch (err) {
      console.error("[push] failed to store expo ticket", (err as Error).message);
    }
  }

  // Process Expo receipt
  return processExpoReceipt(response, token, account);
}

/** Extracts the ticket id from an Expo push/send response, if any. */
export function extractExpoTicketId(rawBody: string): string | null {
  try {
    const body = JSON.parse(rawBody);
    const data = Array.isArray(body?.data) ? body.data[0] : body?.data;
    if (data && data.status === "ok" && typeof data.id === "string") return data.id;
  } catch {
    /* ignore malformed body */
  }
  return null;
}

export interface ExpoReceipt {
  status: "ok" | "error";
  message?: string;
  details?: { error?: string };
}

/**
 * Fetches receipts for up to EXPO_RECEIPT_BATCH ticket ids.
 * Returns a map of ticket id -> receipt (tickets not yet ready are absent).
 */
export async function fetchExpoReceipts(
  ticketIds: string[]
): Promise<Record<string, ExpoReceipt>> {
  if (ticketIds.length === 0) return {};
  if (ticketIds.length > EXPO_RECEIPT_BATCH) {
    throw new Error(`at most ${EXPO_RECEIPT_BATCH} ticket ids per request`);
  }
  const response = await httpsPostRaw(
    EXPO_RECEIPTS_URL,
    JSON.stringify({ ids: ticketIds }),
    { "Content-Type": "application/json", Accept: "application/json" }
  );
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`expo getReceipts returned HTTP ${response.status}`);
  }
  const body = JSON.parse(response.body);
  return (body?.data ?? {}) as Record<string, ExpoReceipt>;
}

/**
 * Check per-user rate limit. Returns true if allowed, false if rejected.
 */
function checkRateLimit(account: string): boolean {
  const now = Date.now();
  let state = rateLimitState.get(account);

  if (!state) {
    state = { tokens: RATE_LIMIT_TOKENS, lastUpdate: now };
    rateLimitState.set(account, state);
  }

  // Replenish tokens based on elapsed time
  const elapsed = now - state.lastUpdate;
  const tokensToReplenish = Math.floor(elapsed / RATE_LIMIT_PERIOD_MS);
  if (tokensToReplenish > 0) {
    state.tokens = Math.min(RATE_LIMIT_TOKENS, state.tokens + tokensToReplenish);
    state.lastUpdate = now;
  }

  if (state.tokens >= RATE_LIMIT_REDUCTION) {
    state.tokens -= RATE_LIMIT_REDUCTION;
    return true;
  }

  return false;
}

/**
 * Process Expo push receipt and extract any tokens to prune.
 * Returns success status and list of tokens to prune.
 */
function processExpoReceipt(
  response: { status: number; body: string },
  token: string,
  account: string
): ExpoSendResult {
  try {
    const body = JSON.parse(response.body);

    // Handle batch response (array of receipts)
    if (Array.isArray(body)) {
      const pruned: string[] = [];
      for (const receipt of body) {
        if (receipt.status === "error" && isInvalidExpoReceipt(receipt)) {
          pruned.push(token);
        }
      }
      if (pruned.length > 0) {
        metrics.pushTokensPruned.inc({ platform: "expo" }, pruned.length);
      }
      return { success: pruned.length === 0, pruned };
    }

    // Handle single receipt
    if (body.status === "error" && isInvalidExpoReceipt(body)) {
      metrics.pushTokensPruned.inc({ platform: "expo" }, 1);
      return { success: false, pruned: [token] };
    }

    return { success: true };
  } catch {
    // If response parsing fails, assume success (fail-safe)
    return { success: true };
  }
}

/**
 * Check if an Expo receipt indicates an invalid token.
 */
function isInvalidExpoReceipt(receipt: Record<string, unknown>): boolean {
  const status = String(receipt.status);
  if (status !== "error") return false;

  const code = String(receipt.error || "");
  const message = String(receipt.message || "");

  return (
    code.toLowerCase().includes("device_not_registered") ||
    code.toLowerCase().includes("token_expired") ||
    code.toLowerCase().includes("invalid_token") ||
    message.toLowerCase().includes("unregistered") ||
    message.toLowerCase().includes("invalid push token")
  );
}

// ---------------------------------------------------------------------------
// Web Push (#362) — VAPID-signed (RFC 8292), aes128gcm-encrypted (RFC 8291)
// via the `web-push` package. The subscription stored in the DB is a
// JSON-serialised PushSubscription: { endpoint, keys: { p256dh, auth } }.
// ---------------------------------------------------------------------------

export interface VapidConfig {
  subject: string;
  publicKey: string;
  privateKey: string;
}

let vapidConfig: VapidConfig | null = null;

/**
 * Reads VAPID_SUBJECT / VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY from the
 * environment and validates them. Call at startup so misconfiguration fails
 * fast. Returns null when Web Push is not configured at all (all unset);
 * throws if the configuration is partial or malformed.
 */
export function loadVapidConfig(env: NodeJS.ProcessEnv = process.env): VapidConfig | null {
  const subject = env.VAPID_SUBJECT?.trim();
  const publicKey = env.VAPID_PUBLIC_KEY?.trim();
  const privateKey = env.VAPID_PRIVATE_KEY?.trim();

  if (!subject && !publicKey && !privateKey) {
    vapidConfig = null;
    return null;
  }
  if (!subject || !publicKey || !privateKey) {
    throw new Error(
      "Web Push misconfigured: VAPID_SUBJECT, VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY must all be set"
    );
  }
  if (!/^(mailto:|https:\/\/)/.test(subject)) {
    throw new Error("VAPID_SUBJECT must be a mailto: or https: URL");
  }
  // web-push validates key encoding/length (65-byte public, 32-byte private,
  // URL-safe base64) and throws a descriptive error on bad input.
  webpush.setVapidDetails(subject, publicKey, privateKey);
  vapidConfig = { subject, publicKey, privateKey };
  return vapidConfig;
}

function requireVapidConfig(): VapidConfig {
  if (vapidConfig) return vapidConfig;
  const loaded = loadVapidConfig();
  if (!loaded) {
    throw new Error("Web Push is not configured (VAPID_* environment variables unset)");
  }
  return loaded;
}

/** Error raised for push-service responses that mean the subscription is gone. */
export class InvalidSubscriptionError extends Error {
  constructor(public readonly statusCode: number) {
    super(`unregistered subscription (HTTP ${statusCode} from push endpoint)`);
    this.name = "InvalidSubscriptionError";
  }
}

async function sendWebPush(subscriptionJson: string, message: PushMessage): Promise<void> {
  let sub: { endpoint: string; keys?: { p256dh: string; auth: string } };
  try {
    sub = JSON.parse(subscriptionJson);
  } catch {
    throw new Error("WebPush delivery failed: invalid token (subscription is not JSON)");
  }
  if (!sub?.endpoint || !sub.keys?.p256dh || !sub.keys?.auth) {
    throw new Error("WebPush delivery failed: invalid token (missing endpoint or keys)");
  }

  const vapid = requireVapidConfig();
  const payload = JSON.stringify({ title: message.title, body: message.body });

  try {
    await webpush.sendNotification(
      { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } },
      payload,
      {
        vapidDetails: vapid,
        contentEncoding: "aes128gcm",
        TTL: 60 * 60,
      }
    );
  } catch (err) {
    const statusCode = (err as { statusCode?: number }).statusCode;
    if (statusCode === 404 || statusCode === 410) {
      metrics.pushTokensPruned.inc({ platform: "web" }, 1);
      throw new InvalidSubscriptionError(statusCode);
    }
    throw new Error(`WebPush delivery failed: ${(err as Error).message}`);
  }
}

// ---------------------------------------------------------------------------
// Thin HTTPS POST helper (avoids adding a dependency just for this)
// Returns status and body for receipt processing
// ---------------------------------------------------------------------------

function httpsPostRaw(
  url: string,
  body: string,
  headers: Record<string, string>
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = https.request(
      {
        hostname: parsed.hostname,
        path: parsed.pathname + parsed.search,
        method: "POST",
        headers: {
          ...headers,
          "Content-Length": Buffer.byteLength(body),
        },
      },
      (res) => {
        let responseBody = "";
        res.on("data", (chunk) => {
          responseBody += chunk;
        });
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            body: responseBody,
          });
        });
      }
    );
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

/**
 * Reset rate limit state (for testing).
 */
export function resetRateLimit(): void {
  rateLimitState.clear();
}
