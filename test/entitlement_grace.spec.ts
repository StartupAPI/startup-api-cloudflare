import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { CookieManager } from '../src/CookieManager';
import { createStartupAPI } from '../src/createStartupAPI';
import { AccessPolicy } from '../src/policy/accessPolicy';
import type { StartupAPIConfig } from '../src/schemas/config';

// A Patreon user whose cached entitlements can't be refreshed: they revoked the app at Patreon (no
// usable token is left) or Patreon is down. The cache must not grant their perks forever.

const cookieManager = new CookieManager(env.SESSION_SECRET);
const DAY = 24 * 60 * 60 * 1000;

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

beforeEach(() => AccessPolicy.reset());
afterAll(() => AccessPolicy.reset());

let patreonCalls: string[];
let patreonDown: boolean;
beforeEach(() => {
  patreonCalls = [];
  patreonDown = false;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes('patreon.com')) {
      patreonCalls.push(url);
      return new Response(patreonDown ? 'unavailable' : 'unauthorized', { status: patreonDown ? 503 : 401 }) as any;
    }
    return new Response('<html><body>origin</body></html>', { status: 200, headers: { 'Content-Type': 'text/html' } }) as any;
  });
});
afterEach(() => vi.restoreAllMocks());

/** A patron with `benefit-vip`, last checked `checkedAgo` ms ago, paid through `paidThrough` (absent: unknown). */
async function patron(opts: { checkedAgo: number; paidThrough?: number | null; tokens?: boolean }) {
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
    // Without tokens nothing can be refreshed, as after an `invalid_grant`.
    access_token: opts.tokens ? 'revoked-access-token' : null,
    refresh_token: null,
    expires_at: null,
  } as any);
  const { sessionId } = await userStub.createSession({ provider: 'patreon', subject_id: subjectId });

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
  return cookieManager.encrypt(`${sessionId}:${userIdStr}`);
}

async function special(cookie: string, patreonOptions: Record<string, unknown> = {}) {
  const api = createStartupAPI({
    accessPolicy: POLICY,
    providers: { patreon: { campaignId: 'test-campaign', ...patreonOptions } },
  } as StartupAPIConfig);
  const ctx = createExecutionContext();
  const res = await api.fetch(new Request('http://example.com/special', { headers: { Cookie: `__Host-session_id=${cookie}` } }), env, ctx);
  await waitOnExecutionContext(ctx);
  return res.status;
}

describe('cached entitlements that cannot be refreshed', () => {
  it('are honored until the end of the paid period', async () => {
    const cookie = await patron({ checkedAgo: 10 * DAY, paidThrough: Date.now() + 5 * DAY });
    expect(await special(cookie)).toBe(200);
  });

  it('are honored for the grace period after the paid period ends', async () => {
    const cookie = await patron({ checkedAgo: 10 * DAY, paidThrough: Date.now() - 2 * DAY });
    expect(await special(cookie)).toBe(200);
  });

  it('are dropped once the paid period and the grace period are over, after the user revoked the app', async () => {
    const cookie = await patron({ checkedAgo: 40 * DAY, paidThrough: Date.now() - 4 * DAY });
    expect(await special(cookie)).toBe(403);
  });

  it('are dropped the same way when the access token is refused', async () => {
    const cookie = await patron({ checkedAgo: 40 * DAY, paidThrough: Date.now() - 4 * DAY, tokens: true });
    expect(await special(cookie)).toBe(403);
    expect(patreonCalls.length).toBeGreaterThan(0);
  });

  it('are dropped the same way while Patreon is down', async () => {
    patreonDown = true;
    const cookie = await patron({ checkedAgo: 40 * DAY, paidThrough: Date.now() - 4 * DAY, tokens: true });
    expect(await special(cookie)).toBe(403);
  });

  it('without a known paid period, last only the grace period after the last successful check', async () => {
    expect(await special(await patron({ checkedAgo: 2 * DAY }))).toBe(200);
    expect(await special(await patron({ checkedAgo: 4 * DAY }))).toBe(403);
    expect(await special(await patron({ checkedAgo: 4 * DAY, paidThrough: null }))).toBe(403);
  });

  it('follow a configured grace period', async () => {
    const cookie = await patron({ checkedAgo: 40 * DAY, paidThrough: Date.now() - 4 * DAY });
    expect(await special(cookie, { entitlementGrace: { days: 7 } })).toBe(200);
    const late = await patron({ checkedAgo: 40 * DAY, paidThrough: Date.now() - 60 * 60 * 1000 });
    expect(await special(late, { entitlementGrace: 0 })).toBe(403);
  });

  it('with the TTL off, are re-checked once the paid period and grace are over, and dropped if that fails', async () => {
    const lapsed = await patron({ checkedAgo: 40 * DAY, paidThrough: Date.now() - 4 * DAY, tokens: true });
    expect(await special(lapsed, { entitlementTtl: false })).toBe(403);
    expect(patreonCalls.length).toBeGreaterThan(0);

    // Without a known paid period, the grace period counts from the last successful check.
    const unknown = await patron({ checkedAgo: 4 * DAY, tokens: true });
    expect(await special(unknown, { entitlementTtl: false })).toBe(403);
    const recent = await patron({ checkedAgo: 2 * DAY, tokens: true });
    patreonCalls = [];
    expect(await special(recent, { entitlementTtl: false })).toBe(200);
    expect(patreonCalls).toEqual([]);
  });

  for (const ttl of [{}, { entitlementTtl: false }]) {
    it(`once lapsed, are not re-fetched on every request (${JSON.stringify(ttl)})`, async () => {
      const cookie = await patron({ checkedAgo: 40 * DAY, paidThrough: Date.now() - 4 * DAY, tokens: true });
      expect(await special(cookie, ttl)).toBe(403);
      const first = patreonCalls.length;
      expect(first).toBeGreaterThan(0);

      expect(await special(cookie, ttl)).toBe(403);
      expect(await special(cookie, ttl)).toBe(403);
      expect(patreonCalls.length).toBe(first);
    });
  }
});
