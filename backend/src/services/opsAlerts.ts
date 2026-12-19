/**
 * Ops alert channel shared by background jobs (#185 TTL keeper, #186
 * upgrade watcher, #411 multi-channel severity routing). Every alert is
 * logged as one structured JSON line and routed to configured adapters
 * (Slack, PagerDuty, generic webhook) based on severity and rate limits.
 * Delivery failures are logged and swallowed — an alerting outage must
 * never crash a worker.
 */
import { config } from "../config";

export type OpsAlertSeverity = "info" | "warning" | "critical";

const SEVERITY_RANK: Record<OpsAlertSeverity, number> = {
  info: 0,
  warning: 1,
  critical: 2,
};

export type OpsAlertKind =
  | "ttl_near_expiry"
  | "ttl_extend_failed"
  | "ttl_restored"
  | "ttl_budget_exhausted"
  | "upgrade_proposed"
  | "upgrade_executed"
  | "upgrade_wasm_missing"
  | "channel_pool_exhausted"
  | "channel_topup_failed"
  | "channel_fee_bump_failed"
  | "fee_sponsor_budget_alert"
  | "fee_sponsor_abuse_blocked";

export interface OpsAlert {
  kind: OpsAlertKind;
  message: string;
  severity?: OpsAlertSeverity;
  details?: Record<string, unknown>;
}

export interface ResolvedOpsAlert extends OpsAlert {
  severity: OpsAlertSeverity;
}

export type OpsAlertSink = (alert: OpsAlert) => Promise<void>;

export interface OpsAlertChannel {
  name: string;
  minSeverity: OpsAlertSeverity;
  send(alert: ResolvedOpsAlert): Promise<void>;
}

export interface OpsAlertRouterOptions {
  channels: OpsAlertChannel[];
  /** Suppress duplicate alerts of the same kind per channel within this window (ms). */
  rateLimitWindowMs?: number;
  now?: () => number;
}

const CRITICAL_KINDS = new Set<OpsAlertKind>([
  "upgrade_proposed",
  "upgrade_wasm_missing",
  "channel_pool_exhausted",
  "ttl_budget_exhausted",
]);

const INFO_KINDS = new Set<OpsAlertKind>(["ttl_restored", "upgrade_executed"]);

export function defaultSeverityForKind(kind: OpsAlertKind): OpsAlertSeverity {
  if (CRITICAL_KINDS.has(kind)) return "critical";
  if (INFO_KINDS.has(kind)) return "info";
  return "warning";
}

export function createSlackAdapter(
  webhookUrl: string,
  fetchImpl: typeof fetch = fetch,
  minSeverity: OpsAlertSeverity = "warning"
): OpsAlertChannel {
  return {
    name: "slack",
    minSeverity,
    async send(alert) {
      await fetchImpl(webhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text: `[${alert.severity.toUpperCase()}][${alert.kind}] ${alert.message}`,
          ...alert,
        }),
      });
    },
  };
}

export function createPagerDutyAdapter(
  routingKey: string,
  fetchImpl: typeof fetch = fetch,
  minSeverity: OpsAlertSeverity = "critical",
  eventsUrl = "https://events.pagerduty.com/v2/enqueue"
): OpsAlertChannel {
  return {
    name: "pagerduty",
    minSeverity,
    async send(alert) {
      await fetchImpl(eventsUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          routing_key: routingKey,
          event_action: "trigger",
          dedup_key: `stellar-global-wallet:${alert.kind}`,
          payload: {
            summary: `[${alert.kind}] ${alert.message}`,
            severity: alert.severity,
            source: "stellar-global-wallet",
            custom_details: alert.details ?? {},
          },
        }),
      });
    },
  };
}

export function createOpsAlertRouter(options: OpsAlertRouterOptions): OpsAlertSink {
  const rateLimitWindowMs = options.rateLimitWindowMs ?? 0;
  const now = options.now ?? (() => Date.now());
  const lastSent = new Map<string, number>();

  return async (alert) => {
    const resolved: ResolvedOpsAlert = {
      ...alert,
      severity: alert.severity ?? defaultSeverityForKind(alert.kind),
    };
    console.warn(JSON.stringify({ level: "alert", at: new Date(now()).toISOString(), ...resolved }));

    const alertRank = SEVERITY_RANK[resolved.severity];
    const currentMs = now();

    for (const channel of options.channels) {
      if (alertRank < SEVERITY_RANK[channel.minSeverity]) continue;

      const rateKey = `${channel.name}:${resolved.kind}`;
      if (rateLimitWindowMs > 0) {
        const prev = lastSent.get(rateKey);
        if (prev !== undefined && currentMs - prev < rateLimitWindowMs) {
          continue;
        }
        lastSent.set(rateKey, currentMs);
      }

      try {
        await channel.send(resolved);
      } catch (err) {
        console.error(`[ops-alerts] ${channel.name} delivery failed`, (err as Error).message);
      }
    }
  };
}

export function createOpsAlertSink(
  webhookUrl: string | undefined = config.OPS_ALERT_WEBHOOK_URL,
  fetchImpl: typeof fetch = fetch
): OpsAlertSink {
  const channels: OpsAlertChannel[] = [];
  const slackUrl = process.env.OPS_ALERT_SLACK_WEBHOOK_URL ?? webhookUrl;
  const pagerDutyKey = process.env.OPS_ALERT_PAGERDUTY_ROUTING_KEY;

  if (slackUrl) {
    channels.push(createSlackAdapter(slackUrl, fetchImpl, "info"));
  }
  if (pagerDutyKey) {
    channels.push(createPagerDutyAdapter(pagerDutyKey, fetchImpl, "critical"));
  }

  return createOpsAlertRouter({ channels });
}