import session from 'express-session';
import { getRedisClient } from './redis';
import { logger } from '../utils/logger';

/** Seven days in seconds — the intended session lifetime and Redis TTL fallback. */
export const DEFAULT_SESSION_TTL_SECONDS = 7 * 24 * 60 * 60; // 604 800

/**
 * Derive a safe, positive-integer TTL in seconds from a session cookie.
 *
 * ### Source preference
 * 1. **`originalMaxAge`** — the configured session lifetime in ms, captured once
 *    at Cookie construction. It never counts down, so it is immune to the
 *    elapsed-time race that makes the `maxAge` getter unreliable.
 * 2. **`expires` Date** — the absolute expiry; converted to remaining seconds.
 * 3. **`maxAge` getter** — a live `expires.valueOf() - Date.now()` computation;
 *    used only as a last resort when neither of the above is available.
 *
 * Returns `null` when no usable, positive lifetime can be determined
 * (e.g. all sources are missing, zero, negative, or non-finite).
 * Callers are responsible for deciding what to do with `null` — they must
 * **not** silently extend an already-expired session.
 *
 * ### Why `originalMaxAge` is preferred
 * `cookie.maxAge` is a getter computed as `expires.valueOf() - Date.now()`.
 * Between the moment the TTL is read and the moment the Redis command lands,
 * this value may race to exactly `0` or go negative. Redis rejects both with
 * `ERR invalid expire time`. `originalMaxAge` (= the value supplied to the
 * `maxAge` cookie option, e.g. `604 800 000 ms` for a 7-day session) never
 * has that problem because it represents the *intended* lifetime, not the
 * remaining one.
 */
export function computeTtlSeconds(cookie: session.Cookie): number | null {
  /** Round up ms → s and reject anything ≤ 0, non-finite, or non-integer-safe. */
  const toSafePositiveSeconds = (ms: number | null | undefined): number | null => {
    if (ms == null || !Number.isFinite(ms) || ms <= 0) return null;
    const secs = Math.ceil(ms / 1000);
    // Guard: Math.ceil can return -0 for tiny negative inputs; treat as invalid.
    return secs > 0 ? secs : null;
  };

  // 1. originalMaxAge: configured session lifetime in ms (never counts down).
  const fromOriginal = toSafePositiveSeconds(cookie.originalMaxAge);
  if (fromOriginal !== null) return fromOriginal;

  // 2. expires as an absolute Date → compute remaining milliseconds.
  const exp = cookie.expires;
  if (exp instanceof Date) {
    return toSafePositiveSeconds(exp.valueOf() - Date.now());
  }

  // 3. maxAge getter: last resort (can race to 0 or go negative).
  return toSafePositiveSeconds(cookie.maxAge);
}

/**
 * Return true when the cookie carries at least one lifetime source that is
 * explicitly present but has already expired (≤ 0), as opposed to a
 * browser-session cookie that never configured a lifetime.
 *
 * Used by touch() to distinguish "session expired, do not extend" from
 * "no expiry configured, apply default".
 */
function isCookieExplicitlyExpired(cookie: session.Cookie): boolean {
  // originalMaxAge explicitly set to zero or negative → expired.
  if (cookie.originalMaxAge != null && Number.isFinite(cookie.originalMaxAge) && cookie.originalMaxAge <= 0) {
    return true;
  }
  // expires is a Date that is in the past → expired.
  const exp = cookie.expires;
  if (exp instanceof Date && exp.valueOf() <= Date.now()) {
    return true;
  }
  // maxAge getter is finite and ≤ 0 → expired.
  const ma = cookie.maxAge;
  if (ma != null && Number.isFinite(ma) && ma <= 0) {
    return true;
  }
  return false;
}

/** Minimal durable session store backed by the same Redis instance as BullMQ. */
export class RedisSessionStore extends session.Store {
  constructor(private readonly prefix = 'veridara:sess:') { super(); }

  get(sid: string, callback: (error: unknown, session?: session.SessionData | null) => void): void {
    let client;
    try { client = getRedisClient(); } catch (error) { callback(error); return; }
    client.get(`${this.prefix}${sid}`)
      .then(value => callback(null, value ? JSON.parse(value) as session.SessionData : null))
      .catch(error => callback(error));
  }

  set(sid: string, value: session.SessionData, callback?: (error?: unknown) => void): void {
    // For set(), fall back to the configured default lifetime when the cookie
    // does not specify one (e.g. a newly regenerated browser-session cookie
    // that hasn't received originalMaxAge yet). This covers normal 7-day sessions
    // and newly created sessions produced by session.regenerate().
    const ttlSeconds = computeTtlSeconds(value.cookie) ?? DEFAULT_SESSION_TTL_SECONDS;

    // Guard: should never reach here after computeTtlSeconds + default, but
    // defend against any future change that breaks the invariant.
    if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) {
      logger.warn('RedisSessionStore.set: TTL is invalid after all sources exhausted; skipping persist', { sid });
      callback?.();
      return;
    }

    let client;
    try { client = getRedisClient(); } catch (error) { callback?.(error); return; }
    client.set(`${this.prefix}${sid}`, JSON.stringify(value), 'EX', ttlSeconds)
      .then(() => callback?.())
      .catch(error => { logger.warn('RedisSessionStore.set error', { sid }); callback?.(error); });
  }

  destroy(sid: string, callback?: (error?: unknown) => void): void {
    let client;
    try { client = getRedisClient(); } catch (error) { callback?.(error); return; }
    client.del(`${this.prefix}${sid}`)
      .then(() => callback?.())
      .catch(error => callback?.(error));
  }

  touch(sid: string, value: session.SessionData, callback?: (error?: unknown) => void): void {
    // touch() slides the Redis TTL forward to prevent premature expiry of
    // active sessions. Unlike set(), it must not blindly extend an already-
    // expired session to the default lifetime — that would hide a real expiry.
    //
    // Decision logic:
    //  - Positive TTL computed from cookie → slide EXPIRE forward.
    //  - Cookie is explicitly expired (originalMaxAge ≤ 0 or expires in past)
    //    → bail without calling EXPIRE (let Redis expire the key naturally).
    //  - No lifetime configured at all (browser-session cookie, originalMaxAge
    //    is null/undefined and no expires set) → apply the default so the
    //    Redis key does not linger forever.
    const ttlSeconds = computeTtlSeconds(value.cookie);

    if (ttlSeconds !== null) {
      // Valid positive TTL — slide the expiry.
      let client;
      try { client = getRedisClient(); } catch (error) { callback?.(error); return; }
      client.expire(`${this.prefix}${sid}`, ttlSeconds)
        .then(() => callback?.())
        .catch(error => { logger.warn('RedisSessionStore.touch error', { sid }); callback?.(error); });
      return;
    }

    // computeTtlSeconds returned null: either explicitly expired or no lifetime.
    if (isCookieExplicitlyExpired(value.cookie)) {
      // Session is expired — do not slide the TTL.
      callback?.();
      return;
    }

    // No lifetime configured (browser-session cookie) — apply default so the
    // Redis key eventually expires rather than persisting indefinitely.
    const defaultTtl = DEFAULT_SESSION_TTL_SECONDS;
    let client;
    try { client = getRedisClient(); } catch (error) { callback?.(error); return; }
    client.expire(`${this.prefix}${sid}`, defaultTtl)
      .then(() => callback?.())
      .catch(error => { logger.warn('RedisSessionStore.touch error', { sid }); callback?.(error); });
  }
}
