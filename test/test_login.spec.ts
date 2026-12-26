import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect } from 'vitest';
import { createStartupAPI } from '../src/createStartupAPI';
import { cookieValue, startRequest, stateCookieName } from './helpers/authFlow';

// INSECURE_TEST_LOGIN: a login as a made-up user for local development and automated tests. It is a
// login bypass, so most of these tests check where it must NOT work.

const api = createStartupAPI();
const FLOW_COOKIE = stateCookieName('test');

async function send(request: Request, flag: string | boolean | null = 'true'): Promise<Response> {
  const ctx = createExecutionContext();
  // null leaves the flag unset.
  const testEnv = { ...env, INSECURE_TEST_LOGIN: flag ?? undefined } as typeof env;
  const res = await api.fetch(request, testEnv, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

const get = (url: string, cookie?: string, flag?: string | boolean | null) =>
  send(new Request(url, { headers: cookie ? { Cookie: cookie } : {}, redirect: 'manual' }), flag);

/** Log in as a test user at `origin`, the way the start form does; returns the session cookie. */
async function logIn(origin: string, name: string, cookie?: string): Promise<{ session: string; res: Response }> {
  const start = await send(startRequest(`${origin}/users/auth/test?start`, { name }, cookie));
  expect(start.status).toBe(303);
  const flow = cookieValue(start, FLOW_COOKIE);
  const callback = new URL(start.headers.get('Location')!);
  const res = await get(callback.toString(), [`${FLOW_COOKIE}=${flow}`, cookie].filter(Boolean).join('; '));
  return { session: cookieValue(res, '__Host-session_id'), res };
}

const me = async (origin: string, session: string) =>
  (await (await get(`${origin}/users/api/me`, `__Host-session_id=${session}`)).json()) as any;

describe('test login', () => {
  it('logs in as a made-up user on http://127.0.0.1 and http://localhost when the flag is on', async () => {
    for (const origin of ['http://127.0.0.1:8787', 'http://localhost:8787']) {
      const { session, res } = await logIn(origin, 'alice');
      expect(res.status).toBe(302);
      expect(session).not.toBe('');
      const data = await me(origin, session);
      expect(data.profile.name).toBe('Test Alice');
      expect(data.credential).toMatchObject({ provider: 'test', subject_id: 'alice' });
    }
  });

  it('logs the same name in as the same user again, and another name as another user', async () => {
    // /users/api/me has no user id; each user has their own personal account.
    const origin = 'http://127.0.0.1:8787';
    const first = await me(origin, (await logIn(origin, 'bob')).session);
    const again = await me(origin, (await logIn(origin, 'bob')).session);
    const other = await me(origin, (await logIn(origin, 'carol')).session);
    expect(again.account.id).toBe(first.account.id);
    expect(other.account.id).not.toBe(first.account.id);
  });

  it('is offered on the login page only when it is on', async () => {
    expect(await (await get('http://127.0.0.1:8787/users/')).text()).toContain('/users/auth/test');
    expect(await (await get('http://127.0.0.1:8787/users/', undefined, null)).text()).not.toContain('/users/auth/test');
  });

  for (const [label, origin, flag] of [
    ['the flag is off', 'http://127.0.0.1:8787', null],
    ['the flag is "false"', 'http://127.0.0.1:8787', 'false'],
    ['the worker is reached over https, even on localhost', 'https://localhost:8787', 'true'],
    ['the worker is reached on another hostname', 'http://example.com', 'true'],
    ['the hostname only starts like a loopback one', 'http://127.0.0.1.example.com', 'true'],
  ] as const) {
    it(`does not exist when ${label}`, async () => {
      const start = await send(startRequest(`${origin}/users/auth/test?start`, { name: 'mallory' }), flag);
      expect(start.status).not.toBe(303);
      expect(cookieValue(start, FLOW_COOKIE)).toBe('');
      const callback = await get(`${origin}/users/auth/test/callback?code=mallory&state=x`, undefined, flag);
      expect(cookieValue(callback, '__Host-session_id')).toBe('');
      expect(await (await get(`${origin}/users/`, undefined, flag)).text()).not.toContain('/users/auth/test');
    });
  }

  it('does not exist when AUTH_ORIGIN is a deployed https origin', async () => {
    const ctx = createExecutionContext();
    const res = await api.fetch(
      startRequest('http://127.0.0.1:8787/users/auth/test?start', { name: 'mallory' }),
      { ...env, INSECURE_TEST_LOGIN: 'true', AUTH_ORIGIN: 'https://app.example.com' } as typeof env,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(cookieValue(res, FLOW_COOKIE)).toBe('');
  });

  it('only shows its form on a GET, which starts nothing, even with a name in the query', async () => {
    const res = await get('http://127.0.0.1:8787/users/auth/test?name=mallory');
    expect(res.status).toBe(200);
    expect(cookieValue(res, FLOW_COOKIE)).toBe('');
    const page = await res.text();
    expect(page).toContain('action="/users/auth/test?start"');
    expect(page).not.toContain('mallory');
  });

  it('refuses a start from another site', async () => {
    const res = await send(startRequest('http://127.0.0.1:8787/users/auth/test?start', { name: 'mallory' }, undefined, 'cross-site'));
    expect(res.status).toBe(403);
    expect(cookieValue(res, FLOW_COOKIE)).toBe('');
  });

  it('refuses a callback without the flow cookie this browser got at the start', async () => {
    const res = await get('http://127.0.0.1:8787/users/auth/test/callback?code=mallory&state=forged');
    expect(cookieValue(res, '__Host-session_id')).toBe('');
  });

  it('refuses a name that is not a short lowercase identifier, and escapes what it shows', async () => {
    for (const name of ['', 'Has Space', '<img src=x onerror=alert(1)>', 'a'.repeat(33), '-dash-first']) {
      const res = await send(
        startRequest('http://127.0.0.1:8787/users/auth/test?start', { name, return_url: '"><img src=x onerror=alert(1)>' }),
      );
      expect(res.status).toBe(400);
      expect(cookieValue(res, FLOW_COOKIE)).toBe('');
      expect(await res.text()).not.toContain('<img src=x');
    }
  });

  it('refuses a callback whose code was swapped for an invalid name', async () => {
    const start = await send(startRequest('http://127.0.0.1:8787/users/auth/test?start', { name: 'dave' }));
    const flow = cookieValue(start, FLOW_COOKIE);
    const callback = new URL(start.headers.get('Location')!);
    callback.searchParams.set('code', '<script>');
    const res = await get(callback.toString(), `${FLOW_COOKIE}=${flow}`);
    expect(cookieValue(res, '__Host-session_id')).toBe('');
  });
});
