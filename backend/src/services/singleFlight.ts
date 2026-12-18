/**
 * Single-flight (request coalescing) for idempotent upstream GETs.
 *
 * Dashboard polling fans out identical Horizon reads (account, transactions,
 * payments, history pages). Without coalescing every poller issues its own
 * upstream call, multiplying Horizon load and rate-limit pressure. This
 * module wraps a client's `get` so that concurrent callers with the same
 * URL share one in-flight upstream request; the first caller is the leader
 * and everyone else attaches to its promise.
 *
 * Design notes
 * ------------
 * Threat model: GETs are idempotent, so sharing a response between callers
 * cannot change state. Callers in this codebase never pass per-request
 * config (headers, timeouts) to Horizon builders, so the URL alone is a
 * safe coalescing key; a caller that did pass divergent config could see a
 * response produced under a different config. That is accepted because no
 * such caller exists — `CallBuilder._sendNormalRequest` always invokes
 * `httpClient.get(url)` with no config.
 *
 * Data model: a `Map<url, Promise>` held in the closure of each wrapped
 * client. Entries exist only while the leader is in flight and are deleted
 * in `finally`, so the map cannot grow beyond the number of concurrent
 * distinct requests.
 *
 * Failure modes: if the leader's request rejects, every attached caller
 * receives the same rejection and the entry is removed, so the next caller
 * retries upstream rather than caching the failure. There is no timeout of
 * its own — upstream timeout behaviour is unchanged.
 */

import { metrics } from "./metrics";

type GetFn = (url: string, config?: unknown) => Promise<unknown>;

/**
 * Wrap a `get(url, config)` function with single-flight coalescing keyed by
 * URL. Concurrent calls with an identical key share the leader's promise;
 * calls arriving after the leader settles always trigger a fresh request.
 */
export function singleFlightGet<T>(
  get: (url: string, config?: unknown) => Promise<T>
): (url: string, config?: unknown) => Promise<T> {
  const inflight = new Map<string, Promise<T>>();
  return (url, config) => {
    const existing = inflight.get(url);
    if (existing) {
      metrics.horizonCoalescedGets.inc();
      return existing;
    }
    metrics.horizonInflightGets.inc();
    const promise = Promise.resolve()
      .then(() => get(url, config))
      .finally(() => {
        inflight.delete(url);
        metrics.horizonInflightGets.dec();
      });
    inflight.set(url, promise);
    return promise;
  };
}

/**
 * Patch a Horizon server's `httpClient` in place so concurrent identical
 * GETs are coalesced into one upstream request. Only `get` is wrapped —
 * POSTs (e.g. transaction submission) are never coalesced. No-ops on
 * clients without a `get` function (e.g. test doubles).
 */
export function coalesceHorizonReads(client: unknown): void {
  if (!client || typeof client !== "object") return;
  const target = client as { get?: unknown };
  if (typeof target.get !== "function") return;
  const original = (target.get as GetFn).bind(client);
  target.get = singleFlightGet(original);
}
