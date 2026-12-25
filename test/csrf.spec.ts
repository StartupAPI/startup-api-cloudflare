import { env, SELF, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { CookieManager } from '../src/CookieManager';
import { createStartupAPI } from '../src/createStartupAPI';
import { AccessPolicy } from '../src/policy/accessPolicy';
import type { StartupAPIConfig } from '../src/schemas/config';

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

describe('CSRF protection on requests forwarded to the origin', () => {
  const realFetch = globalThis.fetch;
  let origin: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    AccessPolicy.reset();
    origin = vi.fn(async () => new Response('ok'));
    globalThis.fetch = origin as unknown as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    AccessPolicy.reset();
  });

  const CROSS_SITE = { 'Sec-Fetch-Site': 'cross-site', Origin: 'https://evil.test' };
  const SIBLING = { 'Sec-Fetch-Site': 'same-site', Origin: 'https://www.example.com' };

  async function send(config: StartupAPIConfig, path: string, init: RequestInit): Promise<Response> {
    const api = createStartupAPI(config);
    const ctx = createExecutionContext();
    const res = await api.fetch(new Request(`http://example.com${path}`, init), env, ctx);
    await waitOnExecutionContext(ctx);
    return res;
  }

  const post = (headers: Record<string, string>, cookie?: string): RequestInit => ({
    method: 'POST',
    headers: { ...(cookie ? { Cookie: cookie } : {}), ...headers },
    body: 'x=1',
  });

  it.each([
    ['a cross-site page', CROSS_SITE],
    ['a sibling subdomain (same-site)', SIBLING],
    ['a foreign Origin without Sec-Fetch-Site', { Origin: 'https://evil.test' }],
  ])('refuses a logged-in state change from %s without reaching the origin', async (_label, headers) => {
    const { cookie } = await signedIn();
    const res = await send({}, '/settings', post(headers, cookie));
    expect(res.status).toBe(403);
    expect(origin).not.toHaveBeenCalled();
  });

  it.each(['PUT', 'PATCH', 'DELETE'])('covers %s as well as POST', async (method) => {
    const { cookie } = await signedIn();
    const res = await send({}, '/settings', { method, headers: { Cookie: cookie, ...CROSS_SITE } });
    expect(res.status).toBe(403);
    expect(origin).not.toHaveBeenCalled();
  });

  it.each([
    ['our own page (same-origin)', { 'Sec-Fetch-Site': 'same-origin', Origin: 'http://example.com' }],
    ['a matching Origin without Sec-Fetch-Site', { Origin: 'http://example.com' }],
    ['a non-browser client (no Origin or Sec-Fetch-Site)', {}],
  ])('forwards a logged-in state change from %s with identity headers', async (_label, headers) => {
    const { cookie } = await signedIn();
    const res = await send({}, '/settings', post(headers, cookie));
    expect(res.status).toBe(200);
    const forwarded = origin.mock.calls[0][0] as Request;
    expect(forwarded.headers.get('X-StartupAPI-Authenticated')).toBe('true');
  });

  it('forwards a cross-origin state change that carries no session, as anonymous', async () => {
    const res = await send({}, '/contact', post(CROSS_SITE));
    expect(res.status).toBe(200);
    const forwarded = origin.mock.calls[0][0] as Request;
    expect(forwarded.headers.get('X-StartupAPI-Authenticated')).toBe('false');
  });

  it('forwards a cross-origin state change whose session cookie is not valid, as anonymous', async () => {
    const res = await send({}, '/contact', post(CROSS_SITE, 'session_id=garbage'));
    expect(res.status).toBe(200);
    expect((origin.mock.calls[0][0] as Request).headers.get('X-StartupAPI-Authenticated')).toBe('false');
  });

  it('refuses a logged-in WebSocket handshake from another origin, and allows our own', async () => {
    const { cookie } = await signedIn();
    const upgrade = (headers: Record<string, string>): RequestInit => ({
      headers: { Cookie: cookie, Upgrade: 'websocket', Connection: 'Upgrade', ...headers },
    });
    // Browsers send Origin on the handshake; not all of them send Sec-Fetch-Site with it.
    for (const headers of [SIBLING, CROSS_SITE, { Origin: 'https://www.example.com' }]) {
      const res = await send({}, '/live', upgrade(headers));
      expect(res.status).toBe(403);
    }
    expect(origin).not.toHaveBeenCalled();

    const res = await send({}, '/live', upgrade({ Origin: 'http://example.com' }));
    expect(res.status).toBe(200);
    expect((origin.mock.calls[0][0] as Request).headers.get('X-StartupAPI-Authenticated')).toBe('true');

    // Without a session nothing is attached, so the origin decides.
    const anonymous = await send({}, '/live', { headers: { Upgrade: 'websocket', Connection: 'Upgrade', ...CROSS_SITE } });
    expect(anonymous.status).toBe(200);
  });

  it('leaves logged-in cross-origin reads alone', async () => {
    const { cookie } = await signedIn();
    const res = await send({}, '/page', { headers: { Cookie: cookie, ...CROSS_SITE } });
    expect(res.status).toBe(200);
    expect(origin).toHaveBeenCalledTimes(1);
  });

  it('lets a trusted origin act as the logged-in visitor, and only that origin', async () => {
    const config = { csrf: { trusted_origins: ['https://www.example.com'] } };
    const { cookie } = await signedIn();
    expect((await send(config, '/settings', post(SIBLING, cookie))).status).toBe(200);
    expect((await send(config, '/settings', post({ Origin: 'https://www.example.com' }, cookie))).status).toBe(200);
    expect((await send(config, '/settings', post(CROSS_SITE, cookie))).status).toBe(403);
    expect((await send(config, '/settings', post({ 'Sec-Fetch-Site': 'same-site' }, cookie))).status).toBe(403);
  });

  it('does not apply trusted origins to the framework routes', async () => {
    const { id, cookie } = await signedIn();
    const res = await send({ csrf: { trusted_origins: ['https://www.example.com'] } }, '/users/api/me/profile', {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'text/plain', ...SIBLING },
      body: JSON.stringify({ name: 'From www' }),
    });
    expect(res.status).toBe(403);
    expect(await nameOf(id)).not.toBe('From www');
  });

  it('skips exempt paths, matched like access-policy patterns', async () => {
    const config = { csrf: { exempt_paths: ['/pay/return', '/hooks/*'] } };
    const { cookie } = await signedIn();
    expect((await send(config, '/pay/return', post(CROSS_SITE, cookie))).status).toBe(200);
    expect((await send(config, '/Hooks/stripe', post(CROSS_SITE, cookie))).status).toBe(200);
    expect((await send(config, '/%68ooks/stripe', post(CROSS_SITE, cookie))).status).toBe(200);
    expect((await send(config, '/pay/return/extra', post(CROSS_SITE, cookie))).status).toBe(403);
    expect((await send(config, '/settings', post(CROSS_SITE, cookie))).status).toBe(403);
  });

  it('can be turned off for the origin while the framework routes stay protected', async () => {
    const config = { csrf: { protect_origin: false } };
    const { id, cookie } = await signedIn();
    expect((await send(config, '/settings', post(CROSS_SITE, cookie))).status).toBe(200);
    const res = await send(config, '/users/api/me/profile', {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'text/plain', ...CROSS_SITE },
      body: JSON.stringify({ name: 'Forged' }),
    });
    expect(res.status).toBe(403);
    expect(await nameOf(id)).toBe('Original');
  });

  it('does not check paths under a bypass rule, which get no identity', async () => {
    const config = {
      accessPolicy: { rules: [{ pattern: '/raw/*', requirement: { mode: 'bypass' as const } }], default: { mode: 'public' as const } },
    };
    const { cookie } = await signedIn();
    const res = await send(config, '/raw/upload', post(CROSS_SITE, cookie));
    expect(res.status).toBe(200);
    expect((origin.mock.calls[0][0] as Request).headers.has('X-StartupAPI-Authenticated')).toBe(false);
  });

  it('rejects a malformed trusted origin or an unmatchable exempt path at startup', () => {
    expect(() => createStartupAPI({ csrf: { trusted_origins: ['https://www.example.com/'] } })).toThrow('must be an origin');
    expect(() => createStartupAPI({ csrf: { trusted_origins: ['www.example.com'] } })).toThrow('must be an origin');
    expect(() => createStartupAPI({ csrf: { exempt_paths: ['/a%2Fb'] } })).toThrow("csrf.exempt_paths pattern '/a%2Fb' can never match");
  });
});
