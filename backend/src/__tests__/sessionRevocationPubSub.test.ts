import { SESSION_REVOKED_CHANNEL, SessionStore } from "../services/sessionStore";

/**
 * Two SessionStore instances sharing one fake Redis (key/value, sets and
 * pub/sub), standing in for two API instances behind a load balancer (#406).
 */
function fakeRedis() {
  const kv = new Map<string, string>();
  const sets = new Map<string, Set<string>>();
  const subscribers = new Map<string, Array<(msg: string) => void>>();
  const published: Array<[string, string]> = [];
  let pubsubUp = true;

  const subscriber = () => ({
    on: () => undefined,
    connect: async () => {
      if (!pubsubUp) throw new Error("ECONNREFUSED");
    },
    subscribe: async (channel: string, fn: (msg: string) => void) => {
      subscribers.set(channel, [...(subscribers.get(channel) ?? []), fn]);
    },
  });

  const client = {
    isOpen: true,
    get: async (k: string) => kv.get(k) ?? null,
    set: async (k: string, v: string) => (kv.set(k, v), "OK"),
    del: async (k: string) => (kv.delete(k), 1),
    sAdd: async (k: string, v: string) => {
      if (!sets.has(k)) sets.set(k, new Set());
      sets.get(k)!.add(v);
      return 1;
    },
    sRem: async (k: string, v: string) => (sets.get(k)?.delete(v), 1),
    sMembers: async (k: string) => Array.from(sets.get(k) ?? []),
    publish: async (channel: string, msg: string) => {
      published.push([channel, msg]);
      if (pubsubUp) (subscribers.get(channel) ?? []).forEach((fn) => fn(msg));
      return 1;
    },
    duplicate: subscriber,
  };

  return {
    client,
    published,
    setPubSub(up: boolean) {
      pubsubUp = up;
    },
  };
}

function instance(redis: ReturnType<typeof fakeRedis>): SessionStore {
  const store = new SessionStore("redis://fake");
  // @ts-expect-error injecting the shared fake client
  store.getClient = async () => redis.client;
  return store;
}

describe("session revocation across instances (#406)", () => {
  afterEach(() => jest.useRealTimers());

  it("rejects a revoked session on another instance immediately, before its cache expires", async () => {
    const redis = fakeRedis();
    const a = instance(redis);
    const b = instance(redis);
    const session = await a.createSession({ sub: "GUSER" });

    // B checks first, caching "not revoked" for up to 1s.
    expect(await b.isSessionRevoked("GUSER", session.id)).toBe(false);

    await a.revokeSession("GUSER", session.id);

    expect(redis.published).toContainEqual([SESSION_REVOKED_CHANNEL, session.id]);
    expect(await b.isSessionRevoked("GUSER", session.id)).toBe(true);
  });

  it("revokeAllSessions reaches every other instance", async () => {
    const redis = fakeRedis();
    const a = instance(redis);
    const b = instance(redis);
    const s1 = await a.createSession({ sub: "GUSER" });
    const s2 = await a.createSession({ sub: "GUSER" });
    await b.isSessionRevoked("GUSER", s1.id);
    await b.isSessionRevoked("GUSER", s2.id);

    await a.revokeAllSessions("GUSER");

    expect(await b.isSessionRevoked("GUSER", s1.id)).toBe(true);
    expect(await b.isSessionRevoked("GUSER", s2.id)).toBe(true);
  });

  it("without pub/sub, a stale 'not revoked' entry lasts at most 1s", async () => {
    jest.useFakeTimers({ now: 1_000_000 });
    const redis = fakeRedis();
    redis.setPubSub(false);
    const a = instance(redis);
    const b = instance(redis);
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    const session = await a.createSession({ sub: "GUSER" });

    expect(await b.isSessionRevoked("GUSER", session.id)).toBe(false);
    await a.revokeSession("GUSER", session.id);

    // Stale within the TTL window...
    jest.setSystemTime(1_000_999);
    expect(await b.isSessionRevoked("GUSER", session.id)).toBe(false);
    // ...but rejected once the 1s entry expires.
    jest.setSystemTime(1_001_000);
    expect(await b.isSessionRevoked("GUSER", session.id)).toBe(true);
    warn.mockRestore();
  });

  it("a session that is not revoked stays valid on other instances", async () => {
    const redis = fakeRedis();
    const a = instance(redis);
    const b = instance(redis);
    const keep = await a.createSession({ sub: "GUSER" });
    const drop = await a.createSession({ sub: "GUSER" });
    await b.isSessionRevoked("GUSER", keep.id);

    await a.revokeSession("GUSER", drop.id);

    expect(await b.isSessionRevoked("GUSER", keep.id)).toBe(false);
  });
});
