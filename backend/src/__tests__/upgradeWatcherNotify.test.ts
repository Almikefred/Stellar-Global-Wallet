import {
  UpgradeWatcher,
  getPendingUpgradeConfig,
  setActiveUpgradeWatcher,
} from "../services/upgradeWatcher";

describe("Upgrade watcher user notifications (#409)", () => {
  afterEach(() => {
    setActiveUpgradeWatcher(null);
  });

  it("notifies users when an upgrade proposal is observed and exposes pending upgrade config", async () => {
    const alert = jest.fn().mockResolvedValue(undefined);
    const notifyUsers = jest.fn().mockResolvedValue(undefined);

    const watcher = new UpgradeWatcher({
      contractId: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4",
      fetchEvents: jest.fn().mockResolvedValue({ events: [], latestLedger: 1000 }),
      alert,
      notifyUsers,
    });
    setActiveUpgradeWatcher(watcher);

    await watcher.handle({
      kind: "proposed",
      eventId: "ev-1",
      ledger: 1000,
      actor: "GADMIN",
      wasmHash: "deadbeef",
      readyAtLedger: 52840,
    });

    expect(alert).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "upgrade_proposed", severity: "critical" })
    );
    expect(notifyUsers).toHaveBeenCalledTimes(1);
    expect(notifyUsers).toHaveBeenCalledWith(
      expect.objectContaining({
        contractId: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4",
        eventId: "ev-1",
        wasmHash: "deadbeef",
        readyAtLedger: 52840,
      })
    );

    const pendingConfig = getPendingUpgradeConfig();
    expect(pendingConfig).not.toBeNull();
    expect(pendingConfig?.wasmHash).toBe("deadbeef");
    expect(pendingConfig?.readyAtLedger).toBe(52840);
  });
});
