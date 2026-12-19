import { getNetworkPassphrase } from './network';

export class NetworkMismatchError extends Error {
  readonly expected: string;
  readonly actual: string;

  constructor(expected: string, actual: string) {
    super(
      `Freighter network mismatch: expected passphrase "${expected}" but got "${actual}"`,
    );
    this.name = 'NetworkMismatchError';
    this.expected = expected;
    this.actual = actual;
  }
}

export interface FreighterApi {
  isConnected: () => Promise<{ isConnected: boolean }>;
  getPublicKey: () => Promise<string>;
  getNetwork: () => Promise<{ network: string; networkPassphrase: string }>;
  signTransaction: (
    xdr: string,
    opts?: { networkPassphrase?: string },
  ) => Promise<{ signedTxXdr: string; signerAddress?: string }>;
}

export interface FreighterAdapterOptions {
  api?: FreighterApi;
  expectedPassphrase?: string;
}

function getFreighterApi(): FreighterApi {
  const api = (globalThis as { freighterApi?: FreighterApi }).freighterApi;
  if (!api) {
    throw new Error('Freighter API is not available');
  }
  return api;
}

export async function isFreighterConnected(
  api: FreighterApi = getFreighterApi(),
): Promise<boolean> {
  const { isConnected } = await api.isConnected();
  return isConnected;
}

export async function getFreighterPublicKey(
  api: FreighterApi = getFreighterApi(),
): Promise<string> {
  return api.getPublicKey();
}

export async function assertFreighterNetwork(
  api: FreighterApi = getFreighterApi(),
  expectedPassphrase: string = getNetworkPassphrase(),
): Promise<void> {
  const { networkPassphrase } = await api.getNetwork();
  if (networkPassphrase !== expectedPassphrase) {
    throw new NetworkMismatchError(expectedPassphrase, networkPassphrase);
  }
}

export async function signFreighterTransaction(
  xdr: string,
  options: FreighterAdapterOptions = {},
): Promise<string> {
  const api = options.api ?? getFreighterApi();
  const expectedPassphrase = options.expectedPassphrase ?? getNetworkPassphrase();

  await assertFreighterNetwork(api, expectedPassphrase);

  const { signedTxXdr } = await api.signTransaction(xdr, {
    networkPassphrase: expectedPassphrase,
  });
  return signedTxXdr;
}
