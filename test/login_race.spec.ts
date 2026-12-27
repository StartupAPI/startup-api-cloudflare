import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { createStartupAPI } from '../src/createStartupAPI';
import { UserDO } from '../src/storage/UserDO';
import { cookieValue, startRequest, stateCookieName } from './helpers/authFlow';

// A login reads the credential, awaits several other steps, then writes it and creates a session. A
// login method removed while that is in flight must stay removed and leave no session behind.

const api = createStartupAPI();
const ORIGIN = 'http://127.0.0.1:8787';
const FLOW_COOKIE = stateCookieName('test');
const credentials = () => env.CREDENTIAL.get(env.CREDENTIAL.idFromName('test'));

async function send(request: Request): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await api.fetch(request, { ...env, INSECURE_TEST_LOGIN: 'true' } as typeof env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

async function logIn(name: string): Promise<Response> {
  const start = await send(startRequest(`${ORIGIN}/users/auth/test?start`, { name }));
  expect(start.status).toBe(303);
  const callback = new URL(start.headers.get('Location')!);
  return send(new Request(callback, { headers: { Cookie: `${FLOW_COOKIE}=${cookieValue(start, FLOW_COOKIE)}` }, redirect: 'manual' }));
}

/** A user who logged in with the test login `name` and has a second login method, so it can be removed. */
async function userWithTwoLogins(name: string): Promise<string> {
  expect((await logIn(name)).status).toBe(302);
  const userId = String((await credentials().get(name)).user_id);
  await env.USER.get(env.USER.idFromString(userId)).addCredential('other', `${name}-other`);
  // With its record: a row without one is not a login method, and is dropped before a removal counts them.
  await env.CREDENTIAL.get(env.CREDENTIAL.idFromName('other')).put({
    subject_id: `${name}-other`,
    user_id: userId,
    provider: 'other',
  } as any);
  return userId;
}

afterEach(() => vi.restoreAllMocks());

describe('a login method removed while a login with it is in flight', () => {
  it('is not brought back when it is removed after the credential was read', async () => {
    await userWithTwoLogins('race-read');
    const getProfile = UserDO.prototype.getProfile;
    vi.spyOn(UserDO.prototype, 'getProfile').mockImplementationOnce(async function (this: UserDO) {
      // finishLogin has just read the credential; the user removes the login method now.
      await this.deleteCredential('test', 'race-read');
      return getProfile.call(this);
    });

    const res = await logIn('race-read');
    expect(res.status).toBe(409);
    expect(cookieValue(res, '__Host-session_id')).toBe('');
    expect(await credentials().get('race-read')).toBeNull();
  });

  it('leaves no session when it is removed just before the session is created', async () => {
    const userId = await userWithTwoLogins('race-session');
    const createSession = UserDO.prototype.createSession;
    let raced: string | undefined;
    vi.spyOn(UserDO.prototype, 'createSession').mockImplementationOnce(async function (this: UserDO, ...args) {
      await this.deleteCredential('test', 'race-session');
      const session = await createSession.apply(this, args);
      raced = session.sessionId;
      return session;
    });

    const res = await logIn('race-session');
    expect(res.status).toBe(409);
    expect(cookieValue(res, '__Host-session_id')).toBe('');
    expect(await credentials().get('race-session')).toBeNull();
    // The session created in the race was deleted again.
    expect(raced).toBeDefined();
    expect((await env.USER.get(env.USER.idFromString(userId)).validateSession(raced!)).valid).toBe(false);
  });
});

describe('CredentialDO.putIfOwner', () => {
  const row = (user_id: string) => ({ user_id, subject_id: 'cas-subject', profile_data: { name: 'x' } });

  it('writes only while the row has the owner the caller read', async () => {
    const stub = env.CREDENTIAL.get(env.CREDENTIAL.idFromName('cas-test'));
    expect((await stub.putIfOwner(row('user-a'), null)).success).toBe(true);
    // A second flow that also read "no row" can't take it over.
    expect((await stub.putIfOwner(row('user-b'), null)).success).toBe(false);
    expect(String((await stub.get('cas-subject')).user_id)).toBe('user-a');
    // A flow that read the right owner can write.
    expect((await stub.putIfOwner(row('user-a'), 'user-a')).success).toBe(true);
    // A removed row isn't brought back by a flow that read it before the removal.
    await stub.delete('cas-subject');
    expect((await stub.putIfOwner(row('user-a'), 'user-a')).success).toBe(false);
    expect(await stub.get('cas-subject')).toBeNull();
  });
});
