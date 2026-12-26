import { env, SELF } from 'cloudflare:test';
import { describe, it, expect } from 'vitest';
import { CookieManager } from '../src/CookieManager';
import { parseCookies, readCookie } from '../src/cookies';
import { SESSION_COOKIE, BACKUP_SESSION_COOKIE, sessionSetCookie } from '../src/handlers/utils';

const cm = new CookieManager(env.SESSION_SECRET);

async function session(name = 'Someone') {
  const id = env.USER.newUniqueId();
  await env.USER.get(id).updateProfile({ name });
  const { sessionId } = await env.USER.get(id).createSession();
  return { id, value: await cm.encrypt(`${sessionId}:${id.toString()}`) };
}
const me = (cookie: string) => SELF.fetch('http://example.com/users/api/me', { headers: { Cookie: cookie } });

describe('session cookies', () => {
  it('use the __Host- prefix, so only this host can set them', () => {
    expect(SESSION_COOKIE.startsWith('__Host-')).toBe(true);
    expect(BACKUP_SESSION_COOKIE.startsWith('__Host-')).toBe(true);
    const line = sessionSetCookie('v', 60);
    // What a browser requires of a __Host- cookie: Secure, Path=/ and no Domain.
    expect(line).toMatch(/; Secure(;|$)/);
    expect(line).toContain('; Path=/;');
    expect(line).not.toMatch(/domain=/i);
  });

  it('work under their new name', async () => {
    const { value } = await session('Alice');
    expect((await me(`${SESSION_COOKIE}=${value}`)).status).toBe(200);
  });

  it('a session cookie sent twice counts as no session, so a planted copy cannot win', async () => {
    const victim = await session('Victim');
    const attacker = await session('Attacker');
    for (const header of [
      `${SESSION_COOKIE}=${attacker.value}; ${SESSION_COOKIE}=${victim.value}`,
      `${SESSION_COOKIE}=${victim.value}; ${SESSION_COOKIE}=${attacker.value}`,
    ]) {
      expect((await me(header)).status).toBe(401);
    }
  });

  it('the old cookie name is never read, and the browser is told to drop it', async () => {
    const { value } = await session('Old');
    const res = await me(`session_id=${value}; backup_session_id=${value}`);
    expect(res.status).toBe(401);
    const cleared = res.headers.getSetCookie();
    expect(cleared.some((c) => c.startsWith('session_id=;') && c.includes('Max-Age=0'))).toBe(true);
    expect(cleared.some((c) => c.startsWith('backup_session_id=;') && c.includes('Max-Age=0'))).toBe(true);
  });
});

describe('parseCookies', () => {
  it('drops every name that is sent more than once', () => {
    expect(parseCookies('a=1; b=2; a=3')).toEqual({ b: '2' });
    expect(readCookie('__Host-oauth_state_google=x; __Host-oauth_state_google=y', '__Host-oauth_state_google')).toBeUndefined();
  });

  it('keeps = inside a value', () => {
    expect(readCookie('a=b=c==; d=1', 'a')).toBe('b=c==');
  });
});
