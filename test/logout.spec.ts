import { env, SELF } from 'cloudflare:test';
import { describe, it, expect } from 'vitest';
import { CookieManager } from '../src/CookieManager';

const cm = new CookieManager('dev-secret');

async function signedIn() {
  const id = env.USER.newUniqueId();
  const stub = env.USER.get(id);
  await stub.updateProfile({ name: 'Someone' });
  const { sessionId } = await stub.createSession();
  return { stub, sessionId, cookie: `__Host-session_id=${await cm.encrypt(`${sessionId}:${id.toString()}`)}` };
}

const logout = (init: RequestInit, query = '') => SELF.fetch(`http://example.com/users/logout${query}`, { redirect: 'manual', ...init });

describe('logout', () => {
  it('GET only shows a confirmation page that posts back, and keeps the session', async () => {
    const { stub, sessionId, cookie } = await signedIn();
    const res = await logout({ headers: { Cookie: cookie } }, '?return_url=%2Fdashboard');

    expect(res.status).toBe(200);
    expect(res.headers.get('Set-Cookie')).toBeNull();
    const html = await res.text();
    expect(html).toContain('<form method="POST" action="/users/logout?return_url=%2Fdashboard">');
    expect(html).toContain('<a href="http://example.com/dashboard">Cancel</a>');
    expect(res.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'");
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect((await stub.validateSession(sessionId)).valid).toBe(true);
  });

  it('GET with nobody signed in just goes back, and never to another site', async () => {
    const local = await logout({}, '?return_url=%2Fdashboard');
    expect(local.status).toBe(302);
    expect(local.headers.get('Location')).toBe('http://example.com/dashboard');

    const external = await logout({}, '?return_url=https%3A%2F%2Fevil.test%2F');
    expect(external.headers.get('Location')).toBe('/');
  });

  it('POST from our own pages logs out', async () => {
    const { stub, sessionId, cookie } = await signedIn();
    const res = await logout({ method: 'POST', headers: { Cookie: cookie, 'Sec-Fetch-Site': 'same-origin' } }, '?return_url=%2Fdashboard');

    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('http://example.com/dashboard');
    expect(res.headers.get('Set-Cookie')).toContain('__Host-session_id=;');
    expect((await stub.validateSession(sessionId)).valid).toBe(false);
  });

  it.each([
    ['another site', { 'Sec-Fetch-Site': 'cross-site', Origin: 'https://evil.test' }],
    ['a sibling subdomain', { 'Sec-Fetch-Site': 'same-site', Origin: 'https://ugc.example.com' }],
  ])('POST from %s is refused', async (_label, headers) => {
    const { stub, sessionId, cookie } = await signedIn();
    const res = await logout({ method: 'POST', headers: { Cookie: cookie, ...headers } });
    expect(res.status).toBe(403);
    expect((await stub.validateSession(sessionId)).valid).toBe(true);
  });

  it('other methods are not allowed', async () => {
    const { cookie } = await signedIn();
    const res = await logout({ method: 'PUT', headers: { Cookie: cookie } });
    expect(res.status).toBe(405);
    expect(res.headers.get('Allow')).toBe('GET, POST');
  });
});
