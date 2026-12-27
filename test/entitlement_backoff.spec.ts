import { env, createExecutionContext, waitOnExecutionContext, runInDurableObject } from 'cloudflare:test';
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { CookieManager } from '../src/CookieManager';
import { createStartupAPI } from '../src/createStartupAPI';
import { AccessPolicy } from '../src/policy/accessPolicy';
import type { StartupAPIConfig } from '../src/schemas/config';
import {
  PAUSE_AFTER_USERS,
  PAUSE_FIRST_MS,
  PAUSE_MAX_MS,
  PROBE_MS,
  RETRY_FIRST_MS,
  RETRY_MAX_MS,
  noteProviderFailure,
  noteProviderSuccess,
  providerPaused,
  resetProviderHealth,
  retryDelayMs,
} from '../src/entitlements/backoff';

// What happens to a patron's access, and to the provider, when entitlements can't be refreshed.

const cookieManager = new CookieManager(env.SESSION_SECRET);
const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;

const POLICY = {
  rules: [
    {
      pattern: '/special',
      requirement: {
        mode: 'entitlement' as const,
        provider: 'patreon',
        condition: { type: 'benefit' as const, benefit_id: 'benefit-vip' },
      },
      on_unauthorized: 'forbidden' as const,
    },
  ],
  default: { mode: 'public' as const },
};

const identity = (benefit: string | null) => ({
  data: { type: 'user', id: 'u', relationships: { memberships: { data: [{ type: 'member', id: 'm1' }] } } },
  included: [
    {
      type: 'member',
      id: 'm1',
      attributes: { patron_status: benefit ? 'active_patron' : 'former_patron', currently_entitled_amount_cents: benefit ? 500 : 0 },
      relationships: {
        currently_entitled_tiers: { data: benefit ? [{ type: 'tier', id: 't1' }] : [] },
        campaign: { data: { type: 'campaign', id: 'test-campaign' } },
      },
    },
    {
      type: 'tier',
      id: 't1',
      attributes: { title: 'VIP' },
      relationships: { benefits: { data: [{ type: 'benefit', id: benefit ?? 'none' }] } },
    },
  ],
});

type Mode = 'down' | 'refused' | 'ok' | 'ended' | 'hang' | 'network';
let patreon: Mode;
let patreonCalls: number;
let release: () => void;

beforeEach(() => {
  AccessPolicy.reset();
  resetProviderHealth();
  patreon = 'down';
  patreonCalls = 0;
  let held: Promise<void> = new Promise((resolve) => (release = resolve));
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (!url.includes('patreon.com')) {
      return new Response('<html><body>origin</body></html>', { status: 200, headers: { 'Content-Type': 'text/html' } }) as any;
    }
    patreonCalls++;
    if (patreon === 'hang') {
      await held;
      held = Promise.resolve();
    }
    if (patreon === 'network') throw new TypeError('network error');
    if (patreon === 'down') return new Response('unavailable', { status: 503 }) as any;
    if (patreon === 'refused') return new Response('unauthorized', { status: 401 }) as any;
    return Response.json(identity(patreon === 'ended' ? null : 'benefit-vip')) as any;
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});
afterAll(() => {
  AccessPolicy.reset();
  resetProviderHealth();
});

/** A patron with a working token. `checkedAgo` null: never checked (no cached entitlements at all). */
async function patron(opts: { checkedAgo: number | null; paidThrough?: number }) {
  const userId = env.USER.newUniqueId();
  const userStub = env.USER.get(userId);
  const userIdStr = userId.toString();
  const subjectId = 'patreon-' + userIdStr.slice(0, 12);
  await userStub.addMembership(env.ACCOUNT.newUniqueId().toString(), 1, true);
  await userStub.addCredential('patreon', subjectId);
  await env.CREDENTIAL.get(env.CREDENTIAL.idFromName('patreon')).put({
    subject_id: subjectId,
    user_id: userIdStr,
    provider: 'patreon',
    access_token: 'access-token',
    refresh_token: null,
    expires_at: Date.now() + 30 * DAY,
  } as any);
  const { sessionId } = await userStub.createSession({ provider: 'patreon', subject_id: subjectId });
  if (opts.checkedAgo !== null) {
    const checkedAt = Date.now() - opts.checkedAgo;
    await userStub.setEntitlements(
      'patreon',
      subjectId,
      {
        provider: 'patreon',
        checked_at: checkedAt,
        source: 'oauth',
        ...(opts.paidThrough === undefined ? {} : { paid_through: opts.paidThrough }),
        patreon: {
          patron_status: 'active_patron',
          is_active_patron: true,
          entitled_tier_ids: ['t1'],
          entitled_benefit_ids: ['benefit-vip'],
          pledge_amount_cents: 500,
        },
      },
      checkedAt,
    );
  }
  const cookie = await cookieManager.encrypt(`${sessionId}:${userIdStr}`);
  const schedule = async () => {
    const row = await userStub.getEntitlements('patreon', subjectId);
    return row ? { retry_at: row.retry_at, retry_count: row.retry_count, checked_at: row.checked_at } : null;
  };
  /** Move the user's next turn into the past, as if the wait were over. */
  const waitOut = () =>
    runInDurableObject(userStub, async (_instance, state) => {
      state.storage.sql.exec('UPDATE entitlements_cache SET retry_at = ? WHERE subject_id = ?', Date.now() - 1, subjectId);
    });
  return { cookie, schedule, waitOut, userStub, subjectId };
}

const api = () => createStartupAPI({ accessPolicy: POLICY, providers: { patreon: { campaignId: 'test-campaign' } } } as StartupAPIConfig);

/** Request the gated page. Returns the status as soon as the response is ready, and a way to wait for background work. */
async function special(cookie: string) {
  const ctx = createExecutionContext();
  const res = await api().fetch(
    new Request('http://example.com/special', { headers: { Cookie: `__Host-session_id=${cookie}` } }),
    env,
    ctx,
  );
  return { status: res.status, settled: () => waitOnExecutionContext(ctx) };
}

async function status(cookie: string): Promise<number> {
  const { status, settled } = await special(cookie);
  await settled();
  return status;
}

describe('retryDelayMs', () => {
  it('is a minute, then doubles, up to an hour', () => {
    expect([1, 2, 3, 4, 5, 6, 7, 8, 50, 1000].map(retryDelayMs)).toEqual(
      [1, 2, 4, 8, 16, 32, 60, 60, 60, 60].map((minutes) => minutes * MINUTE),
    );
    expect(retryDelayMs(1)).toBe(RETRY_FIRST_MS);
    expect(retryDelayMs(1e9)).toBe(RETRY_MAX_MS);
  });

  it.each([0, -3, NaN, Infinity, 1.5])('never gives less than a minute or more than an hour for %s', (n) => {
    expect(retryDelayMs(n)).toBeGreaterThanOrEqual(RETRY_FIRST_MS);
    expect(retryDelayMs(n)).toBeLessThanOrEqual(RETRY_MAX_MS);
  });
});

describe('while the cached value is still honored (grace)', () => {
  it('answers from the cache without waiting for the provider', async () => {
    patreon = 'hang';
    const { cookie } = await patron({ checkedAgo: 2 * DAY, paidThrough: Date.now() + DAY });
    const { status, settled } = await special(cookie);
    // The response came back while the provider call is still hanging.
    expect(status).toBe(200);
    release();
    await settled();
    expect(patreonCalls).toBe(1);
  });

  it('refreshes in the background, so a membership that ended is noticed for the next request', async () => {
    patreon = 'ended';
    const { cookie } = await patron({ checkedAgo: 2 * DAY, paidThrough: Date.now() + DAY });
    expect(await status(cookie)).toBe(200);
    expect(await status(cookie)).toBe(403);
  });

  it('asks a failing provider once, not on every page load', async () => {
    const { cookie, schedule } = await patron({ checkedAgo: 2 * DAY, paidThrough: Date.now() + DAY });
    for (let i = 0; i < 5; i++) expect(await status(cookie)).toBe(200);
    expect(patreonCalls).toBe(1);
    const s = (await schedule())!;
    expect(s.retry_count).toBe(1);
    expect(s.retry_at! - Date.now()).toBeGreaterThan(RETRY_FIRST_MS - 5000);
    expect(s.retry_at! - Date.now()).toBeLessThanOrEqual(RETRY_FIRST_MS);
  });

  it('many requests at once make one provider call', async () => {
    const { cookie } = await patron({ checkedAgo: 2 * DAY, paidThrough: Date.now() + DAY });
    const all = await Promise.all(Array.from({ length: 12 }, () => special(cookie)));
    await Promise.all(all.map((r) => r.settled()));
    expect(all.every((r) => r.status === 200)).toBe(true);
    expect(patreonCalls).toBe(1);
  });

  it('a failed refresh does not move the last successful check, which anchors the grace period', async () => {
    const { cookie, schedule } = await patron({ checkedAgo: 2 * DAY });
    const before = (await schedule())!.checked_at;
    expect(await status(cookie)).toBe(200);
    expect((await schedule())!.checked_at).toBe(before);
  });

  it('waits longer after each failure, up to an hour', async () => {
    const { cookie, schedule, waitOut } = await patron({ checkedAgo: 2 * DAY, paidThrough: Date.now() + DAY });
    const waits: number[] = [];
    for (let i = 0; i < 8; i++) {
      resetProviderHealth(); // this test is about one user's schedule
      expect(await status(cookie)).toBe(200);
      waits.push(Math.round(((await schedule())!.retry_at! - Date.now()) / MINUTE));
      await waitOut();
    }
    expect(waits).toEqual([1, 2, 4, 8, 16, 32, 60, 60]);
    expect(patreonCalls).toBe(8);
  });

  it('a refresh that works clears the schedule', async () => {
    const { cookie, schedule, waitOut } = await patron({ checkedAgo: 2 * DAY, paidThrough: Date.now() + DAY });
    expect(await status(cookie)).toBe(200);
    await waitOut();
    resetProviderHealth();
    expect(await status(cookie)).toBe(200);
    expect((await schedule())!.retry_count).toBe(2);
    await waitOut();
    patreon = 'ok';
    expect(await status(cookie)).toBe(200);
    const s = (await schedule())!;
    expect(s.retry_count).toBe(0);
    expect(s.retry_at).toBeNull();
    expect(Date.now() - s.checked_at).toBeLessThan(MINUTE);
  });

  it('a refresh that never reports back (a crash, a timeout) still backs off', async () => {
    patreon = 'network';
    const { cookie, schedule } = await patron({ checkedAgo: 2 * DAY, paidThrough: Date.now() + DAY });
    expect(await status(cookie)).toBe(200);
    expect(await status(cookie)).toBe(200);
    expect(patreonCalls).toBe(1);
    expect((await schedule())!.retry_count).toBe(1);
  });
});

describe('once the paid period and the grace period are over', () => {
  it('access is withheld, and the provider is asked on the schedule, not on every request', async () => {
    const { cookie } = await patron({ checkedAgo: 40 * DAY, paidThrough: Date.now() - 4 * DAY });
    for (let i = 0; i < 5; i++) expect(await status(cookie)).toBe(403);
    expect(patreonCalls).toBe(1);
  });

  it('access comes back by itself on the first retry that works', async () => {
    const { cookie, waitOut } = await patron({ checkedAgo: 40 * DAY, paidThrough: Date.now() - 4 * DAY });
    expect(await status(cookie)).toBe(403);
    patreon = 'ok';
    // Not this user's turn yet: still withheld, and nobody was asked.
    expect(await status(cookie)).toBe(403);
    expect(patreonCalls).toBe(1);
    await waitOut();
    // The answer applies to the request that asked.
    expect(await status(cookie)).toBe(200);
  });

  it('is retried at most once an hour however long the outage lasts', async () => {
    const { cookie, schedule, waitOut } = await patron({ checkedAgo: 40 * DAY, paidThrough: Date.now() - 4 * DAY });
    for (let i = 0; i < 12; i++) {
      resetProviderHealth();
      expect(await status(cookie)).toBe(403);
      await waitOut();
    }
    await status(cookie);
    expect((await schedule())!.retry_at! - Date.now()).toBeLessThanOrEqual(RETRY_MAX_MS);
  });
});

describe('a user who was never checked', () => {
  it('is asked about on the request, and backs off when that fails', async () => {
    const { cookie, schedule } = await patron({ checkedAgo: null });
    expect(await schedule()).toBeNull();
    expect(await status(cookie)).toBe(403);
    expect(await status(cookie)).toBe(403);
    expect(patreonCalls).toBe(1);
    expect((await schedule())!.retry_count).toBe(1);
  });

  it('gets access on the request that asked, when the provider answers', async () => {
    patreon = 'ok';
    const { cookie } = await patron({ checkedAgo: null });
    expect(await status(cookie)).toBe(200);
  });
});

describe('the retry schedule belongs to a login method the user has', () => {
  it('is not created for a provider or subject the user has not linked', async () => {
    const { userStub } = await patron({ checkedAgo: null });
    expect(await userStub.claimEntitlementRefresh('patreon', 'someone-else')).toEqual({ claimed: false });
    expect(await userStub.claimEntitlementRefresh('twitch', 'x')).toEqual({ claimed: false });
    expect(await userStub.getEntitlements('patreon', 'someone-else')).toBeNull();
  });

  it('gives one turn per period', async () => {
    const { userStub, subjectId } = await patron({ checkedAgo: null });
    const now = Date.now();
    const turns = await Promise.all(Array.from({ length: 10 }, () => userStub.claimEntitlementRefresh('patreon', subjectId, now)));
    expect(turns.filter((t) => t.claimed)).toHaveLength(1);
    expect(await userStub.claimEntitlementRefresh('patreon', subjectId, now + RETRY_FIRST_MS - 1)).toEqual({ claimed: false });
    expect(await userStub.claimEntitlementRefresh('patreon', subjectId, now + RETRY_FIRST_MS)).toEqual({ claimed: true });
  });
});

describe('a provider that is failing for many users is paused', () => {
  it('after failures for several different users, nobody else is asked about', async () => {
    const patrons = await Promise.all(
      Array.from({ length: PAUSE_AFTER_USERS + 4 }, () => patron({ checkedAgo: 2 * DAY, paidThrough: Date.now() + DAY })),
    );
    for (const p of patrons) expect(await status(p.cookie)).toBe(200);
    expect(patreonCalls).toBe(PAUSE_AFTER_USERS);
    // The users who were not asked about keep their own schedule untouched: their turn was not used.
    expect((await patrons[PAUSE_AFTER_USERS + 1].schedule())!.retry_count).toBe(0);
  });

  it('one user failing again and again does not pause the provider for everyone', async () => {
    const one = await patron({ checkedAgo: 2 * DAY, paidThrough: Date.now() + DAY });
    for (let i = 0; i < 6; i++) {
      await status(one.cookie);
      await one.waitOut();
    }
    expect(patreonCalls).toBe(6);
    const other = await patron({ checkedAgo: 2 * DAY, paidThrough: Date.now() + DAY });
    await status(other.cookie);
    expect(patreonCalls).toBe(7);
  });

  it("a refused token is that user's own problem and never pauses the provider", async () => {
    patreon = 'refused';
    const patrons = await Promise.all(
      Array.from({ length: PAUSE_AFTER_USERS + 3 }, () => patron({ checkedAgo: 2 * DAY, paidThrough: Date.now() + DAY })),
    );
    for (const p of patrons) await status(p.cookie);
    expect(patreonCalls).toBe(patrons.length);
    expect(providerPaused('patreon', Date.now())).toBe(false);
  });

  it('during the pause, access is neither granted nor taken away: the cached value decides', async () => {
    for (let i = 0; i < PAUSE_AFTER_USERS; i++) noteProviderFailure('patreon', `u${i}`, Date.now());
    const inGrace = await patron({ checkedAgo: 2 * DAY, paidThrough: Date.now() + DAY });
    const lapsed = await patron({ checkedAgo: 40 * DAY, paidThrough: Date.now() - 4 * DAY });
    const fresh = await patron({ checkedAgo: MINUTE, paidThrough: Date.now() + DAY });
    expect(await status(inGrace.cookie)).toBe(200);
    expect(await status(lapsed.cookie)).toBe(403);
    expect(await status(fresh.cookie)).toBe(200);
    expect(patreonCalls).toBe(0);
  });

  it('pauses for 30 seconds, lets one probe through, and doubles up to five minutes while probes fail', () => {
    const t0 = 1_000_000;
    for (let i = 0; i < PAUSE_AFTER_USERS - 1; i++) noteProviderFailure('p', `u${i}`, t0);
    expect(providerPaused('p', t0)).toBe(false);
    noteProviderFailure('p', 'last', t0);
    expect(providerPaused('p', t0)).toBe(true);
    expect(providerPaused('p', t0 + PAUSE_FIRST_MS - 1)).toBe(true);
    // The pause is over: the first caller is the probe, the rest wait for its answer.
    expect(providerPaused('p', t0 + PAUSE_FIRST_MS)).toBe(false);
    expect(providerPaused('p', t0 + PAUSE_FIRST_MS)).toBe(true);
    expect(providerPaused('p', t0 + PAUSE_FIRST_MS + PROBE_MS - 1)).toBe(true);
    // The probe failed: twice as long.
    let now = t0 + PAUSE_FIRST_MS + 1000;
    let pause = PAUSE_FIRST_MS;
    for (let i = 0; i < 8; i++) {
      noteProviderFailure('p', 'probe', now);
      pause = Math.min(pause * 2, PAUSE_MAX_MS);
      expect(providerPaused('p', now + pause - 1)).toBe(true);
      expect(providerPaused('p', now + pause)).toBe(false);
      now += pause + 1;
    }
    expect(pause).toBe(PAUSE_MAX_MS);
  });

  it('refreshes that were already on their way when the pause began do not lengthen it', () => {
    const t0 = 1_000_000;
    for (let i = 0; i < PAUSE_AFTER_USERS; i++) noteProviderFailure('p', `u${i}`, t0);
    // Eight more were in flight when the provider went down, and fail one after another.
    for (let i = 0; i < 8; i++) noteProviderFailure('p', `late${i}`, t0 + 100 + i);
    expect(providerPaused('p', t0 + PAUSE_FIRST_MS - 1)).toBe(true);
    // Still the first pause: it ends after 30 seconds, and the first to ask is the probe.
    expect(providerPaused('p', t0 + PAUSE_FIRST_MS)).toBe(false);

    // The probe fails: one doubling, whatever else fails after it.
    const t1 = t0 + PAUSE_FIRST_MS + 1000;
    noteProviderFailure('p', 'probe', t1);
    for (let i = 0; i < 8; i++) noteProviderFailure('p', `later${i}`, t1 + 1 + i);
    expect(providerPaused('p', t1 + 2 * PAUSE_FIRST_MS - 1)).toBe(true);
    expect(providerPaused('p', t1 + 2 * PAUSE_FIRST_MS)).toBe(false);
  });

  it('one answer ends the pause and forgets the failures', () => {
    for (let i = 0; i < PAUSE_AFTER_USERS; i++) noteProviderFailure('p', `u${i}`, 0);
    expect(providerPaused('p', 1)).toBe(true);
    noteProviderSuccess('p');
    expect(providerPaused('p', 1)).toBe(false);
    for (let i = 0; i < PAUSE_AFTER_USERS - 1; i++) noteProviderFailure('p', `u${i}`, 2);
    expect(providerPaused('p', 3)).toBe(false);
  });

  it('is per provider', () => {
    for (let i = 0; i < PAUSE_AFTER_USERS; i++) noteProviderFailure('p', `u${i}`, 0);
    expect(providerPaused('q', 1)).toBe(false);
  });

  it('recovers end to end: after the pause, a probe that works gives everyone their refresh back', async () => {
    const patrons = await Promise.all(
      Array.from({ length: PAUSE_AFTER_USERS + 2 }, () => patron({ checkedAgo: 2 * DAY, paidThrough: Date.now() + DAY })),
    );
    for (const p of patrons) await status(p.cookie);
    expect(patreonCalls).toBe(PAUSE_AFTER_USERS);
    patreon = 'ended';
    const waiting = patrons[PAUSE_AFTER_USERS];
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + PAUSE_FIRST_MS + 1000 });
    // The probe: served from the cache, refreshed behind it.
    expect(await status(waiting.cookie)).toBe(200);
    expect(patreonCalls).toBe(PAUSE_AFTER_USERS + 1);
    expect(providerPaused('patreon', Date.now())).toBe(false);
    expect(await status(waiting.cookie)).toBe(403);
  });
});
