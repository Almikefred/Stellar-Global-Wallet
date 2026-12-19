import { Keypair } from "@stellar/stellar-sdk";
import { TtlKeeper } from "../services/ttlKeeper";

describe("TTL keeper prioritisation and fee budget (#408)", () => {
  const contractId = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4";
  const walletSafe = Keypair.random().publicKey();
  const walletMedium = Keypair.random().publicKey();
  const walletUrgent = Keypair.random().publicKey();

  it("extends wallets with the lowest remaining TTL first and enforces fee budget with an alert", async () => {
    const latestLedger = 100_000;
    const extendedOrder: string[] = [];
    const alerts: Array<{ kind: string; severity?: string }> = [];

    const liveUntilByUser = new Map<string, number>([
      [walletSafe, latestLedger + 50_000],
      [walletMedium, latestLedger + 10_000],
      [walletUrgent, latestLedger + 500],
    ]);

    let currentUser = "";
    const keeper = new TtlKeeper({
      contractId,
      listActiveWallets: async () => [walletSafe, walletMedium, walletUrgent],
      getAssetCodes: async (user) => {
        currentUser = user;
        return ["USDC"];
      },
      getLiveUntil: async (keys) => {
        const map = new Map<string, number>();
        const liveUntil = liveUntilByUser.get(currentUser)!;
        for (const k of keys) {
          map.set(k.toXDR("base64"), liveUntil);
        }
        return map;
      },
      getLatestLedger: async () => latestLedger,
      extendUserTtl: async (user) => {
        extendedOrder.push(user);
      },
      alert: async (a) => {
        alerts.push({ kind: a.kind, severity: a.severity });
      },
      alertBelowLedgers: 5_000,
      feeBudgetStroops: 200_000,
      estimateExtendFeeStroops: async () => 100_000,
    });

    const reports = await keeper.runOnce();

    // Urgent (500) and Medium (10_000) are extended first; Safe (50_000) is skipped due to budget
    expect(extendedOrder).toEqual([walletUrgent, walletMedium]);
    expect(reports.find((r) => r.user === walletSafe)?.skippedDueToBudget).toBe(true);
    expect(alerts.some((a) => a.kind === "ttl_budget_exhausted" && a.severity === "critical")).toBe(
      true
    );
  });
});
