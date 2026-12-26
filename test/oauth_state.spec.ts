import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { createStartupAPI } from '../src/createStartupAPI';
import { CookieManager } from '../src/CookieManager';
import { cookieValue, setCookieLine, startRequest, stateCookieName } from './helpers/authFlow';

const GOOGLE_STATE = stateCookieName('google');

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

/** Start a Google login the way our login button does, and return the state sent to Google plus the state cookie. */
async function startLogin(
  params: Record<string, string> = {},
  cookie?: string,
): Promise<{ state: string; cookie: string; setCookie: string }> {
  const res = await send(startRequest('http://example.com/users/auth/google', params, cookie));
  expect(res.status).toBe(303);
  const state = new URL(res.headers.get('Location')!).searchParams.get('state')!;
  return { state, cookie: cookieValue(res, GOOGLE_STATE), setCookie: setCookieLine(res, GOOGLE_STATE) };
}

function callback(params: string, cookie?: string): Request {
  return new Request(`http://example.com/users/auth/google/callback?${params}`, {
    headers: cookie ? { Cookie: cookie } : {},
    redirect: 'manual',
  });
}

/** A logged-in user with a Google login; returns the session cookie. */
async function loggedInUser(name: string, googleId: string): Promise<{ userId: string; session: string }> {
  const id = env.USER.newUniqueId();
  const stub = env.USER.get(id);
  await stub.updateProfile({ name });
  await stub.addCredential('google', googleId);
  await env.CREDENTIAL.get(env.CREDENTIAL.idFromName('google')).put({
    user_id: id.toString(),
    subject_id: googleId,
    profile_data: { name },
  });
  const { sessionId } = await stub.createSession({ provider: 'google' });
  const encrypted = await new CookieManager('dev-secret').encrypt(`${sessionId}:${id.toString()}`);
  return { userId: id.toString(), session: `__Host-session_id=${encrypted}` };
}

describe('OAuth state binding (Google/Twitch/Patreon flow)', () => {
  it('binds a random state to the browser in a host-only HttpOnly cookie', async () => {
    const a = await startLogin();
    const b = await startLogin();

    expect(a.state.length).toBeGreaterThanOrEqual(43); // 32 random bytes, base64url
    expect(a.state).not.toBe(b.state);
    // __Host-: only this host can set it, so a sibling subdomain can't plant one.
    expect(a.setCookie).toMatch(/^__Host-oauth_state_google=/);
    expect(a.setCookie).toContain('Path=/;');
    expect(a.setCookie).not.toContain('Domain=');
    expect(a.setCookie).toContain('HttpOnly');
    expect(a.setCookie).toContain('Secure');
    expect(a.setCookie).toContain('SameSite=Lax');

    const saved = JSON.parse((await new CookieManager('dev-secret', 'oauth-state').decrypt(a.cookie))!);
    expect(saved).toMatchObject({ provider: 'google', state: a.state, startedBy: null });
    expect(Math.abs(saved.issuedAt - Date.now())).toBeLessThan(60_000);
  });

  it('rejects a callback without the state cookie and never exchanges the code', async () => {
    const calls = mockGoogle('attacker');
    const { state } = await startLogin();

    const res = await send(callback(`code=attacker-code&state=${state}`));

    expect(res.status).toBe(400);
    expect(res.headers.get('Set-Cookie') ?? '').not.toContain('__Host-session_id=');
    expect(calls).toEqual([]);
  });

  it('rejects a callback whose state does not match the cookie, and clears the cookie', async () => {
    const calls = mockGoogle('attacker');
    const { cookie } = await startLogin();

    const res = await send(callback('code=attacker-code&state=forged', `${GOOGLE_STATE}=${cookie}`));

    expect(res.status).toBe(400);
    expect(calls).toEqual([]);
    expect(setCookieLine(res, GOOGLE_STATE)).toContain('Max-Age=0');
  });

  it("rejects another provider's state cookie", async () => {
    const calls = mockGoogle('attacker');
    const twitch = await send(startRequest('http://example.com/users/auth/twitch'));
    const twitchState = new URL(twitch.headers.get('Location')!).searchParams.get('state')!;
    const twitchCookie = cookieValue(twitch, stateCookieName('twitch'));

    const res = await send(callback(`code=attacker-code&state=${twitchState}`, `${GOOGLE_STATE}=${twitchCookie}`));

    expect(res.status).toBe(400);
    expect(calls).toEqual([]);
  });

  it('rejects a state cookie older than the flow lifetime, even though it still decrypts', async () => {
    const calls = mockGoogle('attacker');
    const state = 'kept-by-an-attacker';
    const old = { provider: 'google', state, returnUrl: null, issuedAt: Date.now() - 11 * 60_000, startedBy: null };
    const cookie = await new CookieManager('dev-secret', 'oauth-state').encrypt(JSON.stringify(old));

    const res = await send(callback(`code=attacker-code&state=${state}`, `${GOOGLE_STATE}=${cookie}`));

    expect(res.status).toBe(400);
    expect(calls).toEqual([]);
  });

  it("does not link an attacker's credential to a logged-in victim who opens a forged callback link", async () => {
    mockGoogle('attacker-google-id');
    const victim = await loggedInUser('Victim', 'victim-google-id');

    // Attacker started their own login; the victim's browser has no matching state cookie.
    const { state } = await startLogin();
    const res = await send(callback(`code=attacker-code&state=${state}`, victim.session));

    expect(res.status).toBe(400);
    expect(await env.CREDENTIAL.get(env.CREDENTIAL.idFromName('google')).get('attacker-google-id')).toBeNull();
  });

  it("does not link an attacker's credential when the attacker's own state cookie is planted in the victim's browser", async () => {
    const calls = mockGoogle('planted-google-id');
    const victim = await loggedInUser('Victim', 'victim2-google-id');

    // The attacker starts a flow in their own (logged-out) browser and plants its cookie in the victim's.
    const { state, cookie } = await startLogin();
    const res = await send(callback(`code=attacker-code&state=${state}`, `${victim.session}; ${GOOGLE_STATE}=${cookie}`));

    expect(res.status).toBe(400);
    expect(await res.text()).toContain('logged in or out while this login was in progress');
    expect(await env.CREDENTIAL.get(env.CREDENTIAL.idFromName('google')).get('planted-google-id')).toBeNull();
    // The session cookie was not replaced.
    expect(res.headers.getSetCookie().some((c) => c.startsWith('__Host-session_id='))).toBe(false);
    expect(calls.length).toBeGreaterThan(0);
  });

  it('links a new login to the user who started the flow in the same session', async () => {
    mockGoogle('second-google-id');
    const user = await loggedInUser('Linker', 'first-google-id');

    const { state, cookie } = await startLogin({}, user.session);
    const res = await send(callback(`code=good-code&state=${state}`, `${user.session}; ${GOOGLE_STATE}=${cookie}`));

    expect(res.status).toBe(302);
    expect((await env.CREDENTIAL.get(env.CREDENTIAL.idFromName('google')).get('second-google-id'))?.user_id).toBe(user.userId);
  });

  it('refuses a flow started in one session and finished in another', async () => {
    mockGoogle('other-google-id');
    const first = await loggedInUser('First', 'first-session-google-id');
    const second = await loggedInUser('Second', 'second-session-google-id');

    const { state, cookie } = await startLogin({}, first.session);
    const res = await send(callback(`code=good-code&state=${state}`, `${second.session}; ${GOOGLE_STATE}=${cookie}`));

    expect(res.status).toBe(400);
    expect(await env.CREDENTIAL.get(env.CREDENTIAL.idFromName('google')).get('other-google-id')).toBeNull();
  });

  it('completes the login when state matches, takes return_url from the cookie, and clears the cookie', async () => {
    mockGoogle('legit-google-id');
    const { state, cookie } = await startLogin({ return_url: '/dashboard' });

    // A return_url injected into the callback query is ignored; only the one bound at start is used.
    const res = await send(callback(`code=good-code&state=${state}&return_url=/elsewhere`, `${GOOGLE_STATE}=${cookie}`));

    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('http://example.com/dashboard');
    expect(res.headers.getSetCookie().some((c) => c.startsWith('__Host-session_id='))).toBe(true);
    expect(setCookieLine(res, GOOGLE_STATE)).toMatch(/^__Host-oauth_state_google=; Path=\/;[^,]*Max-Age=0/);
  });
});

describe('starting a login or a link', () => {
  for (const provider of ['google', 'twitch', 'patreon']) {
    it(`${provider}: a GET never starts a flow; it goes to the login page with the return_url`, async () => {
      const res = await send(new Request(`http://example.com/users/auth/${provider}?return_url=%2Fdashboard`, { redirect: 'manual' }));

      expect(res.status).toBe(303);
      expect(res.headers.get('Location')).toBe('/users/?return_url=%2Fdashboard');
      expect(res.headers.getSetCookie()).toEqual([]);
    });
  }

  it('a GET from a logged-in browser (an old "link account" link) goes to the profile page and starts nothing', async () => {
    const user = await loggedInUser('Linker', 'get-link-google-id');
    const res = await send(
      new Request('http://example.com/users/auth/google?return_url=%2Fdashboard', {
        headers: { Cookie: user.session },
        redirect: 'manual',
      }),
    );

    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toBe('/users/profile');
    expect(cookieValue(res, GOOGLE_STATE)).toBe('');
  });

  it('refuses a POST sent by another site', async () => {
    const res = await send(startRequest('http://example.com/users/auth/google', {}, undefined, 'cross-site'));
    expect(res.status).toBe(403);
    expect(cookieValue(res, GOOGLE_STATE)).toBe('');
  });

  it('refuses a POST sent by a sibling subdomain', async () => {
    const res = await send(startRequest('http://example.com/users/auth/google', {}, undefined, 'same-site'));
    expect(res.status).toBe(403);
  });

  it('refuses a POST from another origin by its Origin header when there is no Sec-Fetch-Site', async () => {
    const res = await send(
      new Request('http://example.com/users/auth/google', {
        method: 'POST',
        headers: { Origin: 'https://evil.example', 'Content-Type': 'application/x-www-form-urlencoded' },
        body: '',
        redirect: 'manual',
      }),
    );
    expect(res.status).toBe(403);
  });

  it('accepts only a form body, of limited size', async () => {
    const json = await send(
      new Request('http://example.com/users/auth/google', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
        body: '{}',
      }),
    );
    expect(json.status).toBe(415);

    const big = await send(startRequest('http://example.com/users/auth/google', { return_url: 'x'.repeat(9000) }));
    expect(big.status).toBe(413);
  });

  it('answers other methods with 405', async () => {
    const res = await send(
      new Request('http://example.com/users/auth/google', { method: 'PUT', headers: { 'Sec-Fetch-Site': 'same-origin' } }),
    );
    expect(res.status).toBe(405);
  });
});
