import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect, afterEach } from 'vitest';
import { createStartupAPI } from '../src/createStartupAPI';
import { insecureSetCookie } from '../src/loopbackCookies';
import { startRequest } from './helpers/authFlow';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

async function send(request: Request, flag?: string | boolean): Promise<Response> {
  const api = createStartupAPI();
  const ctx = createExecutionContext();
  const res = await api.fetch(request, { ...env, INSECURE_LOOPBACK_COOKIES: flag }, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

const stateLine = (res: Response) => res.headers.getSetCookie().find((c) => c.includes('oauth_state_google=')) ?? '';

describe('INSECURE_LOOPBACK_COOKIES (testing in Safari on the local dev server)', () => {
  it('drops Secure and renames prefixed cookies, which a browser refuses without Secure', () => {
    expect(insecureSetCookie('__Host-oauth_state_google=abc; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600')).toBe(
      'insecure-loopback-host-oauth_state_google=abc; Path=/; HttpOnly; SameSite=Lax; Max-Age=600',
    );
    expect(insecureSetCookie('plain=x; Path=/; HttpOnly; Secure')).toBe('plain=x; Path=/; HttpOnly');
    expect(insecureSetCookie('__Host-session_id=x; Path=/; HttpOnly; Secure')).toBe(
      'insecure-loopback-host-session_id=x; Path=/; HttpOnly',
    );
    expect(insecureSetCookie('__Secure-a=1; secure; Path=/')).toBe('insecure-loopback-secure-a=1; Path=/');
  });

  it('accepts the flag as a JSON boolean from the Wrangler config vars', async () => {
    const res = await send(startRequest('http://127.0.0.1:8787/users/auth/google'), true);
    expect(stateLine(res)).toMatch(/^insecure-loopback-host-oauth_state_google=/);
    const off = await send(startRequest('http://127.0.0.1:8787/users/auth/google'), false);
    expect(stateLine(off)).toMatch(/^__Host-oauth_state_google=/);
  });

  for (const origin of ['http://localhost:8787', 'http://127.0.0.1:8787', 'http://[::1]:8787']) {
    it(`sets the login cookies without Secure on ${origin} when the flag is on`, async () => {
      const res = await send(startRequest(`${origin}/users/auth/google`), 'true');
      expect(res.status).toBe(303);
      const line = stateLine(res);
      expect(line).toMatch(/^insecure-loopback-host-oauth_state_google=/);
      expect(line).not.toMatch(/;\s*Secure/i);
    });
  }

  it('reads the renamed cookies back, so a whole login finishes and its session cookie is not Secure', async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : (input as Request).url;
      if (url === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 't', expires_in: 3600 });
      if (url === 'https://www.googleapis.com/oauth2/v2/userinfo') return Response.json({ id: 'safari-user', name: 'Safari' });
      throw new Error(`Unexpected fetch in test: ${url}`);
    }) as typeof fetch;

    const start = await send(startRequest('http://127.0.0.1:8787/users/auth/google'), 'true');
    const state = new URL(start.headers.get('Location')!).searchParams.get('state');
    const cookie = stateLine(start).split(';')[0];

    const callback = await send(
      new Request(`http://127.0.0.1:8787/users/auth/google/callback?code=c&state=${state}`, {
        headers: { Cookie: cookie },
        redirect: 'manual',
      }),
      'true',
    );

    expect(callback.status).toBe(302);
    const session =
      callback.headers.getSetCookie().find((c) => c.startsWith('insecure-loopback-host-session_id=') && !c.includes('Max-Age=0')) ?? '';
    expect(session).not.toBe('');
    expect(session).not.toMatch(/;\s*Secure/i);
  });

  const unchanged: [string, string | undefined][] = [
    ['http://localhost:8787', undefined],
    ['http://localhost:8787', 'false'],
    ['https://localhost:8787', 'true'],
    ['http://example.com', 'true'],
    ['https://example.com', 'true'],
  ];
  for (const [origin, flag] of unchanged) {
    it(`keeps Secure and __Host- on ${origin} with the flag ${flag ?? 'unset'}`, async () => {
      const res = await send(startRequest(`${origin}/users/auth/google`), flag);
      const line = stateLine(res);
      expect(line).toMatch(/^__Host-oauth_state_google=/);
      expect(line).toContain('Secure');
    });
  }

  it('does not rename cookies a request sends to a production host', async () => {
    // A browser-side name sent to a real host is just an unknown cookie: no flow state is found.
    const res = await send(
      new Request('https://example.com/users/auth/google/callback?code=c&state=s', {
        headers: { Cookie: 'insecure-loopback-host-oauth_state_google=whatever' },
        redirect: 'manual',
      }),
      'true',
    );
    expect(res.status).toBe(400);
  });
});
