import { config } from "../config";

/**
 * Builds a network-scoped Redis key to prevent cross-network key collisions
 * between testnet, mainnet, or local environments.
 *
 * Example:
 *   scopedKey("soroban-cache:C123:method") => "orbit-wal:testnet:soroban-cache:C123:method"
 */
export function scopedKey(key: string, network: string = config.STELLAR_NETWORK): string {
  // Strip any existing "orbit-wal:" prefix if present before tagging
  const cleanKey = key.startsWith("orbit-wal:") ? key.slice("orbit-wal:".length) : key;
  return `orbit-wal:${network}:${cleanKey}`;
}

/**
 * Returns the current active network identifier.
 */
export function currentNetwork(): string {
  return config.STELLAR_NETWORK;
}

/**
 * Error thrown when an envelope targets a network other than the active one.
 */
export class NetworkMismatchError extends Error {
  readonly code = "NETWORK_MISMATCH";
  readonly expected: string;
  readonly actual: string;

  constructor(actual: string, expected: string = config.STELLAR_NETWORK) {
    super(`Network mismatch: expected "${expected}" but received "${actual}"`);
    this.name = "NetworkMismatchError";
    this.expected = expected;
    this.actual = actual;
  }
}

/**
 * Asserts that the given network matches the active network, throwing a
 * NetworkMismatchError otherwise. Use on every submit path to refuse
 * mixed-network requests (e.g. a testnet envelope submitted to mainnet).
 */
export function assertNetwork(network: string | undefined | null, expected: string = config.STELLAR_NETWORK): void {
  if (!network || network !== expected) {
    throw new NetworkMismatchError(network ?? "<missing>", expected);
  }
}

/**
 * Returns true when the given network matches the active network.
 */
export function isNetworkMatch(network: string | undefined | null, expected: string = config.STELLAR_NETWORK): boolean {
  return !!network && network === expected;
}
