import { describe, it, expect, vi, afterEach } from 'vitest';
import { SdkClient, SdkTimeoutError } from './client';

describe('SdkClient request timeout and abort support', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('throws a typed SdkTimeoutError when a request exceeds the timeout', async () => {
    const client = new SdkClient({ baseUrl: 'https://example.test' });

    vi.spyOn(globalThis, 'fetch').mockImplementation(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('The operation was aborted.', 'AbortError'));
          });
        }),
    );

    await expect(
      client.request('/slow', { timeoutMs: 10 }),
    ).rejects.toBeInstanceOf(SdkTimeoutError);
  });

  it('passes an AbortSignal through to fetch and aborts the in-flight request', async () => {
    const client = new SdkClient({ baseUrl: 'https://example.test' });
    const controller = new AbortController();

    let capturedSignal: AbortSignal | undefined;
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      (_input: RequestInfo | URL, init?: RequestInit) => {
        capturedSignal = init?.signal ?? undefined;
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('The operation was aborted.', 'AbortError'));
          });
        });
      },
    );

    const promise = client.request('/slow', { signal: controller.signal });
    controller.abort();

    await expect(promise).rejects.toThrow();
    expect(capturedSignal).toBeDefined();
    expect(capturedSignal?.aborted).toBe(true);
  });

  it('resolves normally when the request completes before the timeout', async () => {
    const client = new SdkClient({ baseUrl: 'https://example.test' });

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    await expect(
      client.request('/fast', { timeoutMs: 1000 }),
    ).resolves.toEqual({ ok: true });
  });
});
