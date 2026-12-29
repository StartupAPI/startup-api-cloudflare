import { env, createExecutionContext, waitOnExecutionContext, runInDurableObject } from 'cloudflare:test';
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
      { slug: 'roomy', name: 'Roomy', max_members: 10 },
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
  await env.SYSTEM.get(env.SYSTEM.idFromName('global')).registerUser({ id: id.toString(), name, provider: 'test' } as any);
  const { sessionId } = await env.USER.get(id).createSession();
  return { id: id.toString(), cookie: `__Host-session_id=${await cm.encrypt(`${sessionId}:${id.toString()}`)}` };
}

async function account(plan: string, adminId: string, name = 'Acme') {
  const accountId = env.ACCOUNT.newUniqueId();
  const stub = env.ACCOUNT.get(accountId);
  await stub.updateInfo({ name, plan });
  await stub.addMember(adminId, 1);
  return accountId.toString();
}

async function createInvite(accountId: string, cookie: string, body: Record<string, unknown> = {}) {
  return send(`/users/api/me/accounts/${accountId}/invitations`, {
    method: 'POST',
    cookie,
    body: JSON.stringify({ name: 'Invited Person', ...body }),
  });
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
    for (const role of [0, 1]) expect((await createInvite(accountId, admin.cookie, { role })).status).toBe(403);
    // Not for a system admin either, and nothing is stored by the refused calls.
    const sysadmin = await user('Sys', env.USER.idFromName('admin'));
    expect((await createInvite(accountId, sysadmin.cookie)).status).toBe(403);
    expect(await env.ACCOUNT.get(env.ACCOUNT.idFromString(accountId)).listInvitations()).toEqual([]);
  });

  it('made on a multi-user plan cannot be used once the account is on a single-user plan', async () => {
    const admin = await user('Admin');
    const guest = await user('Guest');
    const accountId = await account('team', admin.id);
    const path = await inviteFor(accountId, admin.cookie);
    await env.ACCOUNT.get(env.ACCOUNT.idFromString(accountId)).updateInfo({ plan: 'free' });

    expect((await send(path, { method: 'POST', cookie: guest.cookie, headers: { Origin: 'http://example.com' } })).status).toBe(409);
    expect((await members(accountId)).map((m: any) => m.user_id)).toEqual([admin.id]);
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

describe('keeping track of who was invited', () => {
  const list = async (accountId: string, cookie: string) =>
    (await (await send(`/users/api/me/accounts/${accountId}/invitations`, { cookie })).json()) as any[];

  it('takes an optional name and email, and refuses bad values', async () => {
    const admin = await user('Admin');
    const accountId = await account('roomy', admin.id);

    const tooLong = await createInvite(accountId, admin.cookie, { name: 'x'.repeat(101) });
    expect(tooLong.status).toBe(400);
    expect(await tooLong.text()).toBe('Name is too long');
    expect((await createInvite(accountId, admin.cookie, { name: 7 })).status).toBe(400);
    expect((await createInvite(accountId, admin.cookie, { email: 'not-an-email' })).status).toBe(400);
    expect(await list(accountId, admin.cookie)).toEqual([]);

    const res = await createInvite(accountId, admin.cookie, { name: '  Dana Smith ', email: ' dana@example.com ' });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ name: 'Dana Smith', email: 'dana@example.com', role: 0 });
    // The email is optional: missing and empty both mean none.
    expect(await (await createInvite(accountId, admin.cookie, { name: 'Lee', email: '' })).json()).toMatchObject({ email: null });
    // So is the name: missing, empty and blank all mean none.
    for (const name of [undefined, '', '   ']) {
      expect(await (await createInvite(accountId, admin.cookie, { name })).json()).toMatchObject({ name: null, email: null });
    }
    expect(
      (await list(accountId, admin.cookie))
        .map((i) => [i.name, i.email, i.status])
        .sort((a, b) => String(a[0] ?? '').localeCompare(String(b[0] ?? ''))),
    ).toEqual([
      [null, null, 'pending'],
      [null, null, 'pending'],
      [null, null, 'pending'],
      ['Dana Smith', 'dana@example.com', 'pending'],
      ['Lee', null, 'pending'],
    ]);
  });

  it('shows who accepted, who has not yet, and whose link expired', async () => {
    const admin = await user('Admin');
    const guest = await user('Guest');
    const accountId = await account('team', admin.id);
    const stub = env.ACCOUNT.get(env.ACCOUNT.idFromString(accountId));

    const accepted = new URL(((await (await createInvite(accountId, admin.cookie, { name: 'Dana' })).json()) as any).url).pathname;
    await createInvite(accountId, admin.cookie, { name: 'Lee' });
    await stub.createInvitation(0, admin.id, -1000, { name: 'Sam' }, { maxMembers: 10 });
    expect((await send(accepted, { method: 'POST', cookie: guest.cookie, headers: { Origin: 'http://example.com' } })).status).toBe(303);

    const invites = await list(accountId, admin.cookie);
    const byName = Object.fromEntries(invites.map((i) => [i.name, i]));
    expect(byName.Dana).toMatchObject({ status: 'accepted', accepted_by: guest.id });
    expect(byName.Dana.accepted_at).toBeGreaterThan(0);
    expect(byName.Lee).toMatchObject({ status: 'pending', accepted_by: null, accepted_at: null });
    expect(byName.Sam).toMatchObject({ status: 'expired', accepted_by: null });

    // The list is a log: revoking keeps the row, and nothing but a pending invitation can be revoked.
    const remove = (id: string) =>
      send(`/users/api/me/accounts/${accountId}/invitations/${id}`, { method: 'DELETE', cookie: admin.cookie });
    expect((await remove(byName.Lee.id)).status).toBe(200);
    for (const id of [byName.Dana.id, byName.Sam.id, byName.Lee.id, 'no-such-id']) expect((await remove(id)).status).toBe(409);
    const after = Object.fromEntries((await list(accountId, admin.cookie)).map((i) => [i.name, i]));
    expect(Object.keys(after).sort()).toEqual(['Dana', 'Lee', 'Sam']);
    expect(after.Lee).toMatchObject({ status: 'revoked', revoked_by: admin.id });
    expect(after.Lee.revoked_at).toBeGreaterThan(0);
    expect(after.Dana.status).toBe('accepted');
    expect(after.Sam.status).toBe('expired');
    expect((await members(accountId)).map((m: any) => m.user_id)).toContain(guest.id);
  });

  it('is not readable by regular members, and the page shows the name as text', async () => {
    const admin = await user('Admin');
    const member = await user('Member');
    const accountId = await account('team', admin.id);
    await env.ACCOUNT.get(env.ACCOUNT.idFromString(accountId)).addMember(member.id, 0);
    await env.USER.get(env.USER.idFromString(member.id)).addMembership(accountId, 0);
    const payload = '<img src=x onerror=alert(1)>';
    expect((await createInvite(accountId, admin.cookie, { name: payload })).status).toBe(200);

    expect((await send(`/users/api/me/accounts/${accountId}/invitations`, { cookie: member.cookie })).status).toBe(403);
    expect((await list(accountId, admin.cookie))[0].name).toBe(payload);
    // The list is built with textContent: the invitee's name and email never go through innerHTML.
    const page = await (await env.ASSETS.fetch('http://example.com/users/accounts.html')).text();
    const render = page.slice(page.indexOf('async function loadInvitations()'), page.indexOf('async function updateRole('));
    expect(render).toContain('who.textContent = invite.name');
    expect(render).not.toContain('innerHTML');
  });
});

describe('the admin badge', () => {
  it('marks admins, and only admins, in the server-rendered Team Members list', async () => {
    const admin = await user('Ada Admin');
    const member = await user('Mia Member');
    const accountId = await account('team', admin.id);
    await env.USER.get(env.USER.idFromString(admin.id)).addMembership(accountId, 1);
    await env.USER.get(env.USER.idFromString(admin.id)).switchAccount(accountId);
    await env.ACCOUNT.get(env.ACCOUNT.idFromString(accountId)).addMember(member.id, 0);

    const html = await (await send('/users/accounts', { cookie: admin.cookie })).text();
    const rows = html
      .slice(html.indexOf('id="members-list"'), html.indexOf('id="invitations-section"'))
      .split('class="member-item"')
      .slice(1);
    expect(rows).toHaveLength(2);
    const badge = '<span class="admin-badge">admin</span>';
    expect(rows.find((row) => row.includes('Ada Admin'))).toContain(badge);
    expect(rows.find((row) => row.includes('Mia Member'))).not.toContain(badge);
    // Your own admin row has the badge alone; everyone else keeps the role control.
    expect(rows.find((row) => row.includes('Ada Admin'))).not.toContain('role-select');
    expect(rows.find((row) => row.includes('Mia Member'))).toContain('role-select');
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

  it('names the logged-in user and lets them log out and come back as someone else', async () => {
    const admin = await user('Admin');
    const payload = '<img src=x onerror=alert(1)>';
    const invitee = await user(payload);
    const accountId = await account('team', admin.id);
    const path = await inviteFor(accountId, admin.cookie);

    const html = await (await send(path, { cookie: invitee.cookie })).text();
    expect(html).toContain('You are logged in as');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).not.toContain(payload);

    // The switch is a POST to logout that returns to this very link...
    const action = `/users/logout?return_url=${encodeURIComponent(path)}`;
    expect(html).toContain(`action="${action}"`);
    const out = await send(action, { method: 'POST', cookie: invitee.cookie, headers: { Origin: 'http://example.com' } });
    expect(out.status).toBe(302);
    expect(out.headers.get('Location')).toBe(`http://example.com${path}`);
    expect(out.headers.get('Set-Cookie')).toContain('__Host-session_id=;');
    // ...which, with nobody logged in, asks to log in; the old session no longer works, and no one joined.
    expect((await send(path)).status).toBe(302);
    expect((await send(path, { cookie: invitee.cookie })).status).toBe(302);
    expect(await members(accountId)).toHaveLength(1);

    // Pages without a join button name no one and offer no switch.
    const invalid = await (await send(`${path}x`, { cookie: admin.cookie })).text();
    expect(invalid).not.toContain('You are logged in as');
    expect(invalid).not.toContain('logout');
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

  describe("follows its creator's admin role", () => {
    // Team plan allows 3 members: the account starts with two admins, leaving room for one invitee.
    async function twoAdmins() {
      const owner = await user('Owner');
      const other = await user('Other admin');
      const accountId = await account('team', owner.id);
      await env.ACCOUNT.get(env.ACCOUNT.idFromString(accountId)).addMember(other.id, 1);
      return { owner, other, accountId, stub: env.ACCOUNT.get(env.ACCOUNT.idFromString(accountId)) };
    }

    it('stops working when the admin who made it is removed, so they cannot rejoin through it', async () => {
      const { owner, other, accountId, stub } = await twoAdmins();
      const path = await inviteFor(accountId, other.cookie, 1);
      await stub.removeMember(other.id);

      expect((await send(path, { cookie: other.cookie })).status).toBe(410);
      expect((await send(path, { method: 'POST', cookie: other.cookie })).status).toBe(410);
      expect((await members(accountId)).map((m) => m.user_id)).toEqual([owner.id]);
      const list = (await (await send(`/users/api/me/accounts/${accountId}/invitations`, { cookie: owner.cookie })).json()) as any[];
      expect(list.filter((i) => i.status === 'pending')).toEqual([]);
    });

    it('stops working when the admin who made it is demoted', async () => {
      const { other, accountId, stub } = await twoAdmins();
      const path = await inviteFor(accountId, other.cookie, 1);
      const accomplice = await user('Accomplice');
      await stub.updateMemberRole(other.id, 0);

      expect((await send(path, { method: 'POST', cookie: accomplice.cookie })).status).toBe(410);
      expect((await members(accountId)).map((m) => m.user_id)).not.toContain(accomplice.id);
    });

    it('stops working when a system admin re-adds the admin who made it with the member role', async () => {
      const { owner, other, accountId, stub } = await twoAdmins();
      const path = await inviteFor(accountId, other.cookie, 1);
      await stub.addMember(other.id, 0);

      const list = (await (await send(`/users/api/me/accounts/${accountId}/invitations`, { cookie: owner.cookie })).json()) as any[];
      expect(list.filter((i) => i.status === 'pending')).toEqual([]);
      expect((await send(path, { method: 'POST', cookie: (await user('Accomplice')).cookie })).status).toBe(410);
    });

    it("lists an expired link as expired, even when its creator can't invite any more", async () => {
      const { other, stub } = await twoAdmins();
      await stub.createInvitation(0, other.id, -1000, { name: 'Late' }, { maxMembers: 10 });
      await runInDurableObject(stub, (instance: any) => {
        instance.sql.exec('DELETE FROM members WHERE user_id = ?', other.id);
      });
      const list = (await stub.listInvitations()) as any[];
      expect(list.find((i) => i.name === 'Late')?.status).toBe('expired');
    });

    it('is refused even if it was left pending when its creator lost the role', async () => {
      // Invitations made before this check existed were not revoked on removal or demotion.
      const { other, accountId, stub } = await twoAdmins();
      const path = await inviteFor(accountId, other.cookie, 1);
      await runInDurableObject(stub, (instance: any) => {
        instance.sql.exec('DELETE FROM members WHERE user_id = ?', other.id);
      });

      expect((await send(path, { method: 'POST', cookie: other.cookie })).status).toBe(410);
      const list = (await stub.listInvitations()) as any[];
      expect(list.filter((i) => i.status === 'pending')).toEqual([]);
    });

    it("keeps working when another admin is removed, and the creator's own role change to admin keeps it", async () => {
      const { owner, other, accountId, stub } = await twoAdmins();
      const path = await inviteFor(accountId, owner.cookie, 0);
      await stub.removeMember(other.id);
      await stub.updateMemberRole(owner.id, 1);
      const invitee = await user('Invitee');

      expect((await send(path, { method: 'POST', cookie: invitee.cookie })).status).toBe(303);
      expect((await members(accountId)).find((m) => m.user_id === invitee.id)?.role).toBe(0);
    });

    it('keeps working when a system admin who is not a member made it', async () => {
      const sysadmin = await user('Sys', env.USER.idFromName('admin'));
      const owner = await user('Owner');
      const accountId = await account('team', owner.id);
      const path = await inviteFor(accountId, sysadmin.cookie, 0);
      const invitee = await user('Invitee');

      expect((await send(path, { method: 'POST', cookie: invitee.cookie })).status).toBe(303);
      expect((await members(accountId)).map((m) => m.user_id)).toContain(invitee.id);
    });
  });

  it("refuses to join past the plan's member limit", async () => {
    const admin = await user('Admin');
    const accountId = await account('team', admin.id); // max_members: 3
    // One invitation per open spot, so two. A member added directly then takes one of the spots.
    const paths = [await inviteFor(accountId, admin.cookie), await inviteFor(accountId, admin.cookie)];
    await env.ACCOUNT.get(env.ACCOUNT.idFromString(accountId)).addMember((await user('B')).id, 0);
    expect((await send(paths[0], { method: 'POST', cookie: (await user('C')).cookie })).status).toBe(303);
    expect((await send(paths[1], { method: 'POST', cookie: (await user('D')).cookie })).status).toBe(409);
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

describe('deleting a user', () => {
  it('removes them from their accounts and voids the invitations they made', async () => {
    const sysadmin = await user('Sys', env.USER.idFromName('admin'));
    const owner = await user('Owner');
    const leaver = await user('Leaver');
    const accountId = await account('team', owner.id);
    await env.ACCOUNT.get(env.ACCOUNT.idFromString(accountId)).addMember(leaver.id, 1);
    const path = await inviteFor(accountId, leaver.cookie, 1);

    const res = await send(`/users/admin/api/users/${leaver.id}`, { method: 'DELETE', cookie: sysadmin.cookie });
    expect(res.status).toBe(200);
    expect((await members(accountId)).map((m) => m.user_id)).toEqual([owner.id]);

    // The same person logs in again, gets a new user id, and tries the link they kept.
    const comeback = await user('Leaver again');
    expect((await send(path, { method: 'POST', cookie: comeback.cookie })).status).toBe(410);
    expect((await members(accountId)).map((m) => m.user_id)).toEqual([owner.id]);
  });

  it('frees the seat they held', async () => {
    const sysadmin = await user('Sys', env.USER.idFromName('admin'));
    const owner = await user('Owner');
    const accountId = await account('team', owner.id); // max_members: 3
    const stub = env.ACCOUNT.get(env.ACCOUNT.idFromString(accountId));
    const second = await user('Second');
    const leaver = await user('Leaver');
    await stub.addMember(second.id, 0);
    // Invited while there is a spot; the account is full by the time the link is opened.
    const path = await inviteFor(accountId, owner.cookie, 0);
    await stub.addMember(leaver.id, 0);
    expect((await send(path, { method: 'POST', cookie: (await user('Too early')).cookie })).status).toBe(409);

    await send(`/users/admin/api/users/${leaver.id}`, { method: 'DELETE', cookie: sysadmin.cookie });
    const invitee = await user('Invitee');
    expect((await send(path, { method: 'POST', cookie: invitee.cookie })).status).toBe(303);
    expect((await members(accountId)).map((m) => m.user_id).sort()).toEqual([owner.id, second.id, invitee.id].sort());
  });

  it('is refused, and keeps the user, when an account cannot be left; deleting again finishes it', async () => {
    const sysadmin = await user('Sys', env.USER.idFromName('admin'));
    const owner = await user('Owner');
    const leaver = await user('Leaver');
    const accountId = await account('team', owner.id);
    await env.ACCOUNT.get(env.ACCOUNT.idFromString(accountId)).addMember(leaver.id, 1);
    const leaverStub = env.USER.get(env.USER.idFromString(leaver.id));
    await leaverStub.addMembership('not-a-valid-account-id', 1, false); // removeMember on it fails

    const res = await send(`/users/admin/api/users/${leaver.id}`, { method: 'DELETE', cookie: sysadmin.cookie });
    expect(res.status).not.toBe(200);
    expect(await res.text()).toContain('not deleted');
    expect((await leaverStub.getMemberships()).map((m: any) => m.account_id)).toEqual(['not-a-valid-account-id']);
    expect((await members(accountId)).map((m) => m.user_id)).toEqual([owner.id]);

    await leaverStub.deleteMembership('not-a-valid-account-id');
    expect((await send(`/users/admin/api/users/${leaver.id}`, { method: 'DELETE', cookie: sysadmin.cookie })).status).toBe(200);
  });
});
