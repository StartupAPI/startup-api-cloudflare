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
    expect(await (await get('/users/admin/?user_q=Before%20Rename', cookie)).text()).not.toContain(userId);
    // Only their own row changes, and nothing but the name.
    const [row] = await systemStub().getUsersByIds([userId]);
    expect(row.email).toBe('rename@example.com');
    expect(row.provider).toBe('test');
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
