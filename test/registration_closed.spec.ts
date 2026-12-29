import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect } from 'vitest';
import { createStartupAPI } from '../src/createStartupAPI';
import { cookieValue, startRequest, stateCookieName } from './helpers/authFlow';

// `registrationClosed: true`: a login with an identity nobody has creates nobody. The test login runs
// the same code after the provider answers (finishLogin) as every real provider.

const open = createStartupAPI();
const closed = createStartupAPI({ registrationClosed: true });
type Api = typeof open;

const ORIGIN = 'http://127.0.0.1:8787';
const FLOW_COOKIE = stateCookieName('test');
const credentials = () => env.CREDENTIAL.get(env.CREDENTIAL.idFromName('test'));
const system = () => env.SYSTEM.get(env.SYSTEM.idFromName('global'));

async function send(api: Api, request: Request): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await api.fetch(request, { ...env, INSECURE_TEST_LOGIN: 'true' } as typeof env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

const get = (api: Api, url: string, cookie?: string) =>
  send(api, new Request(url, { headers: cookie ? { Cookie: cookie } : {}, redirect: 'manual' }));

/** A whole test login as `name`, optionally inside a session; returns the callback's response. */
async function logIn(api: Api, name: string, session?: string): Promise<{ res: Response; session: string }> {
  const sessionCookie = session ? `__Host-session_id=${session}` : undefined;
  const start = await send(api, startRequest(`${ORIGIN}/users/auth/test?start`, { name }, sessionCookie));
  expect(start.status).toBe(303);
  const flow = cookieValue(start, FLOW_COOKIE);
  const res = await get(api, start.headers.get('Location')!, [`${FLOW_COOKIE}=${flow}`, sessionCookie].filter(Boolean).join('; '));
  return { res, session: cookieValue(res, '__Host-session_id') };
}

const me = async (api: Api, session: string) =>
  (await (await get(api, `${ORIGIN}/users/api/me`, `__Host-session_id=${session}`)).json()) as any;

describe('registrationClosed', () => {
  it('is off by default: a new identity signs up', async () => {
    const { res, session } = await logIn(open, 'opensignup');
    expect(res.status).toBe(302);
    expect(session).not.toBe('');
    expect(await credentials().get('opensignup')).not.toBeNull();
  });

  it('a new identity creates nothing: no user, no login method, no session', async () => {
    const before = (await system().listUsers('Test Newcomer')).length;
    const { res, session } = await logIn(closed, 'newcomer');
    expect(res.status).toBe(403);
    expect(session).toBe('');
    const html = await res.text();
    expect(html).toContain('<h1>Sign-ups are closed</h1>');
    expect(html).not.toContain('Sign-in failed');
    // Nothing was stored for it, and the flow's cookie is cleared so it can't be tried again.
    expect(await credentials().get('newcomer')).toBeNull();
    expect((await system().listUsers('Test Newcomer')).length).toBe(before);
    expect(res.headers.getSetCookie().some((c) => c.startsWith(`${FLOW_COOKIE}=;`))).toBe(true);
    expect(res.headers.getSetCookie().some((c) => c.startsWith('__Host-session_id='))).toBe(false);
  });

  it('is still refused on a second try, and signs up once sign-up is open again', async () => {
    expect((await logIn(closed, 'patient')).res.status).toBe(403);
    expect((await logIn(closed, 'patient')).res.status).toBe(403);
    const { res, session } = await logIn(open, 'patient');
    expect(res.status).toBe(302);
    expect(session).not.toBe('');
  });

  it('someone who has a user logs in as before', async () => {
    const first = await logIn(open, 'regular');
    const id = (await me(open, first.session)).profile.id;
    const again = await logIn(closed, 'regular');
    expect(again.res.status).toBe(302);
    expect((await me(closed, again.session)).profile.id).toBe(id);
  });

  it('a logged-in user can still link another login method', async () => {
    const first = await logIn(open, 'linker');
    const id = (await me(open, first.session)).profile.id;
    const linked = await logIn(closed, 'linkersecond', first.session);
    expect(linked.res.status).toBe(302);
    expect((await credentials().get('linkersecond'))?.user_id).toBe(id);
    // The second method then logs in on its own, as that same user.
    const alone = await logIn(closed, 'linkersecond');
    expect(alone.res.status).toBe(302);
    expect((await me(closed, alone.session)).profile.id).toBe(id);
  });

  it('a login method left over from a deleted user does not sign up either', async () => {
    const first = await logIn(open, 'leftover');
    const id = (await me(open, first.session)).profile.id;
    // The user's data is wiped while the login method's row stays, as after a deletion that an older
    // version left half done.
    await env.USER.get(env.USER.idFromString(id)).delete();
    await credentials().put({ user_id: id, subject_id: 'leftover', profile_data: { id: 'leftover' } } as any);
    const { res, session } = await logIn(closed, 'leftover');
    expect(res.status).toBe(403);
    expect(session).toBe('');
    expect(await res.text()).toContain('Sign-ups are closed');
  });

  it('the login page says so, and only when sign-up is closed', async () => {
    const closedPage = await (await get(closed, `${ORIGIN}/users/`)).text();
    expect(closedPage).toContain('New sign-ups are closed for now.');
    expect(closedPage).toContain('auth/test');
    const openPage = await (await get(open, `${ORIGIN}/users/`)).text();
    expect(openPage).not.toContain('sign-ups are closed');
  });

  it('must be a boolean', () => {
    expect(() => createStartupAPI({ registrationClosed: 'yes' } as any)).toThrow();
  });
});
