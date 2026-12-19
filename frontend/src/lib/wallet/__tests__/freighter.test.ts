import {
  NetworkMismatchError,
  assertFreighterNetwork,
  signFreighterTransaction,
  type FreighterApi,
} from '../freighter';

function createMockApi(
  networkPassphrase: string,
  signTransaction = jest.fn(async (xdr: string) => ({ signedTxXdr: xdr })),
): FreighterApi {
  return {
    isConnected: jest.fn(async () => ({ isConnected: true })),
    getPublicKey: jest.fn(async () => 'GABC'),
    getNetwork: jest.fn(async () => ({
      network: 'TESTNET',
      networkPassphrase,
    })),
    signTransaction,
  };
}

describe('freighter adapter network mismatch handling', () => {
  const expected = 'Test SDF Network ; September 2015';
  const actual = 'Public Global Stellar Network ; September 2015';

  it('throws NetworkMismatchError when passphrases differ', async () => {
    const api = createMockApi(actual);

    await expect(assertFreighterNetwork(api, expected)).rejects.toBeInstanceOf(
      NetworkMismatchError,
    );
  });

  it('blocks signing and does not call signTransaction on mismatch', async () => {
    const signTransaction = jest.fn(async (xdr: string) => ({
      signedTxXdr: xdr,
    }));
    const api = createMockApi(actual, signTransaction);

    await expect(
      signFreighterTransaction('AAAA', { api, expectedPassphrase: expected }),
    ).rejects.toBeInstanceOf(NetworkMismatchError);
    expect(signTransaction).not.toHaveBeenCalled();
  });

  it('signs when passphrases match', async () => {
    const api = createMockApi(expected);

    await expect(
      signFreighterTransaction('AAAA', { api, expectedPassphrase: expected }),
    ).resolves.toBe('AAAA');
    expect(api.signTransaction).toHaveBeenCalledWith('AAAA', {
      networkPassphrase: expected,
    });
  });
});
