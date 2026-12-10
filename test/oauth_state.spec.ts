import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { createStartupAPI } from '../src/createStartupAPI';
import { CookieManager } from '../src/CookieManager';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

/** Mock Google's token + userinfo endpoints. Returns a spy so tests can assert no exchange happened. */
function mockGoogle(subject: string) {
  const calls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : (input as Request).url;
    calls.push(url);
    if (url === 'https://oauth2.googleapis.com/token') {
      return Response.json({ access_token: `access-${subject}`, expires_in: 3600, scope: 'openid email profile' });
    }
    if (url === 'https://www.googleapis.com/oauth2/v2/userinfo') {
      return Response.json({ id: subject, email: `${subject}@example.com`, name: subject, verified_email: true });
    }
    throw new Error(`Unexpected fetch in test: ${url}`);
  }) as typeof fetch;
  return calls;
}

async function send(request: Request): Promise<Response> {
  const api = createStartupAPI();
  const ctx = createExecutionContext();
  const res = await api.fetch(request, env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

/** Start a Google login and return the state sent to Google plus the state cookie set on the browser. */
async function startLogin(query = ''): Promise<{ state: string; cookie: string; setCookie: string }> {
  const res = await send(new Request(`http://example.com/users/auth/google${query}`, { redirect: 'manual' }));
  expect(res.status).toBe(302);
  const state = new URL(res.headers.get('Location')!).searchParams.get('state')!;
  const setCookie = res.headers.get('Set-Cookie') ?? '';
  const cookie = setCookie.split('oauth_state=')[1]?.split(';')[0] ?? '';
  return { state, cookie, setCookie };
}

function callback(params: string, cookie?: string): Request {
  return new Request(`http://example.com/users/auth/google/callback?${params}`, {
    headers: cookie ? { Cookie: cookie } : {},
    redirect: 'manual',
  });
}

describe('OAuth state binding (Google/Twitch/Patreon flow)', () => {
  it('binds a random state to the browser in an HttpOnly cookie scoped to the provider routes', async () => {
    const a = await startLogin();
    const b = await startLogin();

    expect(a.state.length).toBeGreaterThanOrEqual(43); // 32 random bytes, base64url
    expect(a.state).not.toBe(b.state);
    expect(a.setCookie).toContain('Path=/users/auth/google');
    expect(a.setCookie).toContain('HttpOnly');
    expect(a.setCookie).toContain('Secure');
    expect(a.setCookie).toContain('SameSite=Lax');

    const saved = JSON.parse((await new CookieManager('dev-secret', 'oauth-state').decrypt(a.cookie))!);
    expect(saved).toMatchObject({ provider: 'google', state: a.state });
  });

  it('rejects a callback without the state cookie and never exchanges the code', async () => {
    const calls = mockGoogle('attacker');
    const { state } = await startLogin();

    const res = await send(callback(`code=attacker-code&state=${state}`));

    expect(res.status).toBe(400);
    expect(res.headers.get('Set-Cookie') ?? '').not.toContain('session_id=');
    expect(calls).toEqual([]);
  });

  it('rejects a callback whose state does not match the cookie', async () => {
    const calls = mockGoogle('attacker');
    const { cookie } = await startLogin();

    const res = await send(callback('code=attacker-code&state=forged', `oauth_state=${cookie}`));

    expect(res.status).toBe(400);
    expect(calls).toEqual([]);
  });

  it("rejects another provider's state cookie", async () => {
    const calls = mockGoogle('attacker');
    const twitch = await send(new Request('http://example.com/users/auth/twitch', { redirect: 'manual' }));
    const twitchState = new URL(twitch.headers.get('Location')!).searchParams.get('state')!;
    const twitchCookie = (twitch.headers.get('Set-Cookie') ?? '').split('oauth_state=')[1].split(';')[0];

    const res = await send(callback(`code=attacker-code&state=${twitchState}`, `oauth_state=${twitchCookie}`));

    expect(res.status).toBe(400);
    expect(calls).toEqual([]);
  });

  it("does not link an attacker's credential to a logged-in victim who opens a forged callback link", async () => {
    mockGoogle('attacker-google-id');

    // Victim is logged in.
    const victimId = env.USER.newUniqueId();
    const victimStub = env.USER.get(victimId);
    await victimStub.updateProfile({ name: 'Victim' });
    await victimStub.addCredential('google', 'victim-google-id');
    const { sessionId } = await victimStub.createSession({ provider: 'google' });
    const sessionCookie = await new CookieManager('dev-secret').encrypt(`${sessionId}:${victimId.toString()}`);

    // Attacker started their own login; the victim's browser has no matching state cookie.
    const { state } = await startLogin();
    const res = await send(callback(`code=attacker-code&state=${state}`, `session_id=${sessionCookie}`));

    expect(res.status).toBe(400);
    const credentials = await env.CREDENTIAL.get(env.CREDENTIAL.idFromName('google')).get('attacker-google-id');
    expect(credentials).toBeNull();
  });

  it('completes the login when state matches, takes return_url from the cookie, and clears the cookie', async () => {
    mockGoogle('legit-google-id');
    const { state, cookie } = await startLogin('?return_url=%2Fdashboard');

    // A return_url injected into the callback query is ignored; only the one bound at start is used.
    const res = await send(callback(`code=good-code&state=${state}&return_url=/elsewhere`, `oauth_state=${cookie}`));

    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('http://example.com/dashboard');
    const setCookie = res.headers.get('Set-Cookie') ?? '';
    expect(setCookie).toContain('session_id=');
    expect(setCookie).toMatch(/oauth_state=; Path=\/users\/auth\/google;[^,]*Max-Age=0/);
  });
});
