import { env, SELF, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect } from 'vitest';
import { CookieManager } from '../src/CookieManager';
import { createStartupAPI } from '../src/createStartupAPI';

const cm = new CookieManager('dev-secret');

async function signedIn(): Promise<{ id: DurableObjectId; cookie: string }> {
  const id = env.USER.newUniqueId();
  await env.USER.get(id).updateProfile({ name: 'Original' });
  const { sessionId } = await env.USER.get(id).createSession();
  return { id, cookie: `session_id=${await cm.encrypt(`${sessionId}:${id.toString()}`)}` };
}

function rename(cookie: string, headers: Record<string, string>, name = 'Forged') {
  return SELF.fetch('http://example.com/users/api/me/profile', {
    method: 'POST',
    headers: { Cookie: cookie, 'Content-Type': 'text/plain', ...headers },
    body: JSON.stringify({ name }),
  });
}

const nameOf = async (id: DurableObjectId) => (await env.USER.get(id).getProfile()).name;

describe('CSRF protection on framework routes', () => {
  it.each([
    ['a cross-site page', { 'Sec-Fetch-Site': 'cross-site', Origin: 'https://evil.test' }],
    ['a sibling subdomain (same-site)', { 'Sec-Fetch-Site': 'same-site', Origin: 'https://evil.example.com' }],
    ['a foreign Origin without Sec-Fetch-Site', { Origin: 'https://evil.test' }],
    ['an opaque Origin (sandboxed iframe, data: URL)', { Origin: 'null' }],
  ])('refuses a state change from %s', async (_label, headers) => {
    const { id, cookie } = await signedIn();
    const res = await rename(cookie, headers);
    expect(res.status).toBe(403);
    expect(await nameOf(id)).toBe('Original');
  });

  it.each([
    ['our own page (same-origin)', { 'Sec-Fetch-Site': 'same-origin', Origin: 'http://example.com' }],
    ['a matching Origin without Sec-Fetch-Site', { Origin: 'http://example.com' }],
    ['a non-browser client (no Origin or Sec-Fetch-Site)', {}],
  ])('allows a state change from %s', async (_label, headers) => {
    const { id, cookie } = await signedIn();
    const res = await rename(cookie, headers, 'Allowed');
    expect(res.status).toBe(200);
    expect(await nameOf(id)).toBe('Allowed');
  });

  it('covers admin APIs, avatar uploads and stop-impersonation', async () => {
    const cross = { 'Sec-Fetch-Site': 'cross-site', Origin: 'https://evil.test' };
    for (const [method, path] of [
      ['POST', '/users/admin/api/impersonate'],
      ['DELETE', '/users/admin/api/users/abc'],
      ['PUT', '/users/me/avatar'],
      ['POST', '/users/api/stop-impersonation'],
      ['POST', '/users/api/me/accounts/switch'],
    ]) {
      const res = await SELF.fetch(`http://example.com${path}`, { method, headers: cross, body: method === 'DELETE' ? undefined : '{}' });
      expect(res.status, `${method} ${path}`).toBe(403);
    }
  });

  it('leaves reads alone', async () => {
    const { cookie } = await signedIn();
    const res = await SELF.fetch('http://example.com/users/api/me', {
      headers: { Cookie: cookie, 'Sec-Fetch-Site': 'cross-site', Origin: 'https://evil.test' },
    });
    expect(res.status).toBe(200);
  });

  it('does not apply to the signed Patreon webhook', async () => {
    const api = createStartupAPI({ providers: { patreon: { entitlementWebhook: true } } });
    const ctx = createExecutionContext();
    const res = await api.fetch(
      new Request('http://example.com/users/webhooks/patreon', {
        method: 'POST',
        headers: { Origin: 'https://patreon.com', 'X-Patreon-Signature': 'bad' },
        body: '{}',
      }),
      env,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    // Reaches the webhook handler, which rejects the bad signature itself.
    expect(res.status).toBe(401);
  });
});
