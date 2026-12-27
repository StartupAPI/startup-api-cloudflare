import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect, afterEach, beforeEach, afterAll, vi } from 'vitest';
import { createStartupAPI } from '../src/createStartupAPI';
import { CookieManager } from '../src/CookieManager';
import { AccessPolicy } from '../src/policy/accessPolicy';
import { isOwnCookieName, withoutOwnCookies } from '../src/cookies';
import { BACKUP_SESSION_COOKIE, LEGACY_SESSION_COOKIES, SESSION_COOKIE } from '../src/handlers/utils';
import { STATE_COOKIE } from '../src/auth/OAuthProvider';
import { getProvider } from '../src/auth/providers';
import { sha256Hex } from '../src/crypto/keys';
import { cookieValue as flowCookieValue, startRequest, stateCookieName } from './helpers/authFlow';

const cm = new CookieManager('dev-secret');
const realFetch = globalThis.fetch;
beforeEach(() => AccessPolicy.reset());
afterAll(() => AccessPolicy.reset());
afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

async function run(req: Request, testEnv: any = env, config: any = {}): Promise<Response> {
  const api = createStartupAPI(config);
  const ctx = createExecutionContext();
  const res = await api.fetch(req, testEnv, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

async function userWithSession(name: string, meta?: Record<string, unknown>, id = env.USER.newUniqueId()) {
  const stub = env.USER.get(id);
  await stub.updateProfile({ name });
  const { sessionId } = await stub.createSession(meta);
  return { id, stub, sessionId, value: await cm.encrypt(`${sessionId}:${id.toString()}`) };
}

const isValid = async (id: DurableObjectId, sessionId: string) => (await env.USER.get(id).validateSession(sessionId)).valid;

/** A stand-in for the origin that records the requests it receives. */
function originBinding() {
  return { fetch: vi.fn(async (_req: Request) => new Response('origin', { status: 200 })) };
}
const received = (binding: ReturnType<typeof originBinding>, call = 0) => binding.fetch.mock.calls[call][0];

/** Run a Google login for `subject` with the given browser cookies; returns the callback response. */
async function googleLogin(subject: string, cookies = ''): Promise<Response> {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : (input as Request).url;
    if (url === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: `t-${subject}`, expires_in: 3600 });
    if (url === 'https://www.googleapis.com/oauth2/v2/userinfo') return Response.json({ id: subject, name: subject });
    throw new Error(`Unexpected fetch in test: ${url}`);
  }) as typeof fetch;
  const start = await run(startRequest('http://example.com/users/auth/google', {}, cookies || undefined));
  const state = new URL(start.headers.get('Location')!).searchParams.get('state') ?? '';
  const stateCookie = flowCookieValue(start, stateCookieName('google'));
  const all = [cookies, stateCookie ? `${stateCookieName('google')}=${stateCookie}` : ''].filter(Boolean).join('; ');
  return run(
    new Request(`http://example.com/users/auth/google/callback?code=c&state=${state}`, {
      headers: all ? { Cookie: all } : {},
      redirect: 'manual',
    }),
  );
}

describe("the worker's own cookies never reach the origin", () => {
  it('knows every cookie the worker sets', () => {
    const names = [SESSION_COOKIE, BACKUP_SESSION_COOKIE, ...LEGACY_SESSION_COOKIES, `${STATE_COOKIE}_anything`];
    for (const provider of ['google', 'twitch', 'patreon', 'atproto', 'test']) {
      const p = getProvider({ ...env, ATPROTO_ENABLED: 'true', INSECURE_TEST_LOGIN: 'true' } as any, 'http://localhost:8787', provider, {});
      if (p) names.push(p.flowCookieName());
    }
    expect(names.length).toBeGreaterThan(6);
    for (const name of names) expect(isOwnCookieName(name), name).toBe(true);
  });

  it('keeps the cookies that are not ours, exactly', () => {
    expect(withoutOwnCookies('a=1; __Host-session_id=x; b=two=2; __Host-oauth_state_google=y; c')).toBe('a=1; b=two=2; c');
    expect(withoutOwnCookies('__Host-session_id=x; __Host-backup_session_id=y')).toBeNull();
    expect(withoutOwnCookies('session_id=old;backup_session_id=old;__Host-atproto_flow=z;theme=dark')).toBe('theme=dark');
    // Not ours: an app's own cookies with similar names stay.
    expect(withoutOwnCookies('__Host-app=1; my_session_id=2; __Host-session_id_v2=3')).toBe(
      '__Host-app=1; my_session_id=2; __Host-session_id_v2=3',
    );
    expect(withoutOwnCookies(null)).toBeNull();
  });

  it('removes them on an ordinary proxied request and still identifies the visitor', async () => {
    const user = await userWithSession('Visitor');
    const admin = await userWithSession('Admin');
    const binding = originBinding();
    const cookie = [
      'theme=dark',
      `${SESSION_COOKIE}=${user.value}`,
      `${BACKUP_SESSION_COOKIE}=${admin.value}`,
      `${stateCookieName('google')}=flow`,
      '__Host-atproto_flow=flow',
      'session_id=legacy',
      'cart=42',
    ].join('; ');
    await run(new Request('https://app.example.org/page', { headers: { Cookie: cookie } }), { ...env, ORIGIN: binding, ORIGIN_URL: '' });

    const req = received(binding);
    expect(req.headers.get('Cookie')).toBe('theme=dark; cart=42');
    expect(req.headers.get('X-StartupAPI-User-Id')).toBe(user.id.toString());
  });

  it('removes the Cookie header when nothing else is in it', async () => {
    const user = await userWithSession('Visitor');
    const binding = originBinding();
    await run(new Request('https://app.example.org/page', { headers: { Cookie: `${SESSION_COOKIE}=${user.value}` } }), {
      ...env,
      ORIGIN: binding,
      ORIGIN_URL: '',
    });
    expect(received(binding).headers.has('Cookie')).toBe(false);
  });

  it('removes them on bypass paths and origin-sourced gate pages too', async () => {
    const user = await userWithSession('Visitor');
    const binding = originBinding();
    const config = {
      accessPolicy: {
        rules: [
          { pattern: '/raw/*', requirement: { mode: 'bypass' } },
          {
            pattern: '/members/*',
            requirement: { mode: 'authenticated' },
            on_unauthorized: 'gate',
            gate: { anonymous: { origin: '/please-log-in' } },
          },
        ],
      },
    };
    const testEnv = { ...env, ORIGIN: binding, ORIGIN_URL: 'https://origin.example.org' };
    const headers = { Cookie: `keep=1; ${SESSION_COOKIE}=${user.value}; ${BACKUP_SESSION_COOKIE}=x` };

    await run(new Request('https://app.example.org/raw/file', { headers }), testEnv, config);
    expect(received(binding).headers.get('Cookie')).toBe('keep=1');

    // The gate page for a visitor who is not logged in: the cookies they do send are stale or planted.
    const stale = { Cookie: `keep=1; ${SESSION_COOKIE}=not-a-session; ${BACKUP_SESSION_COOKIE}=x; session_id=old` };
    await run(new Request('https://app.example.org/members/area', { headers: stale }), testEnv, config);
    const gateRequest = received(binding, 1);
    expect(new URL(gateRequest.url).pathname).toBe('/please-log-in');
    expect(gateRequest.headers.get('Cookie')).toBe('keep=1');
  });
});

describe('a login replaces the sessions this browser held', () => {
  it('ends the old session when the same browser logs in again', async () => {
    const first = await googleLogin('relogin-user');
    const firstCookie = first.headers
      .getSetCookie()
      .find((c) => c.startsWith(`${SESSION_COOKIE}=`))!
      .split(';')[0];
    const [oldSessionId, userId] = (await cm.decrypt(firstCookie.split('=').slice(1).join('=')))!.split(':');
    const id = env.USER.idFromString(userId);
    expect(await isValid(id, oldSessionId)).toBe(true);

    const second = await googleLogin('relogin-user', firstCookie);
    expect(second.status).toBe(302);
    const secondCookie = second.headers
      .getSetCookie()
      .find((c) => c.startsWith(`${SESSION_COOKIE}=`))!
      .split(';')[0];
    const [newSessionId] = (await cm.decrypt(secondCookie.split('=').slice(1).join('=')))!.split(':');

    expect(newSessionId).not.toBe(oldSessionId);
    expect(await isValid(id, newSessionId)).toBe(true);
    // A copy of the first cookie (kept by an origin, say) no longer works.
    expect(await isValid(id, oldSessionId)).toBe(false);
  });

  it('ends the old session when a login method is linked', async () => {
    const user = await userWithSession('Linker');
    const res = await googleLogin('link-ends-old', `${SESSION_COOKIE}=${user.value}`);
    expect(res.status).toBe(302);
    expect(await isValid(user.id, user.sessionId)).toBe(false);
  });

  it("ends another user's session left in this browser when someone else logs in", async () => {
    const other = await userWithSession('Previous user');
    // 'someone-else' already has an account, so this is a login as them, not a link.
    await googleLogin('someone-else');
    const res = await googleLogin('someone-else', `${SESSION_COOKIE}=${other.value}`);
    expect(res.status).toBe(302);
    expect(await isValid(other.id, other.sessionId)).toBe(false);
  });

  it("ends the impersonation session and the admin's own when a login happens during impersonation", async () => {
    const adminId = env.USER.idFromName('admin');
    const admin = await userWithSession('Admin', undefined, adminId);
    const target = await userWithSession('Target', {
      provider: 'admin-impersonation',
      impersonator: adminId.toString(),
      impersonator_session_hash: await sha256Hex(admin.sessionId),
    });
    await googleLogin('existing-during-impersonation');
    const res = await googleLogin(
      'existing-during-impersonation',
      `${SESSION_COOKIE}=${target.value}; ${BACKUP_SESSION_COOKIE}=${admin.value}`,
    );
    expect(res.status).toBe(302);
    expect(await isValid(target.id, target.sessionId)).toBe(false);
    expect(await isValid(adminId, admin.sessionId)).toBe(false);
  });

  it('keeps the old session when the login fails', async () => {
    const user = await userWithSession('Stays');
    const res = await run(
      new Request('http://example.com/users/auth/google/callback?code=c&state=wrong', {
        headers: { Cookie: `${SESSION_COOKIE}=${user.value}` },
        redirect: 'manual',
      }),
    );
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(await isValid(user.id, user.sessionId)).toBe(true);
  });
});

describe('logout reports a session it could not end', () => {
  /** An env whose UserDO refuses to delete sessions. */
  function failingEnv(calls: { count: number }) {
    return {
      ...env,
      USER: {
        idFromString: (s: string) => env.USER.idFromString(s),
        idFromName: (s: string) => env.USER.idFromName(s),
        newUniqueId: () => env.USER.newUniqueId(),
        get: (id: DurableObjectId) => {
          const real = env.USER.get(id);
          return new Proxy(real, {
            get(target, prop) {
              if (prop === 'deleteSession') {
                return async () => {
                  calls.count++;
                  throw new Error('storage unavailable');
                };
              }
              const value = (target as any)[prop];
              return typeof value === 'function' ? value.bind(target) : value;
            },
          });
        },
      },
    };
  }

  const post = (cookie: string, testEnv: any) =>
    run(
      new Request('http://example.com/users/logout?return_url=%2Fdashboard', {
        method: 'POST',
        headers: { Cookie: cookie, 'Sec-Fetch-Site': 'same-origin' },
        redirect: 'manual',
      }),
      testEnv,
    );

  it('answers with an error page, not a redirect, and still clears the cookies', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const user = await userWithSession('Stuck');
    const calls = { count: 0 };
    const res = await post(`${SESSION_COOKIE}=${user.value}`, failingEnv(calls));

    expect(res.status).toBe(500);
    expect(res.headers.get('Location')).toBeNull();
    expect(await res.text()).toContain('Log out did not complete');
    const cleared = res.headers.getSetCookie();
    expect(cleared.some((c) => c.startsWith(`${SESSION_COOKIE}=;`) && c.includes('Max-Age=0'))).toBe(true);
    expect(cleared.some((c) => c.startsWith(`${BACKUP_SESSION_COOKIE}=;`) && c.includes('Max-Age=0'))).toBe(true);
    expect(calls.count).toBe(2); // tried twice
    expect(await isValid(user.id, user.sessionId)).toBe(true); // which is why it must not say "logged out"
  });

  it('does not log the session id', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const user = await userWithSession('Stuck');
    await post(`${SESSION_COOKIE}=${user.value}`, failingEnv({ count: 0 }));
    const logged = JSON.stringify(error.mock.calls);
    expect(logged).not.toContain(user.sessionId);
    expect(logged).not.toContain(user.value);
  });

  it('still redirects when the sessions were ended', async () => {
    const user = await userWithSession('Fine');
    const res = await post(`${SESSION_COOKIE}=${user.value}`, env);
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('http://example.com/dashboard');
    expect(await isValid(user.id, user.sessionId)).toBe(false);
  });

  it('a cookie that names no user is nothing to end, so logout succeeds', async () => {
    const res = await post(`${SESSION_COOKIE}=${await cm.encrypt('some-session:not-a-durable-object-id')}`, env);
    expect(res.status).toBe(302);
  });
});

describe('UserDO.deleteSession', () => {
  it('counts a deleted user as done', async () => {
    const user = await userWithSession('Gone');
    await user.stub.delete();
    await expect(user.stub.deleteSession(user.sessionId)).resolves.toEqual({ success: true });
  });
});
