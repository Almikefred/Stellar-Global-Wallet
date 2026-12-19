import {
  createOpsAlertRouter,
  createPagerDutyAdapter,
  createSlackAdapter,
  defaultSeverityForKind,
} from "../services/opsAlerts";

describe("Ops alerts multi-channel severity routing (#411)", () => {
  it("routes critical alerts to PagerDuty and Slack, and warning alerts only to Slack", async () => {
    const fetchMock = jest.fn().mockResolvedValue({ ok: true }) as unknown as typeof fetch;
    const router = createOpsAlertRouter({
      channels: [
        createSlackAdapter("https://hooks.slack.test/abc", fetchMock, "warning"),
        createPagerDutyAdapter("pd-routing-key", fetchMock, "critical"),
      ],
    });

    await router({
      kind: "ttl_near_expiry",
      severity: "warning",
      message: "Wallet TTL low",
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((fetchMock as jest.Mock).mock.calls[0][0]).toBe("https://hooks.slack.test/abc");

    await router({
      kind: "upgrade_proposed",
      severity: "critical",
      message: "Contract upgrade proposed",
    });

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect((fetchMock as jest.Mock).mock.calls[1][0]).toBe("https://hooks.slack.test/abc");
    expect((fetchMock as jest.Mock).mock.calls[2][0]).toBe(
      "https://events.pagerduty.com/v2/enqueue"
    );
  });

  it("rate-limits duplicate alerts of the same kind within the window", async () => {
    let clock = 10_000;
    const send = jest.fn().mockResolvedValue(undefined);
    const router = createOpsAlertRouter({
      channels: [{ name: "test", minSeverity: "info", send }],
      rateLimitWindowMs: 5_000,
      now: () => clock,
    });

    await router({ kind: "ttl_extend_failed", message: "first" });
    clock += 1_000;
    await router({ kind: "ttl_extend_failed", message: "suppressed" });
    clock += 5_000;
    await router({ kind: "ttl_extend_failed", message: "allowed again" });

    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0][0].message).toBe("first");
    expect(send.mock.calls[1][0].message).toBe("allowed again");
  });

  it("maps default severities for alert kinds", () => {
    expect(defaultSeverityForKind("upgrade_proposed")).toBe("critical");
    expect(defaultSeverityForKind("ttl_budget_exhausted")).toBe("critical");
    expect(defaultSeverityForKind("ttl_near_expiry")).toBe("warning");
    expect(defaultSeverityForKind("ttl_restored")).toBe("info");
  });
});
