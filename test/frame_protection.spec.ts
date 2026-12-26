import { env, SELF } from 'cloudflare:test';
import { describe, it, expect, vi } from 'vitest';
import { CookieManager } from '../src/CookieManager';
import { withFrameProtection } from '../src/frameProtection';

// A sibling subdomain that could frame a framework page could lure a click on its buttons, and the
// request would pass the cross-origin check as coming from our own page. No response under USERS_PATH
// may be framed.
describe('Framework pages cannot be framed', () => {
  const cookieManager = new CookieManager(env.SESSION_SECRET);

  async function loggedIn() {
    const userId = env.USER.newUniqueId();
    const userStub = env.USER.get(userId);
    const accId = env.ACCOUNT.newUniqueId();
    await env.ACCOUNT.get(accId).updateInfo({ name: 'Acme' });
    await env.ACCOUNT.get(accId).addMember(userId.toString(), 1);
    await userStub.switchAccount(accId.toString());
    const { sessionId } = await userStub.createSession();
    return { cookie: `__Host-session_id=${await cookieManager.encrypt(`${sessionId}:${userId.toString()}`)}`, accIdStr: accId.toString() };
  }

  function expectUnframable(res: Response, path: string) {
    expect(res.headers.get('X-Frame-Options'), path).toBe('DENY');
    expect(res.headers.get('Content-Security-Policy') ?? '', path).toMatch(/frame-ancestors 'none'/);
  }

  it('protects every kind of response under USERS_PATH, logged out and logged in', async () => {
    const { cookie, accIdStr } = await loggedIn();
    const paths = [
      '/users',
      '/users/',
      '/users/index.html',
      '/users/profile',
      '/users/profile.html',
      '/users/accounts',
      '/users/accounts.html',
      '/users/admin/',
      '/users/admin/accounts/x',
      '/users/logout',
      '/users/invite/not-a-token',
      '/users/auth/google',
      '/users/power-strip.js',
      '/users/api/me',
      `/users/api/me/accounts/${accIdStr}`,
      '/users/me/avatar',
      '/users/no-such-page',
    ];
    for (const headers of [{}, { Cookie: cookie }]) {
      for (const path of paths) {
        const res = await SELF.fetch(`http://example.com${path}`, { headers, redirect: 'manual' });
        expectUnframable(res, path);
      }
    }
  });

  it('keeps a page policy and adds frame-ancestors to it', () => {
    const res = withFrameProtection(new Response('x', { headers: { 'Content-Security-Policy': "default-src 'none'; img-src https:;" } }));
    expect(res.headers.get('Content-Security-Policy')).toBe("default-src 'none'; img-src https:; frame-ancestors 'none'");
    const already = withFrameProtection(
      new Response('x', { headers: { 'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'" } }),
    );
    expect(already.headers.get('Content-Security-Policy')).toBe("default-src 'none'; frame-ancestors 'none'");
  });

  it("leaves the origin's own pages alone", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => new Response('<p>origin</p>', { headers: { 'Content-Type': 'text/plain' } }));
    try {
      const res = await SELF.fetch('http://example.com/some-page');
      expect(res.headers.has('X-Frame-Options')).toBe(false);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
