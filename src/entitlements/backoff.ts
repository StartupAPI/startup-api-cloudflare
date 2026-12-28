/**
 * How often entitlements are asked for again after a refresh did not work.
 *
 * Two things, kept apart:
 *
 * - A retry schedule per user, stored with their cached entitlements in the UserDO: one minute after
 *   the first failed refresh, then doubling, up to an hour. It is separate from `checked_at` (the last
 *   successful check), which decides how long the cached value is honored.
 * - A short pause per provider, kept in memory in this isolate: when refreshes for several different
 *   users fail in a row, the provider is not asked at all for a moment, so an outage is not multiplied
 *   by every user and page load. It is only an optimisation: another isolate learns it on its own, and
 *   a new isolate starts without it. Nothing is granted or withheld because of it. It counts only
 *   failures of the entitlement call itself: a failing token endpoint is left to each user's own
 *   schedule. A probe turn can pass without the provider being asked (that user's turn is not due);
 *   the next one comes after `PROBE_MS`.
 *
 * Only the entitlement refresh on the request path uses this. Login-time calls, token revocation and
 * the origin have no back-off (see THREAT-MODEL.md and issue #221 for why).
 */

/** Delay before the first retry of a user's refresh. */
export const RETRY_FIRST_MS = 60 * 1000;
/** Longest delay between a user's retries. */
export const RETRY_MAX_MS = 60 * 60 * 1000;

/** How long to wait after the `failures`-th attempt in a row that did not succeed (1 = the first). */
export function retryDelayMs(failures: number): number {
  const n = Number.isFinite(failures) && failures > 1 ? Math.floor(failures) : 1;
  // 2 ** 6 minutes is already over an hour; cap the exponent so the number stays small.
  return Math.min(RETRY_FIRST_MS * 2 ** Math.min(n - 1, 10), RETRY_MAX_MS);
}

/** Different users whose refresh must fail in a row before the provider is paused. */
export const PAUSE_AFTER_USERS = 3;
/** The first pause, and the longest one. Each failed probe doubles it. */
export const PAUSE_FIRST_MS = 30 * 1000;
export const PAUSE_MAX_MS = 5 * 60 * 1000;
/** After a pause, one request probes the provider; the others wait this long for its answer. */
export const PROBE_MS = 15 * 1000;

interface ProviderHealth {
  /** Users whose refresh failed since the last success (capped at {@link PAUSE_AFTER_USERS}). */
  failedUsers: Set<string>;
  pausedUntil: number;
  pauseMs: number;
  /** A pause ran out and one request was let through to ask the provider; its result is not in yet. */
  probing: boolean;
}

const health = new Map<string, ProviderHealth>();

function healthOf(provider: string): ProviderHealth {
  let entry = health.get(provider);
  if (!entry) {
    entry = { failedUsers: new Set(), pausedUntil: 0, pauseMs: 0, probing: false };
    health.set(provider, entry);
  }
  return entry;
}

/**
 * Whether entitlement calls to this provider are paused right now. When a pause has just run out, the
 * caller that asks first gets `false` and becomes the probe; everyone else stays paused until the
 * probe has had time to answer.
 */
export function providerPaused(provider: string, now: number): boolean {
  const entry = health.get(provider);
  if (!entry || entry.pauseMs === 0) return false;
  if (now < entry.pausedUntil) return true;
  entry.pausedUntil = now + PROBE_MS;
  entry.probing = true;
  return false;
}

/** A refresh for `user` failed in a way that says the provider, not the user, is the problem. */
export function noteProviderFailure(provider: string, user: string, now: number): void {
  const entry = healthOf(provider);
  if (entry.failedUsers.size < PAUSE_AFTER_USERS) entry.failedUsers.add(user);
  if (entry.failedUsers.size < PAUSE_AFTER_USERS) return;
  if (entry.pauseMs === 0) {
    entry.pauseMs = PAUSE_FIRST_MS;
  } else if (entry.probing) {
    // The probe failed: the provider is still down, so wait longer.
    entry.pauseMs = Math.min(entry.pauseMs * 2, PAUSE_MAX_MS);
  } else {
    // A refresh that was already on its way when the pause began. It says nothing new: a burst of
    // these must not turn a short outage into the longest pause.
    return;
  }
  entry.probing = false;
  entry.pausedUntil = now + entry.pauseMs;
}

/** The provider answered: it is up. */
export function noteProviderSuccess(provider: string): void {
  health.delete(provider);
}

/** For tests: forget every provider's state. */
export function resetProviderHealth(): void {
  health.clear();
}
