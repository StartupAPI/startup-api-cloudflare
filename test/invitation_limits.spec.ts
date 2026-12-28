import { env, createExecutionContext, waitOnExecutionContext, runInDurableObject } from 'cloudflare:test';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createStartupAPI } from '../src/createStartupAPI';
import { CookieManager } from '../src/CookieManager';
import { Plan } from '../src/billing/Plan';
import { initPlans } from '../src/billing/plansConfig';
import { AccountDO } from '../src/storage/AccountDO';

const cm = new CookieManager('dev-secret');
let api: ReturnType<typeof createStartupAPI>;
/** The same app with `invitations.log_size: 2`. */
let smallLog: ReturnType<typeof createStartupAPI>;

const PLANS = [
  { slug: 'free', name: 'Free' },
  { slug: 'team', name: 'Team', max_members: 3 },
  { slug: 'big', name: 'Big', max_members: 10 },
];

beforeAll(async () => {
  Plan.clear();
  api = createStartupAPI({ plans: PLANS });
  smallLog = createStartupAPI({ plans: PLANS, invitations: { log_size: 2 } });
  await send('/users/api/me');
});
afterAll(() => {
  Plan.clear();
  initPlans();
});

async function send(
  path: string,
  init: RequestInit & { cookie?: string; app?: ReturnType<typeof createStartupAPI> } = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (init.cookie) headers.set('Cookie', init.cookie);
  const ctx = createExecutionContext();
  const res = await (init.app ?? api).fetch(new Request(`http://example.com${path}`, { ...init, headers, redirect: 'manual' }), env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

async function user(name: string, id = env.USER.newUniqueId()) {
  await env.USER.get(id).updateProfile({ name });
  const { sessionId } = await env.USER.get(id).createSession();
  return { id: id.toString(), cookie: `__Host-session_id=${await cm.encrypt(`${sessionId}:${id.toString()}`)}` };
}

async function account(plan: string, adminId: string) {
  const accountId = env.ACCOUNT.newUniqueId();
  const stub = env.ACCOUNT.get(accountId);
  await stub.updateInfo({ name: 'Acme', plan });
  await stub.addMember(adminId, 1);
  return accountId.toString();
}

const create = (accountId: string, cookie: string, app = api) =>
  send(`/users/api/me/accounts/${accountId}/invitations`, { method: 'POST', cookie, body: '{}', app });

const stubOf = (accountId: string) => env.ACCOUNT.get(env.ACCOUNT.idFromString(accountId));

async function pending(accountId: string, cookie: string): Promise<{ id: string; status: string }[]> {
  const list = (await (await send(`/users/api/me/accounts/${accountId}/invitations`, { cookie })).json()) as {
    id: string;
    status: string;
  }[];
  return list.filter((invite) => invite.status === 'pending');
}

describe('one open invitation per open spot on the account', () => {
  it('allows as many invitations as the plan leaves spots, and says why the next is refused', async () => {
    const admin = await user('Admin');
    const accountId = await account('team', admin.id); // 3 members allowed, 1 there: 2 spots
    expect((await create(accountId, admin.cookie)).status).toBe(200);
    expect((await create(accountId, admin.cookie)).status).toBe(200);
    const res = await create(accountId, admin.cookie);
    expect(res.status).toBe(409);
    expect(await res.text()).toBe(
      'This account has 2 open spots and 2 open invitations. Revoke one, or wait for one to be accepted or to expire.',
    );
    expect(await pending(accountId, admin.cookie)).toHaveLength(2);
  });

  it('counts the members the account already has, not only what the plan allows', async () => {
    const admin = await user('Admin');
    const accountId = await account('team', admin.id);
    await stubOf(accountId).addMember((await user('Second')).id, 0); // 2 of 3: 1 spot
    expect((await create(accountId, admin.cookie)).status).toBe(200);
    expect((await create(accountId, admin.cookie)).status).toBe(409);
  });

  it('refuses every invitation on a full account, and says it is full', async () => {
    const admin = await user('Admin');
    const accountId = await account('team', admin.id);
    await stubOf(accountId).addMember((await user('Second')).id, 0);
    await stubOf(accountId).addMember((await user('Third')).id, 0);
    const res = await create(accountId, admin.cookie);
    expect(res.status).toBe(409);
    expect(await res.text()).toContain('This account is full: its plan allows 3 members.');
    expect(await pending(accountId, admin.cookie)).toHaveLength(0);
  });

  it('many requests at once cannot pass the limit together', async () => {
    const admin = await user('Admin');
    const accountId = await account('team', admin.id);
    const results = await Promise.all(Array.from({ length: 20 }, () => create(accountId, admin.cookie)));
    expect(results.filter((r) => r.status === 200)).toHaveLength(2);
    expect(results.filter((r) => r.status === 409)).toHaveLength(18);
    expect(await pending(accountId, admin.cookie)).toHaveLength(2);
  });

  it('two admins share one limit', async () => {
    const admin = await user('Admin');
    const second = await user('Second');
    const accountId = await account('big', admin.id);
    await stubOf(accountId).addMember(second.id, 1); // 2 of 10: 8 spots
    for (let i = 0; i < 4; i++) {
      expect((await create(accountId, admin.cookie)).status).toBe(200);
      expect((await create(accountId, second.cookie)).status).toBe(200);
    }
    expect((await create(accountId, admin.cookie)).status).toBe(409);
    expect((await create(accountId, second.cookie)).status).toBe(409);
  });

  it('a system admin is held to the same limit', async () => {
    // ADMIN_IDS is "admin" in the test environment; the admin's id is derived from that name.
    const sysadmin = await user('System Admin', env.USER.idFromName('admin'));
    const owner = await user('Owner');
    const accountId = await account('team', owner.id);
    expect((await create(accountId, sysadmin.cookie)).status).toBe(200);
    expect((await create(accountId, sysadmin.cookie)).status).toBe(200);
    expect((await create(accountId, sysadmin.cookie)).status).toBe(409);
  });

  it('a revoked or expired invitation frees its spot; an accepted one fills it', async () => {
    const admin = await user('Admin');
    const accountId = await account('team', admin.id);
    const first = (await (await create(accountId, admin.cookie)).json()) as { id: string; url: string };
    const second = (await (await create(accountId, admin.cookie)).json()) as { id: string; url: string };
    expect((await create(accountId, admin.cookie)).status).toBe(409);

    // Revoked: the spot is free again.
    await send(`/users/api/me/accounts/${accountId}/invitations/${first.id}`, { method: 'DELETE', cookie: admin.cookie });
    expect((await create(accountId, admin.cookie)).status).toBe(200);
    expect((await create(accountId, admin.cookie)).status).toBe(409);

    // Accepted: the new member has the spot, so one spot and one open invitation are left.
    const invitee = await user('Invitee');
    const join = await send(new URL(second.url).pathname, { method: 'POST', cookie: invitee.cookie });
    expect(join.status).toBe(303);
    expect(await pending(accountId, admin.cookie)).toHaveLength(1);
    expect((await create(accountId, admin.cookie)).status).toBe(409);

    // Expired: the spot is free again.
    await runInDurableObject(stubOf(accountId), async (_instance, state) => {
      state.storage.sql.exec('UPDATE invitations SET expires_at = ? WHERE used_at IS NULL AND revoked_at IS NULL', Date.now() - 1);
    });
    expect(await pending(accountId, admin.cookie)).toHaveLength(0);
    expect((await create(accountId, admin.cookie)).status).toBe(200);
    expect((await create(accountId, admin.cookie)).status).toBe(409);
  });

  it("invitations of an admin who was demoted don't count, and don't work", async () => {
    const admin = await user('Admin');
    const second = await user('Second');
    const accountId = await account('team', admin.id);
    await stubOf(accountId).addMember(second.id, 1); // 2 of 3: 1 spot
    expect((await create(accountId, second.cookie)).status).toBe(200);
    expect((await create(accountId, admin.cookie)).status).toBe(409);
    await stubOf(accountId).updateMemberRole(second.id, 0);
    expect(await pending(accountId, admin.cookie)).toHaveLength(0);
    expect((await create(accountId, admin.cookie)).status).toBe(200);
  });

  it('open invitations left over when the spots shrink stay, and no new one is created', async () => {
    const admin = await user('Admin');
    const accountId = await account('team', admin.id);
    expect((await create(accountId, admin.cookie)).status).toBe(200);
    expect((await create(accountId, admin.cookie)).status).toBe(200);
    // A system admin adds a member directly: one spot, two open invitations.
    await stubOf(accountId).addMember((await user('Added')).id, 0);
    expect(await pending(accountId, admin.cookie)).toHaveLength(2);
    const res = await create(accountId, admin.cookie);
    expect(res.status).toBe(409);
    expect(await res.text()).toContain('1 open spot and 2 open invitations');
  });

  it('a single-user plan still refuses every invitation', async () => {
    const admin = await user('Admin');
    const accountId = await account('free', admin.id);
    expect((await create(accountId, admin.cookie)).status).toBe(403);
  });

  it('sends the limit with the list, for the page', async () => {
    const admin = await user('Admin');
    const accountId = await account('team', admin.id);
    await create(accountId, admin.cookie);
    const res = await send(`/users/api/me/accounts/${accountId}/invitations`, { cookie: admin.cookie });
    expect(res.headers.get('X-Invitation-Limit')).toBe('2');
    expect(res.headers.get('X-Invitation-Open-Spots')).toBe('2');
    const small = await send(`/users/api/me/accounts/${await account('big', admin.id)}/invitations`, {
      cookie: admin.cookie,
      app: smallLog,
    });
    expect(small.headers.get('X-Invitation-Limit')).toBe('2');
    expect(small.headers.get('X-Invitation-Open-Spots')).toBe('9');
  });

  it.each([NaN, Infinity, -1, 0, 1])('the account refuses when it is told a member limit of %s', async (maxMembers) => {
    const admin = await user('Admin');
    const accountId = await account('team', admin.id);
    expect(await stubOf(accountId).createInvitation(0, admin.id, 60_000, {}, { maxMembers })).toEqual({ limit: 0, open: 0, spots: 0 });
  });
});

describe('invitations.log_size', () => {
  it('caps open invitations on a plan with more open spots than the log holds', async () => {
    const admin = await user('Admin');
    const accountId = await account('big', admin.id); // 9 spots, log of 2
    expect((await create(accountId, admin.cookie, smallLog)).status).toBe(200);
    expect((await create(accountId, admin.cookie, smallLog)).status).toBe(200);
    const res = await create(accountId, admin.cookie, smallLog);
    expect(res.status).toBe(409);
    expect(await res.text()).toContain('This account has 2 open invitations, the most it can have at one time.');
    // The default log leaves the same account limited by its spots alone.
    expect((await create(accountId, admin.cookie)).status).toBe(200);
  });

  it('defaults to 200 and is the log the account keeps', () => {
    expect(AccountDO.INVITATION_LOG_SIZE).toBe(200);
  });

  it.each([0, -5, 1.5, 1001, '50', null])('refuses %s as a log size', (log_size) => {
    expect(() => createStartupAPI({ invitations: { log_size: log_size as unknown as number } })).toThrow();
  });

  it('refuses settings it does not know, such as the max_open_invitations that was never released', () => {
    expect(() => createStartupAPI({ invitations: { max_open_invitations: 5 } as any })).toThrow();
  });
});

describe('the invitation log stays bounded', () => {
  it.each([
    ['the default size', undefined, AccountDO.INVITATION_LOG_SIZE],
    ['a configured size', 5, 5],
  ])('creating and revoking for ever keeps the latest rows and every open invitation (%s)', async (_name, logSize, kept) => {
    const admin = await user('Admin');
    const accountId = await account('big', admin.id);
    const stub = stubOf(accountId);
    const keep = (await (await create(accountId, admin.cookie)).json()) as { id: string };
    // Make the kept invitation the oldest row by far, so only its being open protects it.
    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec('UPDATE invitations SET created_at = 1 WHERE id = ?', keep.id);
    });
    for (let i = 0; i < kept + 30; i++) {
      const made = await stub.createInvitation(0, admin.id, 60_000, {}, { maxMembers: 10, logSize });
      if (!('id' in made)) throw new Error('limit reached unexpectedly');
      await stub.revokeInvitation(made.id, admin.id);
    }
    const rows = await runInDurableObject(stub, async (_instance, state) =>
      Array.from(state.storage.sql.exec('SELECT id, revoked_at FROM invitations')).map((r) => ({ ...r })),
    );
    expect(rows.length).toBeLessThanOrEqual(kept + 2);
    expect(rows.some((r) => r.id === keep.id && r.revoked_at === null)).toBe(true);
    expect(await pending(accountId, admin.cookie)).toEqual([expect.objectContaining({ id: keep.id })]);
  });
});
