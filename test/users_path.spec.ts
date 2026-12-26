import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect } from 'vitest';
import { createStartupAPI } from '../src/createStartupAPI';
import { CookieManager } from '../src/CookieManager';
import { resolveUsersPath } from '../src/usersPath';
import { SESSION_COOKIE } from '../src/handlers/utils';

const api = createStartupAPI();
const cm = new CookieManager(env.SESSION_SECRET);

async function send(request: Request, usersPath: string): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await api.fetch(request, { ...env, USERS_PATH: usersPath } as typeof env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

async function sessionFor(id: DurableObjectId) {
  const { sessionId } = await env.USER.get(id).createSession();
  return `${SESSION_COOKIE}=${await cm.encrypt(`${sessionId}:${id.toString()}`)}`;
}

/** Every link, form, script and stylesheet a page points at, as written in its HTML. */
const targets = (html: string) => [...html.matchAll(/\b(?:href|src|action)="([^"]*)"/g)].map((m) => m[1]);

describe('resolveUsersPath', () => {
  it('always gives one spelling with a leading and a trailing slash', () => {
    expect(resolveUsersPath({})).toBe('/users/');
    expect(resolveUsersPath({ USERS_PATH: '' })).toBe('/users/');
    for (const raw of ['/auth', 'auth', '/auth/', 'auth/', '//auth//', ' /auth '])
      expect(resolveUsersPath({ USERS_PATH: raw }), raw).toBe('/auth/');
    expect(resolveUsersPath({ USERS_PATH: '/a/b' })).toBe('/a/b/');
  });
});

describe('a custom USERS_PATH', () => {
  it('keeps the cross-origin check on the framework routes when written without a trailing slash', async () => {
    const id = env.USER.newUniqueId();
    const cookie = await sessionFor(id);
    const res = await send(
      new Request('https://example.com/auth/api/me/profile', {
        method: 'POST',
        headers: { Cookie: cookie, Origin: 'https://evil.example', 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Hacked' }),
      }),
      '/auth',
    );
    expect(res.status).toBe(403);

    // Before USERS_PATH was normalized, '/auth' put the routes at '/authapi/...', outside the check.
    const unslashed = await send(
      new Request('https://example.com/authapi/me/profile', {
        method: 'POST',
        headers: { Cookie: cookie, Origin: 'https://evil.example', 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Hacked' }),
      }),
      '/auth',
    );
    expect(unslashed.status).not.toBe(200);
    expect((await env.USER.get(id).getProfile()).name).not.toBe('Hacked');
  });

  it('is used by every link of the profile and accounts pages, and nothing points at /users/', async () => {
    const id = env.USER.newUniqueId();
    await env.USER.get(id).updateProfile({ name: 'Pat' });
    const accountId = env.ACCOUNT.newUniqueId();
    await env.ACCOUNT.get(accountId).updateInfo({ name: 'Team' });
    await env.ACCOUNT.get(accountId).addMember(id.toString(), 1);
    await env.USER.get(id).addMembership(accountId.toString(), 1, true);
    await env.USER.get(id).storeImage('avatar', new Uint8Array([0x89, 0x50, 0x4e, 0x47]).buffer, 'image/png');
    const cookie = await sessionFor(id);

    for (const page of ['profile', 'accounts']) {
      const res = await send(new Request(`https://example.com/account/${page}`, { headers: { Cookie: cookie } }), '/account/');
      expect(res.status, page).toBe(200);
      const html = await res.text();
      expect(html, page).toContain('data-users-path="/account/"');
      const local = targets(html).filter((t) => t.startsWith('/'));
      expect(local.length, page).toBeGreaterThan(0);
      expect(
        local.filter((t) => t.startsWith('/users/')),
        page,
      ).toEqual([]);
    }

    // The members list points at the member's avatar under USERS_PATH.
    const members = (await (
      await send(
        new Request(`https://example.com/account/api/me/accounts/${accountId}/members`, { headers: { Cookie: cookie } }),
        '/account/',
      )
    ).json()) as any[];
    expect(members[0].picture).toBe(`/account/api/users/${id.toString()}/avatar`);
    const avatar = await send(new Request(`https://example.com${members[0].picture}`), '/account/');
    expect(avatar.status).toBe(200);
  });

  it('is used by the admin page', async () => {
    const admin = env.USER.idFromName('admin');
    const res = await send(
      new Request('https://example.com/account/admin/', { headers: { Cookie: await sessionFor(admin) } }),
      '/account/',
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('data-users-path="/account/"');
    expect(targets(html).filter((t) => t.startsWith('/users/'))).toEqual([]);
  });

  it('is used for the link-another-login buttons', async () => {
    const id = env.USER.newUniqueId();
    await env.USER.get(id).updateProfile({ name: 'Pat' });
    const res = await send(new Request('https://example.com/account/profile', { headers: { Cookie: await sessionFor(id) } }), '/account/');
    const html = await res.text();
    const logins = targets(html).filter((x) => x.includes('/auth/'));
    expect(logins.length).toBeGreaterThan(0);
    for (const t of logins) expect(t.startsWith('/account/auth/'), t).toBe(true);
  });
});
