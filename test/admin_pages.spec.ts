import { env, SELF } from 'cloudflare:test';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Plan } from '../src/billing/Plan';
import { initPlans } from '../src/billing/plansConfig';
import { CookieManager } from '../src/CookieManager';
import { IMPERSONATION_TTL_MS } from '../src/handlers/utils';
import { sha256Hex } from '../src/crypto/keys';
import { images } from './fixtures/images';

// The system admin pages are rendered on the server: the response is the page, with its data, and
// the browser runs no inline script. These tests read the HTML the worker sends.

const XSS = '<img src=x onerror=alert(1)>';
const XSS_ATTR = '"><script>alert(1)</script>';
const ORIGIN = 'http://example.com';
const cookieManager = new CookieManager(env.SESSION_SECRET);
const systemStub = () => env.SYSTEM.get(env.SYSTEM.idFromName('global'));

async function sessionCookie(
  id: DurableObjectId,
  meta?: Record<string, unknown>,
  ttl?: number,
): Promise<{ cookie: string; sessionId: string }> {
  const { sessionId } = await env.USER.get(id).createSession(meta, ttl);
  return { cookie: `__Host-session_id=${await cookieManager.encrypt(`${sessionId}:${id.toString()}`)}`, sessionId };
}

// ADMIN_IDS is "admin" in the test environment; the admin's id is derived from that name.
const adminId = () => env.USER.idFromName('admin');
const adminCookie = async () => (await sessionCookie(adminId())).cookie;

const get = (path: string, cookie?: string) =>
  SELF.fetch(`${ORIGIN}${path}`, { headers: cookie ? { Cookie: cookie } : {}, redirect: 'manual' });

async function makeUser(name: string, email: string): Promise<string> {
  const id = env.USER.newUniqueId();
  await env.USER.get(id).updateProfile({ name, email });
  await systemStub().registerUser({ id: id.toString(), name, email, provider: 'test' });
  return id.toString();
}

async function makeAccount(name: string, memberId?: string, role = 0): Promise<string> {
  const { id } = await systemStub().registerAccount({ name, plan: 'free' });
  if (memberId) await env.ACCOUNT.get(env.ACCOUNT.idFromString(id)).addMember(memberId, role);
  return id;
}

/** Every real tag in the page. Escaped text holds no "<", so a payload never shows up here. */
const tags = (html: string) => html.match(/<[a-zA-Z][^>]*>/g) ?? [];

function expectNoInlineScript(html: string) {
  // Attribute values are dropped first: escaped text inside one is not an attribute.
  for (const tag of tags(html).map((t) => t.replace(/"[^"]*"/g, '""'))) {
    expect(tag, 'no inline event handler').not.toMatch(/\son[a-z]+\s*=/i);
    expect(tag, 'no style attribute').not.toMatch(/\sstyle\s*=/i);
    if (/^<script/i.test(tag)) expect(tag, 'scripts are files, never inline').toMatch(/\ssrc=""/);
    expect(tag).not.toMatch(/javascript:/i);
  }
  expect(html).not.toContain('{{ssr:');
}

describe('admin pages are rendered on the server', () => {
  it('the dashboard arrives with its users, accounts and no script of its own', async () => {
    const cookie = await adminCookie();
    const userId = await makeUser('Dash User', 'dash@example.com');
    const accountId = await makeAccount('Dash Account', userId);
    const res = await get('/users/admin/', cookie);
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    const html = await res.text();
    expect(html).toContain(`<a href="/users/admin/users/${userId}">Dash User</a>`);
    expect(html).toContain(`<a href="/users/admin/accounts/${accountId}">Dash Account</a>`);
    expect(html).toContain('dash@example.com');
    expectNoInlineScript(html);
  });

  it('sends a policy that lets no inline script run and nothing load from elsewhere', async () => {
    const cookie = await adminCookie();
    const userId = await makeUser('Csp User', 'csp@example.com');
    const accountId = await makeAccount('Csp Account');
    for (const path of ['/users/admin/', `/users/admin/users/${userId}`, `/users/admin/accounts/${accountId}`, '/users/admin/users/nope']) {
      const csp = (await get(path, cookie)).headers.get('Content-Security-Policy')!;
      const directive = (name: string) =>
        csp
          .split(';')
          .map((d) => d.trim())
          .find((d) => d.startsWith(`${name} `));
      expect(directive('default-src'), path).toBe("default-src 'none'");
      expect(directive('script-src'), path).toBe("script-src 'self'");
      expect(directive('img-src'), path).toBe("img-src 'self'");
      expect(directive('connect-src'), path).toBe("connect-src 'self'");
      expect(directive('base-uri'), path).toBe("base-uri 'none'");
      expect(directive('frame-ancestors'), path).toBe("frame-ancestors 'none'");
    }
  });

  it('shows names, emails and search text as text everywhere', async () => {
    const cookie = await adminCookie();
    const userId = await makeUser(XSS, `x${XSS_ATTR}@example.com`);
    const accountId = await makeAccount(`Acct ${XSS_ATTR}`, userId, 1);
    await env.USER.get(env.USER.idFromString(userId)).addMembership(accountId, 1, true);

    const pages = [
      `/users/admin/?user_q=${encodeURIComponent(XSS_ATTR)}&account_q=${encodeURIComponent(XSS)}`,
      '/users/admin/',
      `/users/admin/users/${userId}`,
      `/users/admin/accounts/${accountId}`,
    ];
    for (const path of pages) {
      const html = await (await get(path, cookie)).text();
      expect(html, path).not.toContain('<img src=x');
      expect(html, path).not.toContain('<script>alert');
      expect(html, path).not.toMatch(/"><script/);
      expectNoInlineScript(html);
    }
    // The user's name is on all three pages (list, title and form, member row), escaped.
    for (const path of pages.slice(1)) {
      expect(await (await get(path, cookie)).text(), path).toContain('&lt;img src=x onerror=alert(1)&gt;');
    }
    // The search text comes back in the field's value, escaped.
    expect(await (await get(pages[0], cookie)).text()).toContain('value="&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;"');
  });

  it('searches on the server', async () => {
    const cookie = await adminCookie();
    await makeUser('Findable Zebra', 'zebra@example.com');
    await makeUser('Other Person', 'other@example.com');
    await makeAccount('Zebra Corp');
    await makeAccount('Unrelated Ltd');
    const html = await (await get('/users/admin/?user_q=Zebra&account_q=Zebra', cookie)).text();
    const table = (id: string) => html.slice(html.indexOf(`id="${id}"`), html.indexOf('</tbody>', html.indexOf(`id="${id}"`)));
    expect(table('users-table')).toContain('Findable Zebra');
    expect(table('users-table')).not.toContain('Other Person');
    expect(table('accounts-table')).toContain('Zebra Corp');
    expect(table('accounts-table')).not.toContain('Unrelated Ltd');
  });

  it("a user page shows that user's avatar by their id, and no avatar when they have none", async () => {
    const cookie = await adminCookie();
    await env.USER.get(adminId()).storeImage('avatar', images.png.slice().buffer as ArrayBuffer, 'image/png');
    const withAvatar = await makeUser('Has Avatar', 'has@example.com');
    await env.USER.get(env.USER.idFromString(withAvatar)).storeImage('avatar', images.png.slice().buffer as ArrayBuffer, 'image/png');
    const without = await makeUser('No Avatar', 'none@example.com');

    const html = await (await get(`/users/admin/users/${withAvatar}`, cookie)).text();
    expect(html).toContain(`<img class="avatar" src="/users/api/users/${withAvatar}/avatar" alt="" />`);
    expect(html).not.toContain('me/avatar');
    expect(await (await get(`/users/admin/users/${without}`, cookie)).text()).not.toContain('<img');
  });

  it('change forms name their API path with the checked id, and carry no script', async () => {
    const cookie = await adminCookie();
    const userId = await makeUser('Form User', 'form@example.com');
    const accountId = await makeAccount('Form Account', userId);
    const userHtml = await (await get(`/users/admin/users/${userId}`, cookie)).text();
    expect(userHtml).toContain(`data-method="PUT" data-path="users/${userId}"`);
    expect(userHtml).toContain(`data-method="DELETE" data-path="users/${userId}"`);
    expect(userHtml).toContain(`<input type="hidden" name="user_id" value="${userId}" />`);
    const accountHtml = await (await get(`/users/admin/accounts/${accountId}`, cookie)).text();
    expect(accountHtml).toContain(`data-method="DELETE" data-path="accounts/${accountId}/members/${userId}"`);
    expect(accountHtml).toContain(`data-method="PATCH" data-path="accounts/${accountId}/members/${userId}"`);
    const paths = [...(userHtml + accountHtml).matchAll(/data-path="([^"]*)"/g)].map((m) => m[1]);
    for (const path of paths) expect(path).toMatch(/^[a-z0-9/]+$/);
  });

  describe('plans', () => {
    const postJson = (path: string, cookie: string, method: string, body: unknown) =>
      SELF.fetch(`${ORIGIN}/users/admin/api/${path}`, {
        method,
        headers: { Cookie: cookie, Origin: ORIGIN, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    const planOf = async (id: string) => (await env.ACCOUNT.get(env.ACCOUNT.idFromString(id)).getInfo()).plan;

    beforeEach(() => {
      Plan.init([
        { slug: 'free', name: 'Free', schedules: [{ charge_amount: 0, charge_period: 30, is_default: true }] },
        { slug: 'pro', name: 'Pro', schedules: [{ charge_amount: 2900, charge_period: 30, is_default: true }] },
      ]);
    });
    afterEach(() => initPlans());

    it('an account created with a plan has that plan', async () => {
      const cookie = await adminCookie();
      const res = await postJson('accounts', cookie, 'POST', { name: 'Paid From Day One', plan: 'pro', ownerId: '' });
      const { id } = (await res.json()) as { id: string };
      expect(await planOf(id)).toBe('pro');
      const html = await (await get(`/users/admin/accounts/${id}`, cookie)).text();
      expect(html).toMatch(/id="account-plan"><b>Current plan:<\/b> <span class="label label-plan">Pro<\/span>/);
    });

    it.each(['enterprise-typo', 'Pro', ' pro', '', '<b>'])('refuses to create an account on the unknown plan %j', async (plan) => {
      const cookie = await adminCookie();
      const before = (await systemStub().listAccounts('Never Made')).length;
      const res = await postJson('accounts', cookie, 'POST', { name: 'Never Made', plan });
      expect(res.status).toBe(400);
      expect(await res.text()).toBe('Unknown plan');
      expect((await systemStub().listAccounts('Never Made')).length).toBe(before);
    });

    it('refuses to move an account to an unknown plan, and leaves it where it was', async () => {
      const cookie = await adminCookie();
      const { id } = (await (await postJson('accounts', cookie, 'POST', { name: 'Stays Pro', plan: 'pro' })).json()) as { id: string };
      const res = await postJson(`accounts/${id}`, cookie, 'PUT', { plan: 'gold' });
      expect(res.status).toBe(400);
      expect(await planOf(id)).toBe('pro');
      expect((await systemStub().getAccountsByIds([id]))[0].plan).toBe('pro');
      // A known plan, and a change that names no plan, still work.
      expect((await postJson(`accounts/${id}`, cookie, 'PUT', { plan: 'free' })).status).toBe(200);
      expect((await postJson(`accounts/${id}`, cookie, 'PUT', { name: 'Renamed' })).status).toBe(200);
      expect(await planOf(id)).toBe('free');
    });
  });

  it('a user who renames themself is listed and found under the new name', async () => {
    const cookie = await adminCookie();
    const userId = await makeUser('Before Rename', 'rename@example.com');
    const own = await sessionCookie(env.USER.idFromString(userId));
    const res = await SELF.fetch(`${ORIGIN}/users/api/me/profile`, {
      method: 'POST',
      headers: { Cookie: own.cookie, Origin: ORIGIN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: `After ${XSS}` }),
    });
    expect(res.status).toBe(200);
    const found = await (await get('/users/admin/?user_q=After', cookie)).text();
    expect(found).toContain(`<a href="/users/admin/users/${userId}">After &lt;img src=x onerror=alert(1)&gt;</a>`);
    expect(found).not.toContain('<img src=x');
    // Not in the list any more (the owner picker, which is not searched, still offers them).
    expect(await (await get('/users/admin/?user_q=Before%20Rename', cookie)).text()).not.toContain(
      `<a href="/users/admin/users/${userId}">`,
    );
    // Only their own row changes, and nothing but the name.
    const [row] = await systemStub().getUsersByIds([userId]);
    expect(row.email).toBe('rename@example.com');
    expect(row.provider).toBe('test');
  });

  it('the email an admin types must be an address, in the form and in the API', async () => {
    const cookie = await adminCookie();
    const userId = await makeUser('Mail Check', 'mail@example.com');
    // The form field is an email input, so the browser checks it before anything is sent.
    const page = await (await get(`/users/admin/users/${userId}`, cookie)).text();
    expect(page).toContain('<input type="email" id="edit-user-email" name="email" value="mail@example.com" maxlength="254" />');
    const put = (email: unknown) =>
      SELF.fetch(`${ORIGIN}/users/admin/api/users/${userId}`, {
        method: 'PUT',
        headers: { Cookie: cookie, Origin: ORIGIN, 'Content-Type': 'application/json' },
        body: JSON.stringify({ email }),
      });
    // The API checks it too: a request can be sent without the form.
    for (const bad of ['not an address', 'a@', '@example.com', 'a b@example.com', XSS, `${'a'.repeat(250)}@example.com`, 5]) {
      expect((await put(bad)).status).toBe(400);
    }
    expect((await systemStub().getUsersByIds([userId]))[0].email).toBe('mail@example.com');
    expect((await put('new@example.com')).status).toBe(200);
    expect((await systemStub().getUsersByIds([userId]))[0].email).toBe('new@example.com');
    // Empty removes it.
    expect((await put('')).status).toBe(200);
  });

  it('a rename by someone who is not in the index adds no row', async () => {
    const id = env.USER.newUniqueId();
    const own = await sessionCookie(id);
    await SELF.fetch(`${ORIGIN}/users/api/me/profile`, {
      method: 'POST',
      headers: { Cookie: own.cookie, Origin: ORIGIN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Ghost' }),
    });
    expect(await systemStub().getUsersByIds([id.toString()])).toEqual([]);
  });

  it('the admin cannot impersonate themself from their own page', async () => {
    const cookie = await adminCookie();
    await systemStub().registerUser({ id: adminId().toString(), name: 'The Admin', email: 'admin@example.com', provider: 'test' });
    const own = await (await get(`/users/admin/users/${adminId().toString()}`, cookie)).text();
    expect(own).toMatch(/id="user-impersonate" disabled/);
    const other = await (await get(`/users/admin/users/${await makeUser('Someone', 's@example.com')}`, cookie)).text();
    expect(other).toContain('id="user-impersonate">');
  });
});

describe('an id in the address is only ever an id', () => {
  it.each([
    (accountId: string) => `/users/admin/users/x%2F..%2F..%2Faccounts%2F${accountId}`,
    (accountId: string) => `/users/admin/users/..%2Faccounts%2F${accountId}`,
    (accountId: string) => `/users/admin/users/${accountId}%2Ffeatures`,
    (accountId: string) => `/users/admin/users/${accountId.toUpperCase()}`,
    (accountId: string) => `/users/admin/users/${accountId}%00`,
    (accountId: string) => `/users/admin/users/${accountId}`,
  ])('a user page address that names an account shows nothing of it (%#)', async (address) => {
    const cookie = await adminCookie();
    const accountId = await makeAccount('Secret Traversal Account');
    const res = await get(address(accountId), cookie);
    expect([400, 404]).toContain(res.status);
    const html = await res.text();
    expect(html).not.toContain('Secret Traversal Account');
    expect(html).not.toContain('data-path=');
  });

  it('an account page address that names a user shows nothing of them', async () => {
    const cookie = await adminCookie();
    const userId = await makeUser('Secret Traversal User', 'secret@example.com');
    for (const path of [`/users/admin/accounts/${userId}`, `/users/admin/accounts/..%2Fusers%2F${userId}`]) {
      const res = await get(path, cookie);
      expect([400, 404], path).toContain(res.status);
      const html = await res.text();
      expect(html).not.toContain('Secret Traversal User');
      expect(html).not.toContain('data-path=');
    }
  });
});

describe('admin pages stay admin-only', () => {
  it('nobody else gets a page, its script or its stylesheet', async () => {
    const userId = await makeUser('Plain User', 'plain@example.com');
    const accountId = await makeAccount('Plain Account', userId, 1);
    const { cookie } = await sessionCookie(env.USER.idFromString(userId));
    const paths = [
      '/users/admin/',
      `/users/admin/users/${userId}`,
      `/users/admin/accounts/${accountId}`,
      '/users/admin/admin.js',
      '/users/admin/admin.css',
    ];
    for (const path of paths) {
      for (const who of [undefined, cookie]) {
        const res = await get(path, who);
        expect(res.status, path).toBe(403);
        expect(await res.text()).not.toContain('Plain Account');
      }
    }
  });

  it('an impersonation session of an admin gets no page', async () => {
    const admin = await sessionCookie(adminId());
    const otherAdminId = env.USER.newUniqueId();
    // Even a session that claims a live admin behind it carries no admin rights.
    const impersonation = await sessionCookie(
      adminId(),
      {
        provider: 'admin-impersonation',
        impersonator: otherAdminId.toString(),
        impersonator_session_hash: await sha256Hex(admin.sessionId),
      },
      IMPERSONATION_TTL_MS,
    );
    expect((await get('/users/admin/', impersonation.cookie)).status).toBe(403);
  });

  it('the script and the stylesheet are served to the admin', async () => {
    const cookie = await adminCookie();
    const script = await get('/users/admin/admin.js', cookie);
    expect(script.status).toBe(200);
    const source = await script.text();
    // It sends changes and reloads; it builds no markup and reads no id from the address.
    expect(source).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
    expect(source).not.toMatch(/location\.(pathname|search|hash|href)/);
    expect((await get('/users/admin/admin.css', cookie)).status).toBe(200);
  });

  it('a page changes nothing: anything but GET is refused', async () => {
    const cookie = await adminCookie();
    const userId = await makeUser('Still Here', 'still@example.com');
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const res = await SELF.fetch(`${ORIGIN}/users/admin/users/${userId}`, { method, headers: { Cookie: cookie, Origin: ORIGIN } });
      expect(res.status, method).toBe(405);
    }
    expect((await get(`/users/admin/users/${userId}`, cookie)).status).toBe(200);
  });
});

const api = (path: string, cookie: string, method = 'GET', body?: unknown) =>
  SELF.fetch(`${ORIGIN}/users/admin/api/${path}`, {
    method,
    headers: { Cookie: cookie, Origin: ORIGIN, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });

describe('the admin API checks every id before using it', () => {
  const HEX = 'a'.repeat(64);
  const MALFORMED = ['not-an-id', HEX.slice(1), HEX + 'a', HEX.toUpperCase(), `${HEX.slice(2)}zz`, '%3Cimg%20src%3Dx%3E'];

  it.each(MALFORMED)('answers 400, not 500, for the malformed id %j', async (id) => {
    const cookie = await adminCookie();
    const requests: [string, string, unknown?][] = [
      [`users/${id}`, 'GET'],
      [`users/${id}`, 'PATCH', { name: 'X' }],
      [`users/${id}`, 'DELETE'],
      [`users/${id}/memberships`, 'GET'],
      [`users/${id}/features`, 'GET'],
      [`accounts/${id}`, 'GET'],
      [`accounts/${id}`, 'PUT', { name: 'X' }],
      [`accounts/${id}`, 'DELETE'],
      [`accounts/${id}/members`, 'GET'],
      [`accounts/${id}/members`, 'POST', { user_id: HEX, role: 0 }],
      [`accounts/${id}/features`, 'GET'],
    ];
    for (const [path, method, body] of requests) {
      const res = await api(path, cookie, method, body);
      expect(res.status, `${method} ${path}`).toBe(400);
      expect(await res.text()).toBe(path.startsWith('users') ? 'Invalid user id' : 'Invalid account id');
    }
  });

  it('answers 404 for an id nobody has, and creates nothing for it', async () => {
    const cookie = await adminCookie();
    const accountId = env.ACCOUNT.newUniqueId();
    const userId = env.USER.newUniqueId();
    const listed = await makeUser('Real Member', 'real@example.com');
    const id = accountId.toString();
    for (const [path, method, body] of [
      [`accounts/${id}`, 'PUT', { name: 'Conjured' }],
      [`accounts/${id}`, 'DELETE'],
      [`accounts/${id}/members`, 'POST', { user_id: listed, role: 1 }],
      [`accounts/${id}/members/${listed}`, 'DELETE'],
      [`accounts/${id}/features`, 'GET'],
      [`users/${userId.toString()}`, 'PATCH', { name: 'Conjured' }],
      [`users/${userId.toString()}`, 'DELETE'],
      [`users/${userId.toString()}/features`, 'GET'],
      // An account's id names no user, and a user's id no account.
      [`accounts/${listed}`, 'GET'],
    ] as [string, string, unknown?][]) {
      const res = await api(path, cookie, method, body);
      expect(res.status, `${method} ${path}`).toBe(404);
    }
    expect((await env.ACCOUNT.get(accountId).getInfo()).name).not.toBe('Conjured');
    expect(await env.ACCOUNT.get(accountId).memberRole(listed)).toBeNull();
    expect((await env.USER.get(userId).getProfile()).name).not.toBe('Conjured');
    expect(await env.USER.get(env.USER.idFromString(listed)).getMemberships()).toEqual([]);
  });

  it('refuses a user id in a body that is malformed or names nobody', async () => {
    const cookie = await adminCookie();
    const accountId = await makeAccount('Body Ids');
    const ghost = env.USER.newUniqueId().toString();
    const stub = env.ACCOUNT.get(env.ACCOUNT.idFromString(accountId));

    for (const user_id of ['nope', ghost, accountId]) {
      const res = await api(`accounts/${accountId}/members`, cookie, 'POST', { user_id, role: 1 });
      expect(res.status, user_id).toBe(400);
      expect(await stub.memberRole(user_id)).toBeNull();
    }
    const before = (await systemStub().listAccounts('Ghost Owned')).length;
    for (const ownerId of ['nope', ghost]) {
      expect((await api('accounts', cookie, 'POST', { name: 'Ghost Owned', ownerId })).status).toBe(400);
    }
    expect((await systemStub().listAccounts('Ghost Owned')).length).toBe(before);

    for (const user_id of ['nope', ghost]) {
      const res = await api('impersonate', cookie, 'POST', { user_id });
      expect(res.status).toBe(400);
      expect(res.headers.get('Set-Cookie')).toBeNull();
    }
  });

  it('checks the member id in the path too', async () => {
    const cookie = await adminCookie();
    const member = await makeUser('Path Member', 'path@example.com');
    const accountId = await makeAccount('Member Paths', member, 0);
    expect((await api(`accounts/${accountId}/members/nope`, cookie, 'DELETE')).status).toBe(400);
    expect((await api(`accounts/${accountId}/members/nope`, cookie, 'PATCH', { role: 1 })).status).toBe(400);
    // A user who is not a member has no role to change.
    const outsider = await makeUser('Outsider', 'out@example.com');
    expect((await api(`accounts/${accountId}/members/${outsider}`, cookie, 'PATCH', { role: 1 })).status).toBe(404);
    expect(await env.ACCOUNT.get(env.ACCOUNT.idFromString(accountId)).memberRole(outsider)).toBeNull();
    // The real one still works.
    expect((await api(`accounts/${accountId}/members/${member}`, cookie, 'PATCH', { role: 1 })).status).toBe(200);
    expect((await api(`accounts/${accountId}/members/${member}`, cookie, 'DELETE')).status).toBe(200);
  });

  it('a body that is not JSON, or not what the route takes, is a 400', async () => {
    const cookie = await adminCookie();
    const accountId = await makeAccount('Bad Bodies');
    expect((await api(`accounts/${accountId}`, cookie, 'PUT', '{not json')).status).toBe(400);
    expect((await api(`accounts/${accountId}`, cookie, 'PUT', { name: 'X', member_count: 5 })).status).toBe(400);
    expect((await api(`accounts/${accountId}/members`, cookie, 'POST', { role: 1 })).status).toBe(400);
  });
});

describe('an account whose plan is not configured', () => {
  const planOf = async (id: string) => (await env.ACCOUNT.get(env.ACCOUNT.idFromString(id)).getInfo()).plan;
  const plans = (slugs: string[]) =>
    Plan.init(
      slugs.map((slug) => ({ slug, name: slug.toUpperCase(), schedules: [{ charge_amount: 0, charge_period: 30, is_default: true }] })),
    );
  afterEach(() => initPlans());

  async function legacyAccount(name: string): Promise<string> {
    const id = await makeAccount(name);
    await env.ACCOUNT.get(env.ACCOUNT.idFromString(id)).updateInfo({ plan: `legacy${XSS_ATTR}` });
    await systemStub().updateAccountIndex(id, { plan: `legacy${XSS_ATTR}` });
    return id;
  }

  const picker = (html: string) => /<select id="edit-account-plan"[^>]*>([\s\S]*?)<\/select>/.exec(html);

  it.each([[['free', 'pro']], [['free']]])('makes the admin pick a plan: none of %j is chosen for them', async (slugs) => {
    plans(slugs);
    const cookie = await adminCookie();
    const id = await legacyAccount('On A Removed Plan');
    const html = await (await get(`/users/admin/accounts/${id}`, cookie)).text();
    const select = picker(html);
    expect(select, 'a picker, never a hidden field').not.toBeNull();
    expect(select![0]).toMatch(/<select id="edit-account-plan" name="plan" required>/);
    // The only selected option is the empty, disabled one; every configured plan is offered.
    const selected = select![1].match(/<option[^>]*\sselected[^>]*>/g) ?? [];
    expect(selected).toHaveLength(1);
    expect(selected[0]).toMatch(/value="" selected disabled/);
    for (const slug of slugs) expect(select![1]).toContain(`<option value="${slug}" >`);
    expect(html).not.toContain('<input type="hidden" id="edit-account-plan"');
    expect(html).not.toContain('"><script>alert(1)</script>');
    expectNoInlineScript(html);
  });

  it('the API refuses the empty choice, and a rename alone leaves the plan as it is', async () => {
    plans(['free', 'pro']);
    const cookie = await adminCookie();
    const id = await legacyAccount('Keeps Its Plan');
    const legacy = await planOf(id);
    const refused = await api(`accounts/${id}`, cookie, 'PUT', { name: 'Renamed Anyway', plan: '' });
    expect(refused.status).toBe(400);
    expect(await refused.text()).toBe('Unknown plan');
    expect(await planOf(id)).toBe(legacy);
    expect((await api(`accounts/${id}`, cookie, 'PUT', { name: 'Renamed Only' })).status).toBe(200);
    expect(await planOf(id)).toBe(legacy);
    // Picking a plan that exists moves it.
    expect((await api(`accounts/${id}`, cookie, 'PUT', { name: 'Renamed Only', plan: 'pro' })).status).toBe(200);
    expect(await planOf(id)).toBe('pro');
  });

  it('an account on a configured plan has its plan selected, with nothing to pick', async () => {
    plans(['free', 'pro']);
    const cookie = await adminCookie();
    const id = await makeAccount('On Free');
    const select = picker(await (await get(`/users/admin/accounts/${id}`, cookie)).text());
    expect(select![1]).toContain('<option value="free" selected>');
    expect(select![1]).not.toContain('disabled');
  });
});

describe('lists longer than a page', () => {
  /** `count` users whose names start with `prefix`, straight into the index. */
  async function manyUsers(prefix: string, count: number): Promise<string[]> {
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
      const id = env.USER.newUniqueId().toString();
      ids.push(id);
      await systemStub().registerUser({ id, name: `${prefix} ${i}`, email: `${prefix.toLowerCase()}${i}@example.com`, provider: 'test' });
    }
    return ids;
  }

  it('the API gives a list in parts, and says when more follow', async () => {
    const cookie = await adminCookie();
    const ids = await manyUsers('Pageduser', 55);
    const first = await api('users?q=Pageduser', cookie);
    expect(first.headers.get('X-Has-More')).toBe('true');
    const firstRows = (await first.json()) as { id: string }[];
    expect(firstRows).toHaveLength(50);
    const second = await api('users?q=Pageduser&offset=50', cookie);
    expect(second.headers.get('X-Has-More')).toBe('false');
    const secondRows = (await second.json()) as { id: string }[];
    expect(secondRows).toHaveLength(5);
    // Every user once: nothing skipped and nothing twice between the parts.
    expect(new Set([...firstRows, ...secondRows].map((u) => u.id))).toEqual(new Set(ids));

    expect(((await (await api('users?q=Pageduser&limit=10', cookie)).json()) as unknown[]).length).toBe(10);
    // No call returns more than a page, whatever it asks for.
    expect(((await (await api('users?q=Pageduser&limit=100000', cookie)).json()) as unknown[]).length).toBe(50);
    for (const bad of ['offset=-1', 'offset=abc', 'limit=1e3', 'offset=1;DROP', 'limit=']) {
      expect((await api(`users?q=Pageduser&${bad}`, cookie)).status, bad).toBe(400);
    }
    expect(((await (await api('users?q=Pageduser&offset=999999', cookie)).json()) as unknown[]).length).toBe(0);
  });

  it('the dashboard shows a page of users with links to the others', async () => {
    const cookie = await adminCookie();
    await manyUsers('Listuser', 55);
    const rows = (html: string) => (/<tbody id="users-table">([\s\S]*?)<\/tbody>/.exec(html)![1].match(/<tr>/g) ?? []).length;

    const one = await (await get('/users/admin/?user_q=Listuser', cookie)).text();
    expect(rows(one)).toBe(50);
    expect(one).toContain('<a rel="next" href="/users/admin/?user_q=Listuser&amp;user_page=2#users-section">');
    expect(one).not.toContain('rel="prev"');

    const two = await (await get('/users/admin/?user_q=Listuser&user_page=2', cookie)).text();
    expect(rows(two)).toBe(5);
    expect(two).toContain('<a rel="prev" href="/users/admin/?user_q=Listuser#users-section">');
    expect(two).not.toContain('rel="next" href="/users/admin/?user_q=Listuser');

    // A page number that is not one is the first page; a page past the end is empty, with a way back.
    for (const bad of ['0', '-1', 'abc', '2;x', '1e9']) {
      expect(rows(await (await get(`/users/admin/?user_q=Listuser&user_page=${bad}`, cookie)).text()), bad).toBe(50);
    }
    const past = await (await get('/users/admin/?user_q=Listuser&user_page=40', cookie)).text();
    expect(past).toContain('No users found');
    expect(past).toContain('rel="prev"');
  });

  it('a search term in a page link is escaped', async () => {
    const cookie = await adminCookie();
    await manyUsers('Escuser', 51);
    const html = await (await get(`/users/admin/?user_q=Escuser&account_q=${encodeURIComponent(XSS_ATTR)}`, cookie)).text();
    expect(html).toContain('rel="next"');
    expect(html).not.toContain('"><script>alert(1)</script>');
    expectNoInlineScript(html);
  });

  it('accounts are paged the same way', async () => {
    const cookie = await adminCookie();
    for (let i = 0; i < 51; i++) {
      await systemStub().registerAccount({
        id: env.ACCOUNT.newUniqueId().toString(),
        name: `Pagedaccount ${i}`,
        status: 'active',
        plan: 'free',
      } as any);
    }
    const first = await api('accounts?q=Pagedaccount', cookie);
    expect(first.headers.get('X-Has-More')).toBe('true');
    expect(((await first.json()) as unknown[]).length).toBe(50);
    const html = await (await get('/users/admin/?account_q=Pagedaccount', cookie)).text();
    expect(html).toContain('<a rel="next" href="/users/admin/?account_q=Pagedaccount&amp;account_page=2#accounts-section">');
    const two = await (await get('/users/admin/?account_q=Pagedaccount&account_page=2', cookie)).text();
    expect((/<tbody id="accounts-table">([\s\S]*?)<\/tbody>/.exec(two)![1].match(/<tr>/g) ?? []).length).toBe(1);
  });

  it('the user pickers say when there are more users than they list, and offer a search', async () => {
    const cookie = await adminCookie();
    await manyUsers('Pickuser', 51);
    const accountId = await makeAccount('Has A Picker');
    for (const path of ['/users/admin/', `/users/admin/accounts/${accountId}`]) {
      const html = await (await get(path, cookie)).text();
      const picker = /<div class="form-group user-picker" data-user-picker>([\s\S]*?)<\/div>/.exec(html)![1];
      expect(picker).toContain('data-picker-search');
      expect((picker.match(/<option /g) ?? []).length).toBe(51); // the empty choice and one page
      expect(picker).toMatch(/data-picker-status>The 50 newest users\. Search to find others\.</);
      expect(picker).toContain('data-picker-more hidden');
    }
    // The dashboard's picker is not narrowed by a search of the list above it.
    const searched = await (await get('/users/admin/?user_q=NoSuchUserAnywhere', cookie)).text();
    expect(searched).toContain('No users found');
    expect((/data-user-picker>([\s\S]*?)<\/div>/.exec(searched)![1].match(/<option /g) ?? []).length).toBe(51);
  });
});
