import { env } from 'cloudflare:test';
import { describe, it, expect, afterEach } from 'vitest';
import { PatreonProvider } from '../src/auth/PatreonProvider';
import { parsePatreonIdentity } from '../src/entitlements/patreon';

function identity(
  memberStatus: string | null,
  tiers: Array<{ id: string; benefits: string[] }>,
  opts: { amount?: number; campaign?: string | null; nextCharge?: string | null } = {},
) {
  const included: any[] = [];
  if (memberStatus !== null || tiers.length) {
    included.push({
      type: 'member',
      id: 'm1',
      attributes: {
        patron_status: memberStatus,
        currently_entitled_amount_cents: opts.amount ?? null,
        next_charge_date: opts.nextCharge ?? null,
      },
      relationships: {
        currently_entitled_tiers: { data: tiers.map((t) => ({ type: 'tier', id: t.id })) },
        ...(opts.campaign === null ? {} : { campaign: { data: { type: 'campaign', id: opts.campaign ?? 'camp-1' } } }),
      },
    });
    for (const t of tiers) {
      included.push({
        type: 'tier',
        id: t.id,
        attributes: { title: t.id },
        relationships: { benefits: { data: t.benefits.map((b) => ({ type: 'benefit', id: b })) } },
      });
    }
  }
  return {
    data: { type: 'user', id: 'user-1', relationships: { memberships: { data: included.length ? [{ type: 'member', id: 'm1' }] : [] } } },
    included,
  };
}

describe('parsePatreonIdentity', () => {
  it('parses an active patron with multiple tiers and dedupes benefits', () => {
    const json = identity(
      'active_patron',
      [
        { id: 't1', benefits: ['benefit-vip', 'b-shared'] },
        { id: 't2', benefits: ['b-shared'] },
      ],
      { amount: 500 },
    );

    const result = parsePatreonIdentity(json);
    expect(result.patron_status).toBe('active_patron');
    expect(result.is_active_patron).toBe(true);
    expect(result.entitled_tier_ids.sort()).toEqual(['t1', 't2']);
    expect(result.entitled_benefit_ids.sort()).toEqual(['b-shared', 'benefit-vip']);
    expect(result.pledge_amount_cents).toBe(500);
  });

  it('returns an empty entitlement when there are no memberships', () => {
    const result = parsePatreonIdentity(identity(null, []));
    expect(result).toEqual({
      patron_status: null,
      is_active_patron: false,
      entitled_tier_ids: [],
      entitled_benefit_ids: [],
      pledge_amount_cents: null,
      next_charge_at: null,
    });
  });

  it('marks a declined patron as not active', () => {
    const result = parsePatreonIdentity(identity('declined_patron', [{ id: 't1', benefits: ['b1'] }]));
    expect(result.patron_status).toBe('declined_patron');
    expect(result.is_active_patron).toBe(false);
    expect(result.entitled_benefit_ids).toEqual(['b1']);
  });

  it('filters memberships by campaign id when provided', () => {
    const json = identity('active_patron', [{ id: 't1', benefits: ['b1'] }], { campaign: 'other-campaign' });
    // Looking for our campaign 'camp-1' → the membership for 'other-campaign' is ignored.
    const result = parsePatreonIdentity(json, 'camp-1');
    expect(result.is_active_patron).toBe(false);
    expect(result.entitled_benefit_ids).toEqual([]);
  });

  it("skips a membership with no campaign when a campaign id is configured (it may be another creator's)", () => {
    const json = identity('active_patron', [{ id: 't1', benefits: ['b1'] }], { campaign: null });
    const result = parsePatreonIdentity(json, 'camp-1');
    expect(result.is_active_patron).toBe(false);
    expect(result.pledge_amount_cents).toBeNull();
    expect(result.entitled_benefit_ids).toEqual([]);
    // Without a configured campaign every membership counts, as before.
    expect(parsePatreonIdentity(json).is_active_patron).toBe(true);
  });

  it('handles malformed input gracefully', () => {
    expect(parsePatreonIdentity(null).is_active_patron).toBe(false);
    expect(parsePatreonIdentity({}).is_active_patron).toBe(false);
  });
});

describe('PatreonProvider.fetchEntitlements', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it("asks Patreon for each membership's campaign, which the campaign filter needs", async () => {
    let requested = '';
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      requested = typeof input === 'string' ? input : input instanceof URL ? input.toString() : (input as Request).url;
      return Response.json({ data: { type: 'user', id: 'u', relationships: { memberships: { data: [] } } }, included: [] });
    }) as typeof fetch;

    await PatreonProvider.create(env, 'http://example.com/users/auth', { campaignId: 'camp-1' })!.fetchEntitlements('token');

    const include = new URL(requested).searchParams.get('include')!.split(',');
    expect(include).toContain('memberships.campaign');
  });

  it('asks for the next charge date and reports it as the end of the paid period', async () => {
    let requested = '';
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      requested = typeof input === 'string' ? input : input instanceof URL ? input.toString() : (input as Request).url;
      return Response.json(identity('active_patron', [{ id: 't1', benefits: [] }], { nextCharge: '2026-02-01T00:00:00.000+00:00' }));
    }) as typeof fetch;

    const result = await PatreonProvider.create(env, 'http://example.com/users/auth', {})!.fetchEntitlements('token');

    expect(new URL(requested).searchParams.get('fields[member]')!.split(',')).toContain('next_charge_date');
    expect(result.paid_through).toBe(Date.parse('2026-02-01T00:00:00Z'));
    expect(result.patreon?.next_charge_at).toBe(Date.parse('2026-02-01T00:00:00Z'));
  });

  it('reports no end of the paid period when Patreon gives no valid next charge date', async () => {
    for (const nextCharge of [null, 'not a date']) {
      globalThis.fetch = (async () => Response.json(identity('active_patron', [], { nextCharge }))) as unknown as typeof fetch;
      const result = await PatreonProvider.create(env, 'http://example.com/users/auth', {})!.fetchEntitlements('token');
      expect(result.paid_through).toBeNull();
    }
  });

  it('takes the earliest next charge among the memberships that grant something, and none if one has no date', async () => {
    const member = (id: string, status: string | null, tiers: string[], nextCharge: string | null, amount = 500) => ({
      type: 'member',
      id,
      attributes: { patron_status: status, next_charge_date: nextCharge, currently_entitled_amount_cents: amount },
      relationships: { currently_entitled_tiers: { data: tiers.map((t) => ({ type: 'tier', id: t })) } },
    });
    const body = (...members: any[]) => ({
      data: { type: 'user', id: 'u', relationships: { memberships: { data: members.map((m) => ({ type: 'member', id: m.id })) } } },
      included: members,
    });
    const paidThrough = async (json: any) => {
      globalThis.fetch = (async () => Response.json(json)) as unknown as typeof fetch;
      return (await PatreonProvider.create(env, 'http://example.com/users/auth', {})!.fetchEntitlements('token')).paid_through;
    };

    // An annual pledge elsewhere doesn't stretch the monthly one's period.
    expect(
      await paidThrough(
        body(member('m1', 'active_patron', ['t1'], '2026-02-01T00:00:00Z'), member('m2', 'active_patron', ['t2'], '2026-12-01T00:00:00Z')),
      ),
    ).toBe(Date.parse('2026-02-01T00:00:00Z'));
    // A former membership that grants nothing is ignored.
    expect(
      await paidThrough(
        body(member('m1', 'active_patron', ['t1'], '2026-02-01T00:00:00Z'), member('m2', 'former_patron', [], '2027-01-01T00:00:00Z')),
      ),
    ).toBe(Date.parse('2026-02-01T00:00:00Z'));
    // One granting membership without a date makes the period unknown.
    expect(
      await paidThrough(body(member('m1', 'active_patron', ['t1'], '2026-12-01T00:00:00Z'), member('m2', 'declined_patron', ['t2'], null))),
    ).toBeNull();
    // A free membership (no status, $0, a free tier, no date, as Patreon sends it) has no paid period:
    // it doesn't make a paid one's period unknown, and alone it leaves the period unknown.
    const free = member('m3', null, ['free'], null, 0);
    expect(await paidThrough(body(member('m1', 'active_patron', ['t1'], '2026-02-01T00:00:00Z'), free))).toBe(
      Date.parse('2026-02-01T00:00:00Z'),
    );
    expect(await paidThrough(body(free))).toBeNull();
  });
});
