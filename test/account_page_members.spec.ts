import { env, SELF, runInDurableObject } from 'cloudflare:test';
import { describe, it, expect } from 'vitest';
import { CookieManager } from '../src/CookieManager';

const XSS_NAME = `<img src=x onerror="alert('admin')">`;

async function sessionCookie(userId: string): Promise<string> {
  const { sessionId } = await env.USER.get(env.USER.idFromString(userId)).createSession({ provider: 'google' });
  return `__Host-session_id=${await new CookieManager('dev-secret').encrypt(`${sessionId}:${userId}`)}`;
}

async function newUser(name: string, email: string): Promise<string> {
  const id = env.USER.newUniqueId();
  await env.USER.get(id).updateProfile({ name, email });
  // In the admin index, as after a real login: the admin API looks every id up there.
  await env.SYSTEM.get(env.SYSTEM.idFromName('global')).registerUser({ id: id.toString(), name, email, provider: 'test' });
  return id.toString();
}

/** An account with two admins and two plain members. Returns everyone's id. */
async function setup(adminName = 'Ada Admin') {
  const admin = await newUser(adminName, 'ada-secret@example.test');
  const secondAdmin = await newUser('Second Admin', 'second-secret@example.test');
  const member = await newUser('Mel Member', 'mel-secret@example.test');
  const other = await newUser('Otto Other', 'otto-secret@example.test');
  const accountId = env.ACCOUNT.newUniqueId().toString();
  const accountStub = env.ACCOUNT.get(env.ACCOUNT.idFromString(accountId));
  await accountStub.updateInfo({ name: 'Shared Account' });
  await env.SYSTEM.get(env.SYSTEM.idFromName('global')).registerAccount({ id: accountId, name: 'Shared Account' });
  await accountStub.addMember(admin, 1);
  await accountStub.addMember(secondAdmin, 1);
  await accountStub.addMember(member, 0);
  await accountStub.addMember(other, 0);
  for (const id of [admin, secondAdmin, member, other]) await env.USER.get(env.USER.idFromString(id)).switchAccount(accountId);
  return { admin, secondAdmin, member, other, accountId };
}

async function accountsPage(userId: string): Promise<string> {
  const res = await SELF.fetch('http://example.com/users/accounts', { headers: { Cookie: await sessionCookie(userId) } });
  expect(res.status).toBe(200);
  return res.text();
}

describe('accounts page for a member who is not an admin', () => {
  it('shows the notice and the admins by name', async () => {
    const { member } = await setup();
    const html = await accountsPage(member);
    expect(html).toContain('id="member-notice"');
    expect(html).toContain("Only this account's admins can see the list of members");
    expect(html).toMatch(/<ul class="admin-contacts"><li>Ada Admin<\/li><li>Second Admin<\/li><\/ul>/);
  });

  it('says nothing else about anyone: no other member, no id, no email, no member data', async () => {
    const { admin, secondAdmin, member, other } = await setup();
    const html = await accountsPage(member);
    // Another plain member is not named at all.
    expect(html).not.toContain('Otto Other');
    // Nobody else's id or email, anywhere in the page (markup, data attributes, hidden sections).
    for (const id of [admin, secondAdmin, other]) expect(html).not.toContain(id);
    for (const email of ['ada-secret', 'second-secret', 'otto-secret']) expect(html).not.toContain(email);
    // The member list is not rendered and its data attribute is empty.
    expect(html).toContain('data-ssr-members="[]"');
    expect(html).not.toMatch(/data-user-id="[0-9a-f]+"/);
    // Their own profile is still theirs to see.
    expect(html).toContain(member);
  });

  it("escapes an admin's name", async () => {
    const { member } = await setup(XSS_NAME);
    const html = await accountsPage(member);
    expect(html).not.toContain(XSS_NAME);
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('<li>&lt;img src=x onerror=');
  });

  it('leaves out an admin without a name, and still says to ask an admin when none has one', async () => {
    const member = await newUser('Mel Member', 'mel@example.test');
    const nameless = env.USER.newUniqueId().toString();
    const accountId = env.ACCOUNT.newUniqueId().toString();
    const accountStub = env.ACCOUNT.get(env.ACCOUNT.idFromString(accountId));
    await accountStub.addMember(nameless, 1);
    await accountStub.addMember(member, 0);
    await env.USER.get(env.USER.idFromString(member)).switchAccount(accountId);
    const html = await accountsPage(member);
    expect(html).toContain('id="member-notice"');
    expect(html).not.toContain('class="admin-contacts"');
    expect(html).toContain("ask one of the account's admins");
    expect(html).not.toContain(nameless);
  });

  it('the members API still refuses them', async () => {
    const { member, accountId } = await setup();
    const res = await SELF.fetch(`http://example.com/users/api/me/accounts/${accountId}/members`, {
      headers: { Cookie: await sessionCookie(member) },
    });
    expect(res.status).toBe(403);
  });
});

describe('billing status is for account admins', () => {
  const NEXT_BILLING = 1999999999999;
  const SECRETS = ['past_due', String(NEXT_BILLING), 'next_billing_date', 'next_plan_slug', 'schedule_idx', '&quot;status&quot;'];

  /** The shared account, behind on its payments and about to be downgraded. */
  async function pastDue() {
    const ids = await setup();
    await runInDurableObject(env.ACCOUNT.get(env.ACCOUNT.idFromString(ids.accountId)), (_instance, state) => {
      state.storage.sql.exec(
        'UPDATE account_info SET billing = ? WHERE id = 1',
        JSON.stringify({ plan_slug: 'free', status: 'past_due', schedule_idx: 0, next_billing_date: NEXT_BILLING, next_plan_slug: 'free' }),
      );
    });
    return ids;
  }

  const get = async (path: string, userId: string) =>
    SELF.fetch(`http://example.com${path}`, { headers: { Cookie: await sessionCookie(userId) } });

  it.each(['/users/accounts', '/users/profile'])('a plain member gets none of it in %s', async (path) => {
    const { member } = await pastDue();
    const html = await (await get(path, member)).text();
    for (const secret of SECRETS) expect(html, secret).not.toContain(secret);
    // On the accounts page they still learn which plan the account is on.
    if (path === '/users/accounts') expect(html).toContain('&quot;plan_slug&quot;:&quot;free&quot;');
  });

  it('a plain member gets only the plan from /api/me', async () => {
    const { member } = await pastDue();
    const res = await get('/users/api/me', member);
    const text = await res.clone().text();
    for (const secret of SECRETS) expect(text, secret).not.toContain(secret);
    const me = (await res.json()) as { account: { billing: { state: Record<string, unknown>; plan_details: { slug: string } } } };
    expect(me.account.billing.state).toEqual({ plan_slug: 'free' });
    expect(me.account.billing.plan_details.slug).toBe('free');
  });

  it('a plain member is refused the account details API', async () => {
    const { member, accountId } = await pastDue();
    expect((await get(`/users/api/me/accounts/${accountId}`, member)).status).toBe(403);
  });

  it('an account admin still gets all of it', async () => {
    const { admin, accountId } = await pastDue();
    const me = (await (await get('/users/api/me', admin)).json()) as { account: { billing: { state: Record<string, unknown> } } };
    expect(me.account.billing.state).toMatchObject({ status: 'past_due', next_billing_date: NEXT_BILLING });
    expect(await (await get('/users/accounts', admin)).text()).toContain('past_due');
    const details = (await (await get(`/users/api/me/accounts/${accountId}`, admin)).json()) as { billing: { state: { status: string } } };
    expect(details.billing.state.status).toBe('past_due');
  });

  it('a member who is made an admin gets it, and loses it again when demoted', async () => {
    const { member, accountId } = await pastDue();
    const accountStub = env.ACCOUNT.get(env.ACCOUNT.idFromString(accountId));
    await accountStub.updateMemberRole(member, 1);
    expect(await (await get('/users/api/me', member)).text()).toContain('past_due');
    await accountStub.updateMemberRole(member, 0);
    expect(await (await get('/users/api/me', member)).text()).not.toContain('past_due');
  });
});

describe('accounts page for an account admin', () => {
  it('lists the members and shows no notice', async () => {
    const { admin, other } = await setup();
    const html = await accountsPage(admin);
    expect(html).not.toContain('id="member-notice"');
    expect(html).toContain('Otto Other');
    expect(html).toContain(other);
    expect(html).toMatch(/data-user-id="[0-9a-f]+"/);
  });
});

describe('member role in a request body', () => {
  const BAD_BODIES: [string, unknown][] = [
    ['role 2', { role: 2 }],
    ['role -1', { role: -1 }],
    ['role 1.5', { role: 1.5 }],
    ['role as a string', { role: '1' }],
    ['role true', { role: true }],
    ['role null', { role: null }],
    ['no role', {}],
    ['an extra key', { role: 1, plan: 'pro' }],
    ['a user_id to redirect the change', { role: 1, user_id: 'someone-else' }],
  ];

  async function roleOf(accountId: string, userId: string): Promise<number | undefined> {
    const members = await env.ACCOUNT.get(env.ACCOUNT.idFromString(accountId)).getMembers('/users/');
    return (members as { user_id: string; role: number }[]).find((m) => m.user_id === userId)?.role;
  }

  it.each(BAD_BODIES)('account admin route refuses %s', async (_label, body) => {
    const { admin, other, accountId } = await setup();
    const res = await SELF.fetch(`http://example.com/users/api/me/accounts/${accountId}/members/${other}`, {
      method: 'PATCH',
      headers: { Cookie: await sessionCookie(admin), 'Content-Type': 'application/json', Origin: 'http://example.com' },
      body: JSON.stringify(body),
    });
    expect(res.status).toBe(400);
    expect(await roleOf(accountId, other)).toBe(0);
  });

  it('account admin route accepts 0 and 1', async () => {
    const { admin, other, accountId } = await setup();
    const headers = { Cookie: await sessionCookie(admin), 'Content-Type': 'application/json', Origin: 'http://example.com' };
    const url = `http://example.com/users/api/me/accounts/${accountId}/members/${other}`;
    expect((await SELF.fetch(url, { method: 'PATCH', headers, body: JSON.stringify({ role: 1 }) })).status).toBe(200);
    expect(await roleOf(accountId, other)).toBe(1);
    expect((await SELF.fetch(url, { method: 'PATCH', headers, body: JSON.stringify({ role: 0 }) })).status).toBe(200);
    expect(await roleOf(accountId, other)).toBe(0);
  });

  async function systemAdminCookie(): Promise<string> {
    // ADMIN_IDS is "admin" in the test environment; the admin's id is derived from that name.
    const id = env.USER.idFromName('admin');
    await env.USER.get(id).updateProfile({ name: 'System Admin' });
    return sessionCookie(id.toString());
  }

  it.each(BAD_BODIES)('system admin route refuses %s on a role change', async (_label, body) => {
    const { other, accountId } = await setup();
    const res = await SELF.fetch(`http://example.com/users/admin/api/accounts/${accountId}/members/${other}`, {
      method: 'PATCH',
      headers: { Cookie: await systemAdminCookie(), 'Content-Type': 'application/json', Origin: 'http://example.com' },
      body: JSON.stringify(body),
    });
    expect(res.status).toBe(400);
    expect(await roleOf(accountId, other)).toBe(0);
  });

  it.each([
    ['role 2', { role: 2 }],
    ['role as a string', { role: '1' }],
    ['no role', {}],
    ['an extra key', { role: 0, plan: 'pro' }],
  ] as [string, Record<string, unknown>][])('system admin route refuses %s when adding a member', async (_label, body) => {
    const { accountId } = await setup();
    const newcomer = await newUser('New Comer', 'new@example.test');
    const res = await SELF.fetch(`http://example.com/users/admin/api/accounts/${accountId}/members`, {
      method: 'POST',
      headers: { Cookie: await systemAdminCookie(), 'Content-Type': 'application/json', Origin: 'http://example.com' },
      body: JSON.stringify({ user_id: newcomer, ...body }),
    });
    expect(res.status).toBe(400);
    expect(await roleOf(accountId, newcomer)).toBeUndefined();
  });

  it('system admin route accepts 0 and 1', async () => {
    const { other, accountId } = await setup();
    const headers = { Cookie: await systemAdminCookie(), 'Content-Type': 'application/json', Origin: 'http://example.com' };
    const newcomer = await newUser('New Comer', 'new@example.test');
    const add = await SELF.fetch(`http://example.com/users/admin/api/accounts/${accountId}/members`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ user_id: newcomer, role: 0 }),
    });
    expect(add.status).toBe(200);
    expect(await roleOf(accountId, newcomer)).toBe(0);
    const patch = await SELF.fetch(`http://example.com/users/admin/api/accounts/${accountId}/members/${other}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ role: 1 }),
    });
    expect(patch.status).toBe(200);
    expect(await roleOf(accountId, other)).toBe(1);
  });
});
