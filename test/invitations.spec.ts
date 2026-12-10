import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createStartupAPI } from '../src/createStartupAPI';
import { CookieManager } from '../src/CookieManager';
import { Plan } from '../src/billing/Plan';
import { initPlans } from '../src/billing/plansConfig';

const cm = new CookieManager('dev-secret');
let api: ReturnType<typeof createStartupAPI>;

beforeAll(async () => {
  Plan.clear();
  api = createStartupAPI({
    plans: [
      { slug: 'free', name: 'Free' },
      { slug: 'team', name: 'Team', max_members: 3 },
    ],
  });
  // Load the configured plans now: an AccountDO constructed first would install the defaults.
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
  return { id: id.toString(), cookie: `session_id=${await cm.encrypt(`${sessionId}:${id.toString()}`)}` };
}

async function account(plan: string, adminId: string, name = 'Acme') {
  const accountId = env.ACCOUNT.newUniqueId();
  const stub = env.ACCOUNT.get(accountId);
  await stub.updateInfo({ name, plan });
  await stub.addMember(adminId, 1);
  return accountId.toString();
}

async function createInvite(accountId: string, cookie: string, body: unknown = {}) {
  return send(`/users/api/me/accounts/${accountId}/invitations`, { method: 'POST', cookie, body: JSON.stringify(body) });
}

async function inviteFor(accountId: string, cookie: string, role = 0): Promise<string> {
  const res = await createInvite(accountId, cookie, { role });
  expect(res.status).toBe(200);
  return new URL(((await res.json()) as { url: string }).url).pathname;
}

const members = async (accountId: string) => env.ACCOUNT.get(env.ACCOUNT.idFromString(accountId)).getMembers();

describe('creating invitations', () => {
  it('is refused on a single-user plan', async () => {
    const admin = await user('Admin');
    const accountId = await account('free', admin.id);
    expect((await createInvite(accountId, admin.cookie)).status).toBe(403);
  });

  it('works for account admins on a multi-user plan, and lists pending invites without secrets', async () => {
    const admin = await user('Admin');
    const accountId = await account('team', admin.id);
    const res = await createInvite(accountId, admin.cookie, { role: 1 });
    expect(res.status).toBe(200);
    const invite = (await res.json()) as { id: string; url: string; role: number };
    expect(invite.role).toBe(1);
    expect(invite.url).toMatch(new RegExp(`^http://example.com/users/invite/${accountId}/[A-Za-z0-9_-]{43}$`));

    const list = (await (await send(`/users/api/me/accounts/${accountId}/invitations`, { cookie: admin.cookie })).json()) as any[];
    expect(list.map((i) => i.id)).toEqual([invite.id]);
    expect(JSON.stringify(list)).not.toContain(invite.url.split('/').pop()!);
  });

  it('is refused for regular members and for roles other than member or admin', async () => {
    const admin = await user('Admin');
    const member = await user('Member');
    const accountId = await account('team', admin.id);
    await env.ACCOUNT.get(env.ACCOUNT.idFromString(accountId)).addMember(member.id, 0);
    await env.USER.get(env.USER.idFromString(member.id)).addMembership(accountId, 0);

    expect((await createInvite(accountId, member.cookie)).status).toBe(403);
    expect((await createInvite(accountId, admin.cookie, { role: 7 })).status).toBe(400);
  });
});

describe('adding members directly', () => {
  it('is refused for account admins', async () => {
    const admin = await user('Admin');
    const victim = await user('Victim');
    const accountId = await account('team', admin.id);
    const res = await send(`/users/api/me/accounts/${accountId}/members`, {
      method: 'POST',
      cookie: admin.cookie,
      body: JSON.stringify({ user_id: victim.id, role: 0 }),
    });
    expect(res.status).toBe(403);
    expect((await members(accountId)).map((m) => m.user_id)).not.toContain(victim.id);
  });

  it('is still allowed for system admins, regardless of the plan limit', async () => {
    const sysadmin = await user('Sys', env.USER.idFromName('admin'));
    const owner = await user('Owner');
    const other = await user('Other');
    const accountId = await account('free', owner.id);
    const res = await send(`/users/api/me/accounts/${accountId}/members`, {
      method: 'POST',
      cookie: sysadmin.cookie,
      body: JSON.stringify({ user_id: other.id, role: 0 }),
    });
    expect(res.status).toBe(200);
    expect((await members(accountId)).map((m) => m.user_id)).toContain(other.id);
  });
});

describe('the invitation link', () => {
  it('sends logged-out visitors to log in and back', async () => {
    const admin = await user('Admin');
    const accountId = await account('team', admin.id);
    const path = await inviteFor(accountId, admin.cookie);

    const res = await send(path);
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe(`/users/?return_url=${encodeURIComponent(path)}`);
  });

  it('only shows a confirmation on GET: opening the link adds no one', async () => {
    const admin = await user('Admin');
    const invitee = await user('Invitee');
    const accountId = await account('team', admin.id, `<script>alert(1)</script> Co`);
    const path = await inviteFor(accountId, admin.cookie);

    const res = await send(path, { cookie: invitee.cookie });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toContain('<script>alert(1)');
    expect(html).toContain(`<form method="POST" action="${path}">`);
    expect(res.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'");
    expect(res.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect((await members(accountId)).map((m) => m.user_id)).not.toContain(invitee.id);
  });

  it('joins on POST with the invited role, switches to the account, and is single-use', async () => {
    const admin = await user('Admin');
    const invitee = await user('Invitee');
    const second = await user('Second');
    const accountId = await account('team', admin.id);
    const path = await inviteFor(accountId, admin.cookie, 1);

    const res = await send(path, { method: 'POST', cookie: invitee.cookie });
    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toBe('/users/accounts');
    expect((await members(accountId)).find((m) => m.user_id === invitee.id)?.role).toBe(1);
    expect((await env.USER.get(env.USER.idFromString(invitee.id)).getCurrentAccount())?.account_id).toBe(accountId);

    const reuse = await send(path, { method: 'POST', cookie: second.cookie });
    expect(reuse.status).toBe(410);
    expect((await members(accountId)).map((m) => m.user_id)).not.toContain(second.id);
  });

  it('stops working once revoked', async () => {
    const admin = await user('Admin');
    const invitee = await user('Invitee');
    const accountId = await account('team', admin.id);
    const res = await createInvite(accountId, admin.cookie);
    const { id, url } = (await res.json()) as { id: string; url: string };
    await send(`/users/api/me/accounts/${accountId}/invitations/${id}`, { method: 'DELETE', cookie: admin.cookie });

    expect((await send(new URL(url).pathname, { method: 'POST', cookie: invitee.cookie })).status).toBe(410);
  });

  it("refuses to join past the plan's member limit", async () => {
    const admin = await user('Admin');
    const accountId = await account('team', admin.id); // max_members: 3
    const paths = [
      await inviteFor(accountId, admin.cookie),
      await inviteFor(accountId, admin.cookie),
      await inviteFor(accountId, admin.cookie),
    ];
    expect((await send(paths[0], { method: 'POST', cookie: (await user('B')).cookie })).status).toBe(303);
    expect((await send(paths[1], { method: 'POST', cookie: (await user('C')).cookie })).status).toBe(303);
    expect((await send(paths[2], { method: 'POST', cookie: (await user('D')).cookie })).status).toBe(409);
    expect(await members(accountId)).toHaveLength(3);
  });

  it('cannot be accepted by a forged cross-site request', async () => {
    const admin = await user('Admin');
    const victim = await user('Victim');
    const accountId = await account('team', admin.id);
    const path = await inviteFor(accountId, admin.cookie);

    const res = await send(path, {
      method: 'POST',
      cookie: victim.cookie,
      headers: { 'Sec-Fetch-Site': 'cross-site', Origin: 'https://evil.test' },
    });
    expect(res.status).toBe(403);
    expect((await members(accountId)).map((m) => m.user_id)).not.toContain(victim.id);
  });

  it('rejects malformed and unknown links', async () => {
    const someone = await user('Someone');
    expect((await send('/users/invite/not-an-id/abc', { cookie: someone.cookie })).status).toBe(404);
    const admin = await user('Admin');
    const accountId = await account('team', admin.id);
    expect((await send(`/users/invite/${accountId}/wrong-token`, { cookie: someone.cookie })).status).toBe(410);
  });
});
