/**
 * Tests for RedisSessionStore and computeTtlSeconds.
 *
 * Tests verify:
 *  - computeTtlSeconds correctly derives a safe TTL from various cookie states.
 *  - set() passes a valid EX value to Redis and never passes 0, negative, NaN,
 *    or non-integer values.
 *  - touch() passes a valid TTL to EXPIRE and guards the same edge cases.
 *  - Redis errors are surfaced through the callback.
 *  - An uninitialised Redis client surfaces the error instead of silently
 *    losing an OAuth session.
 */

jest.mock('./redis', () => ({ getRedisClient: jest.fn() }));
jest.mock('../utils/logger', () => ({
  logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() }
}));

import { getRedisClient } from './redis';
import { computeTtlSeconds, RedisSessionStore, DEFAULT_SESSION_TTL_SECONDS } from './redisSessionStore';
import session from 'express-session';

const mockGetRedisClient = getRedisClient as jest.MockedFunction<typeof getRedisClient>;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Build a Cookie-like object for testing computeTtlSeconds. */
function makeCookieLike(opts: {
  originalMaxAge?: number | null;
  expires?: Date | null;
  /** Override the raw maxAge value returned by the getter for edge-case tests. */
  maxAgeGetter?: number | null;
}): session.Cookie {
  return {
    originalMaxAge: opts.originalMaxAge ?? null,
    get expires() { return opts.expires ?? null; },
    set expires(_v) { /* noop for tests */ },
    get maxAge() { return opts.maxAgeGetter ?? null; },
    set maxAge(_v) { /* noop for tests */ },
    httpOnly: true,
    path: '/',
    sameSite: 'lax',
    secure: false,
    serialize: () => '',
    toJSON: () => ({}) as any,
    data: {} as any,
  } as unknown as session.Cookie;
}

/** Build a mock Redis client with jest spies. */
function buildMockRedisClient() {
  return {
    set: jest.fn().mockResolvedValue('OK'),
    get: jest.fn().mockResolvedValue(null),
    del: jest.fn().mockResolvedValue(1),
    expire: jest.fn().mockResolvedValue(1),
  };
}

// ---------------------------------------------------------------------------
// computeTtlSeconds unit tests
// ---------------------------------------------------------------------------

describe('computeTtlSeconds', () => {
  it('returns 604800 (7 days) for a normal originalMaxAge of 604800000 ms', () => {
    const cookie = makeCookieLike({ originalMaxAge: 7 * 24 * 60 * 60 * 1000 });
    expect(computeTtlSeconds(cookie)).toBe(604800);
  });

  it('prefers originalMaxAge over expires and maxAge', () => {
    const futureDate = new Date(Date.now() + 10_000);
    // originalMaxAge = 7 days; expires is only 10s in the future
    const cookie = makeCookieLike({ originalMaxAge: 604_800_000, expires: futureDate });
    expect(computeTtlSeconds(cookie)).toBe(604800); // comes from originalMaxAge, not expires
  });

  it('falls back to expires Date when originalMaxAge is null', () => {
    const futureDate = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    const cookie = makeCookieLike({ originalMaxAge: null, expires: futureDate });
    const ttl = computeTtlSeconds(cookie);
    // Should be ~604800 (within a second either way due to test execution time)
    expect(ttl).not.toBeNull();
    expect(ttl!).toBeGreaterThan(604798);
    expect(ttl!).toBeLessThanOrEqual(604800);
  });

  it('falls back to the maxAge getter when originalMaxAge and expires are missing', () => {
    const cookie = makeCookieLike({ originalMaxAge: null, expires: null, maxAgeGetter: 3600_000 });
    expect(computeTtlSeconds(cookie)).toBe(3600);
  });

  it('returns null for originalMaxAge = 0 (zero is not a valid TTL)', () => {
    const cookie = makeCookieLike({ originalMaxAge: 0 });
    expect(computeTtlSeconds(cookie)).toBeNull();
  });

  it('returns null for a negative originalMaxAge', () => {
    const cookie = makeCookieLike({ originalMaxAge: -1000 });
    expect(computeTtlSeconds(cookie)).toBeNull();
  });

  it('returns null for NaN originalMaxAge', () => {
    const cookie = makeCookieLike({ originalMaxAge: NaN });
    expect(computeTtlSeconds(cookie)).toBeNull();
  });

  it('returns null for Infinity originalMaxAge', () => {
    const cookie = makeCookieLike({ originalMaxAge: Infinity });
    expect(computeTtlSeconds(cookie)).toBeNull();
  });

  it('returns null when expires is in the past (session expired)', () => {
    const pastDate = new Date(Date.now() - 5000);
    const cookie = makeCookieLike({ originalMaxAge: null, expires: pastDate });
    expect(computeTtlSeconds(cookie)).toBeNull();
  });

  it('returns null when all sources are missing (browser-lifetime session cookie)', () => {
    const cookie = makeCookieLike({ originalMaxAge: null, expires: null, maxAgeGetter: null });
    expect(computeTtlSeconds(cookie)).toBeNull();
  });

  it('returns null when maxAge getter returns 0', () => {
    const cookie = makeCookieLike({ originalMaxAge: null, expires: null, maxAgeGetter: 0 });
    expect(computeTtlSeconds(cookie)).toBeNull();
  });

  it('returns null when maxAge getter returns a negative value', () => {
    const cookie = makeCookieLike({ originalMaxAge: null, expires: null, maxAgeGetter: -500 });
    expect(computeTtlSeconds(cookie)).toBeNull();
  });

  it('rounds sub-second originalMaxAge up to 1 second (never 0)', () => {
    const cookie = makeCookieLike({ originalMaxAge: 500 }); // 0.5s
    expect(computeTtlSeconds(cookie)).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// RedisSessionStore.set() — TTL passed to Redis
// ---------------------------------------------------------------------------

describe('RedisSessionStore.set()', () => {
  let store: RedisSessionStore;
  let mockClient: ReturnType<typeof buildMockRedisClient>;

  beforeEach(() => {
    store = new RedisSessionStore();
    mockClient = buildMockRedisClient();
    mockGetRedisClient.mockReturnValue(mockClient as any);
  });

  afterEach(() => jest.clearAllMocks());

  function makeSessionData(cookieOpts: Parameters<typeof makeCookieLike>[0]): session.SessionData {
    return { cookie: makeCookieLike(cookieOpts) };
  }

  it('passes EX 604800 (7 days) to Redis for a normal session', (done) => {
    const sess = makeSessionData({ originalMaxAge: 7 * 24 * 60 * 60 * 1000 });
    store.set('sid1', sess, (err) => {
      expect(err).toBeUndefined();
      expect(mockClient.set).toHaveBeenCalledWith(
        'veridara:sess:sid1',
        expect.any(String),
        'EX',
        604800
      );
      done();
    });
  });

  it('never passes EX 0 to Redis when originalMaxAge is 0', (done) => {
    // originalMaxAge: 0 would cause "ERR invalid expire time" in the old code.
    // The fix must use the DEFAULT_SESSION_TTL_SECONDS fallback instead.
    const sess = makeSessionData({ originalMaxAge: 0 });
    store.set('sid2', sess, (err) => {
      expect(err).toBeUndefined();
      const [, , , ttl] = mockClient.set.mock.calls[0];
      expect(ttl).toBeGreaterThan(0);
      expect(Number.isFinite(ttl)).toBe(true);
      done();
    });
  });

  it('never passes a negative EX to Redis when all sources are negative', (done) => {
    const sess = makeSessionData({ originalMaxAge: -1000, expires: null, maxAgeGetter: -500 });
    store.set('sid3', sess, (err) => {
      expect(err).toBeUndefined();
      if (mockClient.set.mock.calls.length > 0) {
        const [, , , ttl] = mockClient.set.mock.calls[0];
        expect(ttl).toBeGreaterThan(0);
      }
      done();
    });
  });

  it('never passes NaN as EX to Redis', (done) => {
    const sess = makeSessionData({ originalMaxAge: NaN });
    store.set('sid4', sess, (err) => {
      expect(err).toBeUndefined();
      if (mockClient.set.mock.calls.length > 0) {
        const [, , , ttl] = mockClient.set.mock.calls[0];
        expect(Number.isNaN(ttl)).toBe(false);
        expect(ttl).toBeGreaterThan(0);
      }
      done();
    });
  });

  it('uses DEFAULT_SESSION_TTL_SECONDS (604800) as fallback when all cookie sources are missing', (done) => {
    const sess = makeSessionData({ originalMaxAge: null, expires: null, maxAgeGetter: null });
    store.set('sid5', sess, (err) => {
      expect(err).toBeUndefined();
      const [, , , ttl] = mockClient.set.mock.calls[0];
      expect(ttl).toBe(DEFAULT_SESSION_TTL_SECONDS);
      done();
    });
  });

  it('surfaces the error via callback when Redis is not initialised', (done) => {
    mockGetRedisClient.mockImplementation(() => { throw new Error('Redis not initialized'); });
    const sess = makeSessionData({ originalMaxAge: 604800000 });
    store.set('sid6', sess, (err) => {
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toBe('Redis not initialized');
      done();
    });
  });

  it('surfaces Redis command errors through the callback', (done) => {
    const redisError = new Error('Connection refused');
    mockClient.set.mockRejectedValueOnce(redisError);
    const sess = makeSessionData({ originalMaxAge: 604800000 });
    store.set('sid7', sess, (err) => {
      expect(err).toBe(redisError);
      done();
    });
  });
});

// ---------------------------------------------------------------------------
// RedisSessionStore.touch() — TTL passed to EXPIRE
// ---------------------------------------------------------------------------

describe('RedisSessionStore.touch()', () => {
  let store: RedisSessionStore;
  let mockClient: ReturnType<typeof buildMockRedisClient>;

  beforeEach(() => {
    store = new RedisSessionStore();
    mockClient = buildMockRedisClient();
    mockGetRedisClient.mockReturnValue(mockClient as any);
  });

  afterEach(() => jest.clearAllMocks());

  function makeSessionData(cookieOpts: Parameters<typeof makeCookieLike>[0]): session.SessionData {
    return { cookie: makeCookieLike(cookieOpts) };
  }

  it('passes a valid TTL to EXPIRE for a normal session', (done) => {
    const sess = makeSessionData({ originalMaxAge: 604800000 });
    store.touch('touchSid1', sess, (err) => {
      expect(err).toBeUndefined();
      expect(mockClient.expire).toHaveBeenCalledWith('veridara:sess:touchSid1', 604800);
      done();
    });
  });

  it('does not call EXPIRE when session is expired (all sources ≤ 0)', (done) => {
    const sess = makeSessionData({ originalMaxAge: -1000, expires: new Date(Date.now() - 5000) });
    store.touch('touchSid2', sess, (err) => {
      expect(err).toBeUndefined();
      expect(mockClient.expire).not.toHaveBeenCalled();
      done();
    });
  });

  it('uses DEFAULT_SESSION_TTL_SECONDS fallback when cookie sources are missing', (done) => {
    const sess = makeSessionData({ originalMaxAge: null, expires: null, maxAgeGetter: null });
    store.touch('touchSid3', sess, (err) => {
      expect(err).toBeUndefined();
      expect(mockClient.expire).toHaveBeenCalledWith('veridara:sess:touchSid3', DEFAULT_SESSION_TTL_SECONDS);
      done();
    });
  });

  it('surfaces Redis errors through the callback', (done) => {
    const redisError = new Error('EXPIRE failed');
    mockClient.expire.mockRejectedValueOnce(redisError);
    const sess = makeSessionData({ originalMaxAge: 604800000 });
    store.touch('touchSid4', sess, (err) => {
      expect(err).toBe(redisError);
      done();
    });
  });
});

// ---------------------------------------------------------------------------
// RedisSessionStore.get() and destroy()
// ---------------------------------------------------------------------------

describe('RedisSessionStore.get()', () => {
  let store: RedisSessionStore;
  let mockClient: ReturnType<typeof buildMockRedisClient>;

  beforeEach(() => {
    store = new RedisSessionStore();
    mockClient = buildMockRedisClient();
    mockGetRedisClient.mockReturnValue(mockClient as any);
  });

  afterEach(() => jest.clearAllMocks());

  it('returns null when no session is found', (done) => {
    mockClient.get.mockResolvedValueOnce(null);
    store.get('missing-sid', (err, sess) => {
      expect(err).toBeNull();
      expect(sess).toBeNull();
      done();
    });
  });

  it('deserialises a stored session', (done) => {
    mockClient.get.mockResolvedValueOnce(JSON.stringify({ cookie: { originalMaxAge: 604800000 }, userId: 'user-1' }));
    store.get('stored-sid', (err, sess) => {
      expect(err).toBeNull();
      expect((sess as any).userId).toBe('user-1');
      done();
    });
  });

  it('surfaces Redis not-initialised error', (done) => {
    mockGetRedisClient.mockImplementation(() => { throw new Error('Redis not initialized'); });
    store.get('any-sid', (err) => {
      expect(err).toBeInstanceOf(Error);
      done();
    });
  });
});

describe('RedisSessionStore.destroy()', () => {
  let store: RedisSessionStore;
  let mockClient: ReturnType<typeof buildMockRedisClient>;

  beforeEach(() => {
    store = new RedisSessionStore();
    mockClient = buildMockRedisClient();
    mockGetRedisClient.mockReturnValue(mockClient as any);
  });

  afterEach(() => jest.clearAllMocks());

  it('calls DEL with the prefixed key', (done) => {
    store.destroy('deadSid', (err) => {
      expect(err).toBeUndefined();
      expect(mockClient.del).toHaveBeenCalledWith('veridara:sess:deadSid');
      done();
    });
  });
});
