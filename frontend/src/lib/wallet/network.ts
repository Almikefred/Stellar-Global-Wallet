import { networkFromPassphrase, NETWORK_LABELS } from "@/lib/stellar/network";
import { WalletError, type WalletAdapter, type WalletNetwork } from "./types";

export interface NetworkCheck {
  ok: boolean;
  wallet: WalletNetwork;
  /** Human-readable name of the wallet's network. */
  walletLabel: string;
}

/** Typed error thrown when a wallet's network passphrase differs from the expected one. */
export class NetworkMismatchError extends WalletError {
  readonly expectedPassphrase: string;
  readonly actualPassphrase: string;
  readonly walletLabel: string;

  constructor(adapterName: string, expectedPassphrase: string, actualPassphrase: string, walletLabel: string) {
    const expected = networkFromPassphrase(expectedPassphrase);
    super(
      "WRONG_NETWORK",
      `${adapterName} is on ${walletLabel}. Switch it to ${expected ? NETWORK_LABELS[expected] : "the expected network"} and try again.`,
    );
    this.name = "NetworkMismatchError";
    this.expectedPassphrase = expectedPassphrase;
    this.actualPassphrase = actualPassphrase;
    this.walletLabel = walletLabel;
  }
}

/** Compare the wallet's network with the passphrase the app/backend expects. */
export async function checkWalletNetwork(adapter: WalletAdapter, expectedPassphrase: string): Promise<NetworkCheck> {
  const wallet = await adapter.getNetwork();
  const known = networkFromPassphrase(wallet.networkPassphrase);
  return {
    ok: wallet.networkPassphrase === expectedPassphrase,
    wallet,
    walletLabel: known ? NETWORK_LABELS[known] : wallet.network || "a custom network",
  };
}

/** Throws NetworkMismatchError when the wallet is on another network. */
export async function assertWalletNetwork(adapter: WalletAdapter, expectedPassphrase: string): Promise<void> {
  const check = await checkWalletNetwork(adapter, expectedPassphrase);
  if (!check.ok) {
    throw new NetworkMismatchError(
      adapter.name,
      expectedPassphrase,
      check.wallet.networkPassphrase,
      check.walletLabel,
    );
  }
}
