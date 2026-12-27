import { env, createExecutionContext, waitOnExecutionContext, runInDurableObject } from 'cloudflare:test';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createStartupAPI } from '../src/createStartupAPI';
import { CookieManager } from '../src/CookieManager';
import { Plan } from '../src/billing/Plan';
import { initPlans } from '../src/billing/plansConfig';
import { AccountDO } from '../src/storage/AccountDO';

const cm = new CookieManager('dev-secret');
let api: ReturnType<typeof createStartupAPI>;

beforeAll(async () => {
  Plan.clear();
  api = createStartupAPI({
    plans: [
      { slug: 'free', name: 'Free' },
      { slug: 'team', name: 'Team', max_members: 3 },
      { slug: 'careful', name: 'Careful', max_members: 10, max_open_invitations: 2 },
      { slug: 'generous', name: 'Generous', max_members: 2, max_open_invitations: 5 },
    ],
  });
  await send('/users/api/me');
});
afterAll(() => {
  Plan.clear();
  initPlans();
});

async function send(path: string, init: RequestInit & { cookie?: string } = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  if (init.cookie) headers.set('Cookie', init.cookie);
  const ctx = createExecutionContext();
  const res = await api.fetch(new Request(`http://example.com${path}`, { ...init, headers, redirect: 'manual' }), env, ctx);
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

const create = (accountId: string, cookie: string, body: Record<string, unknown> = {}) =>
  send(`/users/api/me/accounts/${accountId}/invitations`, { method: 'POST', cookie, body: JSON.stringify(body) });

async function pending(accountId: string, cookie: string): Promise<{ id: string; status: string }[]> {
  const list = (await (await send(`/users/api/me/accounts/${accountId}/invitations`, { cookie })).json()) as {
    id: string;
    status: string;
  }[];
  return list.filter((invite) => invite.status === 'pending');
}

describe('Plan.max_open_invitations', () => {
  it('defaults to max_members', () => {
    expect(new Plan({ slug: 'a', name: 'A', max_members: 7 }).max_open_invitations).toBe(7);
    expect(new Plan({ slug: 'a', name: 'A' }).max_open_invitations).toBe(1);
  });

  it('takes a whole positive number', () => {
    expect(new Plan({ slug: 'a', name: 'A', max_members: 7, max_open_invitations: 3 }).max_open_invitations).toBe(3);
    expect(new Plan({ slug: 'a', name: 'A', max_members: 2, max_open_invitations: 9 }).max_open_invitations).toBe(9);
  });

  it.each([0, -1, 1.5, Infinity, NaN, '5' as unknown as number])('cannot be switched off with %s: the default applies', (value) => {
    expect(new Plan({ slug: 'a', name: 'A', max_members: 4, max_open_invitations: value }).max_open_invitations).toBe(4);
  });
});

describe('open invitations are limited by the plan', () => {
  it('refuses the invitation past max_members by default, and says why', async () => {
    const admin = await user('Admin');
    const accountId = await account('team', admin.id);
    for (let i = 0; i < 3; i++) expect((await create(accountId, admin.cookie)).status).toBe(200);
    const res = await create(accountId, admin.cookie);
    expect(res.status).toBe(409);
    expect(await res.text()).toContain('3 open invitations');
    expect(await pending(accountId, admin.cookie)).toHaveLength(3);
  });

  it("uses the plan's own limit when it has one, smaller or larger than max_members", async () => {
    const admin = await user('Admin');
    const careful = await account('careful', admin.id);
    for (let i = 0; i < 2; i++) expect((await create(careful, admin.cookie)).status).toBe(200);
    expect((await create(careful, admin.cookie)).status).toBe(409);

    const generous = await account('generous', admin.id);
    for (let i = 0; i < 5; i++) expect((await create(generous, admin.cookie)).status).toBe(200);
    expect((await create(generous, admin.cookie)).status).toBe(409);
  });

  it('many requests at once cannot pass the limit together', async () => {
    const admin = await user('Admin');
    const accountId = await account('team', admin.id);
    const results = await Promise.all(Array.from({ length: 20 }, () => create(accountId, admin.cookie)));
    expect(results.filter((r) => r.status === 200)).toHaveLength(3);
    expect(results.filter((r) => r.status === 409)).toHaveLength(17);
    expect(await pending(accountId, admin.cookie)).toHaveLength(3);
  });

  it('two admins share one limit', async () => {
    const admin = await user('Admin');
    const second = await user('Second');
    const accountId = await account('team', admin.id);
    await env.ACCOUNT.get(env.ACCOUNT.idFromString(accountId)).addMember(second.id, 1);
    expect((await create(accountId, admin.cookie)).status).toBe(200);
    expect((await create(accountId, second.cookie)).status).toBe(200);
    expect((await create(accountId, admin.cookie)).status).toBe(200);
    expect((await create(accountId, second.cookie)).status).toBe(409);
  });

  it('a system admin is held to the same limit', async () => {
    // ADMIN_IDS is "admin" in the test environment; the admin's id is derived from that name.
    const sysadmin = await user('System Admin', env.USER.idFromName('admin'));
    const owner = await user('Owner');
    const accountId = await account('careful', owner.id);
    expect((await create(accountId, sysadmin.cookie)).status).toBe(200);
    expect((await create(accountId, sysadmin.cookie)).status).toBe(200);
    expect((await create(accountId, sysadmin.cookie)).status).toBe(409);
  });

  it('a revoked, accepted or expired invitation frees its place', async () => {
    const admin = await user('Admin');
    const accountId = await account('careful', admin.id);
    const first = (await (await create(accountId, admin.cookie)).json()) as { id: string; url: string };
    const second = (await (await create(accountId, admin.cookie)).json()) as { id: string; url: string };
    expect((await create(accountId, admin.cookie)).status).toBe(409);

    // Revoked.
    await send(`/users/api/me/accounts/${accountId}/invitations/${first.id}`, { method: 'DELETE', cookie: admin.cookie });
    const third = await create(accountId, admin.cookie);
    expect(third.status).toBe(200);
    expect((await create(accountId, admin.cookie)).status).toBe(409);

    // Accepted.
    const invitee = await user('Invitee');
    const join = await send(new URL(second.url).pathname, { method: 'POST', cookie: invitee.cookie });
    expect(join.status).toBe(303);
    expect((await create(accountId, admin.cookie)).status).toBe(200);
    expect((await create(accountId, admin.cookie)).status).toBe(409);

    // Expired.
    await runInDurableObject(env.ACCOUNT.get(env.ACCOUNT.idFromString(accountId)), async (_instance, state) => {
      state.storage.sql.exec('UPDATE invitations SET expires_at = ? WHERE used_at IS NULL AND revoked_at IS NULL', Date.now() - 1);
    });
    expect(await pending(accountId, admin.cookie)).toHaveLength(0);
    expect((await create(accountId, admin.cookie)).status).toBe(200);
  });

  it("invitations of an admin who was demoted don't count, and don't work", async () => {
    const admin = await user('Admin');
    const second = await user('Second');
    const accountId = await account('careful', admin.id);
    const stub = env.ACCOUNT.get(env.ACCOUNT.idFromString(accountId));
    await stub.addMember(second.id, 1);
    expect((await create(accountId, second.cookie)).status).toBe(200);
    expect((await create(accountId, second.cookie)).status).toBe(200);
    expect((await create(accountId, admin.cookie)).status).toBe(409);
    await stub.updateMemberRole(second.id, 0);
    expect(await pending(accountId, admin.cookie)).toHaveLength(0);
    expect((await create(accountId, admin.cookie)).status).toBe(200);
  });

  it('a single-user plan still refuses every invitation', async () => {
    const admin = await user('Admin');
    const accountId = await account('free', admin.id);
    expect((await create(accountId, admin.cookie)).status).toBe(403);
  });

  it('called without a limit, the account allows one open invitation', async () => {
    const admin = await user('Admin');
    const accountId = await account('team', admin.id);
    const stub = env.ACCOUNT.get(env.ACCOUNT.idFromString(accountId));
    expect(await stub.createInvitation(0, admin.id, 60_000)).toHaveProperty('token');
    expect(await stub.createInvitation(0, admin.id, 60_000)).toEqual({ limit: 1, open: 1 });
  });
});

describe('the invitation log stays bounded', () => {
  it('creating and revoking for ever keeps the latest rows and every open invitation', async () => {
    const admin = await user('Admin');
    const accountId = await account('careful', admin.id);
    const stub = env.ACCOUNT.get(env.ACCOUNT.idFromString(accountId));
    const keep = (await (await create(accountId, admin.cookie)).json()) as { id: string };
    // Make the kept invitation the oldest row by far, so only its being open protects it.
    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec('UPDATE invitations SET created_at = 1 WHERE id = ?', keep.id);
    });
    const extra = 30;
    for (let i = 0; i < AccountDO.INVITATION_LOG_SIZE + extra; i++) {
      const made = await stub.createInvitation(0, admin.id, 60_000, {}, 2);
      if (!('id' in made)) throw new Error('limit reached unexpectedly');
      await stub.revokeInvitation(made.id, admin.id);
    }
    const rows = await runInDurableObject(stub, async (_instance, state) =>
      Array.from(state.storage.sql.exec('SELECT id, revoked_at FROM invitations')).map((r) => ({ ...r })),
    );
    expect(rows.length).toBeLessThanOrEqual(AccountDO.INVITATION_LOG_SIZE + 2);
    expect(rows.some((r) => r.id === keep.id && r.revoked_at === null)).toBe(true);
    expect(await pending(accountId, admin.cookie)).toEqual([expect.objectContaining({ id: keep.id })]);
  });
});
