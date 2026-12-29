import { env, createExecutionContext, waitOnExecutionContext, runInDurableObject } from 'cloudflare:test';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { createStartupAPI } from '../src/createStartupAPI';
import { CookieManager } from '../src/CookieManager';
import { TokenCipher } from '../src/crypto/tokenCipher';
import { sha256Hex, toBase64Url } from '../src/crypto/keys';
import type { CredentialDO } from '../src/storage/CredentialDO';
import type { UserDO } from '../src/storage/UserDO';
import { cookieValue, startRequest, stateCookieName } from './helpers/authFlow';

const SECRET = 'dev-secret';
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

const credentialStub = (provider: string) => env.CREDENTIAL.get(env.CREDENTIAL.idFromName(provider));

/** Raw rows as stored, bypassing CredentialDO's decryption. */
async function rawCredential(provider: string, subjectId: string): Promise<any> {
  return runInDurableObject(credentialStub(provider), async (_instance: CredentialDO, state) => {
    return state.storage.sql.exec('SELECT * FROM credentials WHERE subject_id = ?', subjectId).next().value ?? null;
  });
}

/** Encrypt like the pre-upgrade CookieManager did: AES-GCM under SHA-256(secret). */
async function legacyEncrypt(value: string): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(SECRET));
  const key = await crypto.subtle.importKey('raw', hash, { name: 'AES-GCM' }, false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(value)));
  const combined = new Uint8Array(12 + ct.length);
  combined.set(iv);
  combined.set(ct, 12);
  return toBase64Url(combined);
}

describe('cookie keys', () => {
  it('uses a separate key per kind of cookie', async () => {
    const session = new CookieManager(SECRET, 'session');
    const value = await session.encrypt('sid:doid');
    expect(await session.decrypt(value)).toBe('sid:doid');
    expect(await session.forPurpose('atproto-flow').decrypt(value)).toBeNull();
    expect(await session.forPurpose('oauth-state').decrypt(value)).toBeNull();
  });

  it('does not accept cookies issued before the upgrade, as any kind of cookie', async () => {
    const legacy = await legacyEncrypt('sid:doid');
    expect(await new CookieManager(SECRET).decrypt(legacy)).toBeNull();
    expect(await new CookieManager(SECRET, 'atproto-flow').decrypt(legacy)).toBeNull();
    expect(await new CookieManager(SECRET, 'oauth-state').decrypt(legacy)).toBeNull();
  });
});

describe('TokenCipher', () => {
  it('round-trips, and binds each value to its row and column', async () => {
    const cipher = new TokenCipher({ SESSION_SECRET: SECRET });
    const stored = await cipher.encrypt('secret-token', 'credential:s1:access_token');
    expect(stored.startsWith('enc:v1:')).toBe(true);
    expect(stored).not.toContain('secret-token');
    expect(await cipher.decrypt(stored, 'credential:s1:access_token')).toBe('secret-token');
    expect(await cipher.decrypt(stored, 'credential:s2:access_token')).toBeNull();
    expect(await cipher.decrypt(stored, 'credential:s1:refresh_token')).toBeNull();
  });

  it('passes legacy plaintext through', async () => {
    expect(await new TokenCipher({ SESSION_SECRET: SECRET }).decrypt('plain', 'x')).toBe('plain');
  });

  it('can move to a dedicated TOKEN_ENCRYPTION_KEY without losing existing tokens', async () => {
    const before = await new TokenCipher({ SESSION_SECRET: SECRET }).encrypt('old', 'a');
    const withKey = new TokenCipher({ SESSION_SECRET: SECRET, TOKEN_ENCRYPTION_KEY: 'a-dedicated-token-key-of-sufficient-length' });
    expect(await withKey.decrypt(before, 'a')).toBe('old');
    const after = await withKey.encrypt('new', 'a');
    expect(await new TokenCipher({ SESSION_SECRET: SECRET }).decrypt(after, 'a')).toBeNull();
  });
});

describe('CredentialDO storage', () => {
  it('encrypts tokens at rest and decrypts them for get(), never for list()', async () => {
    const stub = credentialStub('patreon');
    await stub.put({ subject_id: 'enc-1', user_id: 'u-enc-1', access_token: 'AT-123', refresh_token: 'RT-456', profile_data: {} });

    const raw = await rawCredential('patreon', 'enc-1');
    expect(raw.access_token.startsWith('enc:v1:')).toBe(true);
    expect(JSON.stringify(raw)).not.toContain('AT-123');
    expect(JSON.stringify(raw)).not.toContain('RT-456');

    const cred = await stub.get('enc-1');
    expect(cred.access_token).toBe('AT-123');
    expect(cred.refresh_token).toBe('RT-456');

    const [listed] = await stub.list('u-enc-1');
    expect(listed.subject_id).toBe('enc-1');
    expect(listed).not.toHaveProperty('access_token');
    expect(listed).not.toHaveProperty('refresh_token');
  });

  it('never logs tokens', async () => {
    const spy = vi.spyOn(console, 'log');
    await credentialStub('patreon').put({ subject_id: 'log-1', user_id: 'u', access_token: 'LOGGED-AT', refresh_token: 'LOGGED-RT' });
    expect(JSON.stringify(spy.mock.calls)).not.toMatch(/LOGGED-(AT|RT)/);
  });

  it('applyTokenPolicy clears tokens where they are not kept, and encrypts legacy plaintext where they are', async () => {
    for (const [provider, subject] of [
      ['twitch', 'legacy-discard'],
      ['patreon', 'legacy-keep'],
    ]) {
      await runInDurableObject(credentialStub(provider), async (_i: CredentialDO, state) => {
        state.storage.sql.exec("DELETE FROM credential_meta WHERE key = 'token_policy'");
        state.storage.sql.exec(
          'INSERT OR REPLACE INTO credentials (subject_id, user_id, access_token, refresh_token) VALUES (?, ?, ?, ?)',
          subject,
          'u',
          'PLAIN-AT',
          'PLAIN-RT',
        );
      });
    }

    expect((await credentialStub('twitch').applyTokenPolicy(false)).changed).toBeGreaterThan(0);
    const cleared = await rawCredential('twitch', 'legacy-discard');
    expect([cleared.access_token, cleared.refresh_token]).toEqual([null, null]);

    expect((await credentialStub('patreon').applyTokenPolicy(true)).changed).toBeGreaterThan(0);
    const raw = await rawCredential('patreon', 'legacy-keep');
    expect(raw.access_token.startsWith('enc:v1:')).toBe(true);
    expect((await credentialStub('patreon').get('legacy-keep')).refresh_token).toBe('PLAIN-RT');

    // Applied once: a repeat call is a no-op.
    expect((await credentialStub('patreon').applyTokenPolicy(true)).changed).toBe(0);
  });

  it('applies the policy on the first request after deploy', async () => {
    await runInDurableObject(credentialStub('google'), async (_i: CredentialDO, state) => {
      state.storage.sql.exec("DELETE FROM credential_meta WHERE key = 'token_policy'");
      state.storage.sql.exec(
        'INSERT OR REPLACE INTO credentials (subject_id, user_id, access_token, refresh_token) VALUES (?, ?, ?, ?)',
        'deploy-1',
        'u',
        'OLD-AT',
        'OLD-RT',
      );
    });
    const api = createStartupAPI();
    const ctx = createExecutionContext();
    await api.fetch(new Request('http://example.com/users/api/me'), env, ctx);
    await waitOnExecutionContext(ctx);

    const raw = await rawCredential('google', 'deploy-1');
    expect([raw.access_token, raw.refresh_token]).toEqual([null, null]);
  });

  it('encrypts, and never deletes, the tokens of a provider that is not configured', async () => {
    // A missing secret or a config mistake must not wipe every user's tokens for good.
    await runInDurableObject(credentialStub('patreon'), async (_i: CredentialDO, state) => {
      state.storage.sql.exec("DELETE FROM credential_meta WHERE key = 'token_policy'");
      state.storage.sql.exec(
        'INSERT OR REPLACE INTO credentials (subject_id, user_id, access_token, refresh_token) VALUES (?, ?, ?, ?)',
        'unconfigured-1',
        'u',
        'KEEP-AT',
        'KEEP-RT',
      );
    });
    const api = createStartupAPI();
    const ctx = createExecutionContext();
    await api.fetch(new Request('http://example.com/users/api/me'), { ...env, PATREON_CLIENT_ID: '', PATREON_CLIENT_SECRET: '' }, ctx);
    await waitOnExecutionContext(ctx);

    const raw = await rawCredential('patreon', 'unconfigured-1');
    expect(raw.access_token.startsWith('enc:v1:')).toBe(true);
    expect(await credentialStub('patreon').get('unconfigured-1')).toMatchObject({ access_token: 'KEEP-AT', refresh_token: 'KEEP-RT' });
  });
});

/** Run a Google login through the worker; `config` is the factory config. */
async function googleLogin(subject: string, config: Record<string, unknown> = {}, cookies = '') {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : (input as Request).url;
    if (url === 'https://oauth2.googleapis.com/token') {
      return Response.json({ access_token: `AT-${subject}`, refresh_token: `RT-${subject}`, expires_in: 3600 });
    }
    if (url === 'https://www.googleapis.com/oauth2/v2/userinfo') return Response.json({ id: subject, name: subject });
    throw new Error(`Unexpected fetch in test: ${url}`);
  }) as typeof fetch;
  const api = createStartupAPI(config);
  const run = async (req: Request) => {
    const ctx = createExecutionContext();
    const res = await api.fetch(req, env, ctx);
    await waitOnExecutionContext(ctx);
    return res;
  };
  const start = await run(startRequest('http://example.com/users/auth/google', {}, cookies || undefined));
  const authUrl = new URL(start.headers.get('Location')!);
  const state = authUrl.searchParams.get('state') ?? '';
  const stateCookie = cookieValue(start, stateCookieName('google'));
  const all = [cookies, stateCookie ? `${stateCookieName('google')}=${stateCookie}` : ''].filter(Boolean).join('; ');
  const callback = await run(
    new Request(`http://example.com/users/auth/google/callback?code=c&state=${state}`, {
      headers: all ? { Cookie: all } : {},
      redirect: 'manual',
    }),
  );
  return { authUrl, callback };
}

describe('which providers keep tokens', () => {
  it('Google without apiAccess: no offline access requested, nothing stored', async () => {
    const { authUrl, callback } = await googleLogin('g-signin');
    expect(callback.status).toBe(302);
    expect(authUrl.searchParams.get('access_type')).toBeNull();
    expect(authUrl.searchParams.get('prompt')).toBeNull();
    const raw = await rawCredential('google', 'g-signin');
    expect([raw.access_token, raw.refresh_token, raw.expires_at]).toEqual([null, null, null]);
  });

  it('Google with apiAccess: offline access, tokens stored encrypted', async () => {
    const { authUrl } = await googleLogin('g-api', { providers: { google: { apiAccess: true } } });
    expect(authUrl.searchParams.get('access_type')).toBe('offline');
    const raw = await rawCredential('google', 'g-api');
    expect(raw.refresh_token.startsWith('enc:v1:')).toBe(true);
    expect((await credentialStub('google').get('g-api')).refresh_token).toBe('RT-g-api');
  });
});

describe('revoking tokens', () => {
  async function userWithTwoLogins() {
    const id = env.USER.newUniqueId();
    const stub = env.USER.get(id);
    await stub.updateProfile({ name: 'Two Logins' });
    const subject = `g-revoke-${id.toString().slice(0, 8)}`;
    await credentialStub('google').put({ subject_id: subject, user_id: id.toString(), access_token: 'AT-r', refresh_token: 'RT-r' });
    await stub.addCredential('google', subject);
    await credentialStub('twitch').put({ subject_id: `t-${subject}`, user_id: id.toString() });
    await stub.addCredential('twitch', `t-${subject}`);
    const { sessionId } = await stub.createSession();
    const cookie = `__Host-session_id=${await new CookieManager(SECRET).encrypt(`${sessionId}:${id.toString()}`)}`;
    return { id, subject, cookie };
  }

  /** An app that opted Google into API access, so its tokens are kept (and must be revoked on removal). */
  const apiApp = createStartupAPI({ providers: { google: { apiAccess: true } } });
  async function send(path: string, init: RequestInit) {
    const ctx = createExecutionContext();
    const res = await apiApp.fetch(new Request(`http://example.com${path}`, init), env, ctx);
    await waitOnExecutionContext(ctx);
    return res;
  }

  function captureRevocations() {
    const revoked: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : (input as Request).url;
      if (url === 'https://oauth2.googleapis.com/revoke') {
        revoked.push(new URLSearchParams(String(init?.body)).get('token')!);
        return new Response('', { status: 200 });
      }
      throw new Error(`Unexpected fetch in test: ${url}`);
    }) as typeof fetch;
    return revoked;
  }

  it('revokes at the provider when a login method is removed', async () => {
    await send('/users/api/me', {}); // first request: the keep policy applies, the tokens below stay
    const { subject, cookie } = await userWithTwoLogins();
    const revoked = captureRevocations();
    const res = await send('/users/api/me/credentials', {
      method: 'DELETE',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'google', subject_id: subject }),
    });
    expect(res.status).toBe(200);
    expect(revoked).toEqual(['RT-r', 'AT-r']);
    expect(await credentialStub('google').get(subject)).toBeNull();
  });

  it('does not revoke the tokens of a login method that stays, when two removals race', async () => {
    await send('/users/api/me', {});
    for (let round = 0; round < 4; round++) {
      const { subject, cookie } = await userWithTwoLogins();
      const revoked = captureRevocations();
      const remove = (provider: string, subject_id: string) =>
        send('/users/api/me/credentials', {
          method: 'DELETE',
          headers: { Cookie: cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ provider, subject_id }),
        });
      // Alternate which request goes first, so both outcomes are exercised.
      const requests = [() => remove('google', subject), () => remove('twitch', `t-${subject}`)];
      if (round % 2) requests.reverse();
      const statuses = (await Promise.all(requests.map((r) => r()))).map((r) => r.status).sort();
      expect(statuses).toEqual([200, 400]); // one is refused: a login method must remain

      const googleStays = (await credentialStub('google').get(subject)) !== null;
      // Tokens are revoked exactly when their login method was removed.
      expect(revoked).toEqual(googleStays ? [] : ['RT-r', 'AT-r']);
    }
  });

  it('revokes at the provider when an admin deletes the user', async () => {
    const { id } = await userWithTwoLogins();
    await env.SYSTEM.get(env.SYSTEM.idFromName('global')).registerUser({ id: id.toString(), name: 'Listed user', provider: 'test' } as any);
    const admin = env.USER.idFromName('admin');
    const { sessionId } = await env.USER.get(admin).createSession();
    const adminCookie = `__Host-session_id=${await new CookieManager(SECRET).encrypt(`${sessionId}:${admin.toString()}`)}`;
    const revoked = captureRevocations();

    const res = await send(`/users/admin/api/users/${id.toString()}`, { method: 'DELETE', headers: { Cookie: adminCookie } });
    expect(res.status).toBe(200);
    expect(revoked).toEqual(['RT-r', 'AT-r']);
  });
});

describe('cookies from before the upgrade', () => {
  const api = () => createStartupAPI();
  const send = async (request: Request) => {
    const ctx = createExecutionContext();
    const res = await api().fetch(request, env, ctx);
    await waitOnExecutionContext(ctx);
    return res;
  };

  it('log nobody in, and the browser is told to delete them', async () => {
    const id = env.USER.newUniqueId();
    await env.USER.get(id).updateProfile({ name: 'Old cookie' });
    // Even for a session that exists: the old key is simply not accepted.
    const { sessionId } = await env.USER.get(id).createSession();
    const old = await legacyEncrypt(`${sessionId}:${id.toString()}`);

    const res = await send(
      new Request('http://example.com/users/api/me', { headers: { Cookie: `__Host-session_id=${old}; __Host-backup_session_id=${old}` } }),
    );
    expect(res.status).toBe(401);
    const cleared = res.headers.getSetCookie();
    expect(cleared.some((c) => c.startsWith('__Host-session_id=;') && c.includes('Max-Age=0'))).toBe(true);
    expect(cleared.some((c) => c.startsWith('__Host-backup_session_id=;') && c.includes('Max-Age=0'))).toBe(true);
  });

  it('leave a valid cookie alone', async () => {
    const id = env.USER.newUniqueId();
    await env.USER.get(id).updateProfile({ name: 'Current' });
    const { sessionId } = await env.USER.get(id).createSession(undefined, 30 * 24 * 60 * 60 * 1000);
    const value = await new CookieManager(SECRET).encrypt(`${sessionId}:${id.toString()}`);
    const res = await send(new Request('http://example.com/users/api/me', { headers: { Cookie: `__Host-session_id=${value}` } }));
    expect(res.status).toBe(200);
    expect(res.headers.getSetCookie().filter((c) => c.includes('Max-Age=0'))).toEqual([]);
  });

  it('are replaced, not cleared, by a login in the same response', async () => {
    const { callback } = await googleLogin('g-old-cookie', {}, `__Host-session_id=${await legacyEncrypt('sid:doid')}`);
    const sessionCookies = callback.headers.getSetCookie().filter((c) => c.startsWith('__Host-session_id='));
    expect(sessionCookies).toHaveLength(1);
    expect(sessionCookies[0]).not.toContain('Max-Age=0');
    expect(sessionCookies[0].startsWith('__Host-session_id=;')).toBe(false);
  });
});

describe('session ids at rest', () => {
  it('stores only a hash of the session id', async () => {
    const id = env.USER.newUniqueId();
    const { sessionId } = await env.USER.get(id).createSession();
    const ids = await runInDurableObject(env.USER.get(id), async (_i: UserDO, state) =>
      Array.from(state.storage.sql.exec('SELECT id FROM sessions'), (r: any) => r.id),
    );
    expect(ids).toEqual([await sha256Hex(sessionId)]);
    expect((await env.USER.get(id).validateSession(sessionId)).valid).toBe(true);
  });

  it('ends sessions created before the change when the object starts', async () => {
    const id = env.USER.newUniqueId();
    const stub = env.USER.get(id);
    await stub.updateProfile({ name: 'Legacy' });
    const { sessionId: current } = await stub.createSession();
    const legacyId = crypto.randomUUID();
    const ids = await runInDurableObject(stub, async (instance: UserDO, state) => {
      state.storage.sql.exec(
        'INSERT INTO sessions (id, created_at, expires_at) VALUES (?, ?, ?)',
        legacyId,
        Date.now(),
        Date.now() + 60_000,
      );
      // What the constructor runs before serving any request.
      instance.endLegacySessions();
      return Array.from(state.storage.sql.exec('SELECT id FROM sessions'), (r: any) => r.id);
    });
    // The plain-id row is gone; the hashed one stays.
    expect(ids).toEqual([await sha256Hex(current)]);
    expect((await stub.validateSession(legacyId)).valid).toBe(false);
    expect((await stub.validateSession(current)).valid).toBe(true);
  });

  it('never accepts a stored hash as a session id', async () => {
    // Someone who reads storage (and knows SESSION_SECRET) has the hashes, and can put one in a cookie.
    const id = env.USER.newUniqueId();
    const stub = env.USER.get(id);
    await stub.updateProfile({ name: 'Victim' });
    const { sessionId } = await stub.createSession();
    const stored = await sha256Hex(sessionId);

    expect((await stub.validateSession(stored)).valid).toBe(false);
    await stub.deleteSession(stored);
    // The real session is untouched: not taken over, not moved, not deleted.
    expect((await stub.validateSession(sessionId)).valid).toBe(true);
    const ids = await runInDurableObject(stub, async (_i: UserDO, state) =>
      Array.from(state.storage.sql.exec('SELECT id FROM sessions'), (r: any) => r.id),
    );
    expect(ids).toEqual([stored]);
  });

  it("keeps only a hash of the admin's session in an impersonation session, and still returns to it", async () => {
    const admin = env.USER.idFromName('admin');
    const target = env.USER.newUniqueId();
    await env.USER.get(admin).updateProfile({ name: 'Admin' });
    await env.USER.get(target).updateProfile({ name: 'Target' });
    await env.SYSTEM.get(env.SYSTEM.idFromName('global')).registerUser({ id: target.toString(), name: 'Target', provider: 'test' } as any);
    const { sessionId: adminSession } = await env.USER.get(admin).createSession();
    const cm = new CookieManager(SECRET);
    const adminCookie = `__Host-session_id=${await cm.encrypt(`${adminSession}:${admin.toString()}`)}`;
    const api = createStartupAPI();
    const run = async (path: string, cookie: string, body?: unknown) => {
      const ctx = createExecutionContext();
      const res = await api.fetch(
        new Request(`http://example.com${path}`, {
          method: 'POST',
          headers: { Cookie: cookie, 'Content-Type': 'application/json', Origin: 'http://example.com' },
          body: body ? JSON.stringify(body) : undefined,
          redirect: 'manual',
        }),
        env,
        ctx,
      );
      await waitOnExecutionContext(ctx);
      return res;
    };

    const started = await run('/users/admin/api/impersonate', adminCookie, { user_id: target.toString() });
    expect(started.status).toBe(200);
    const stored = await runInDurableObject(env.USER.get(target), async (_i: UserDO, state) =>
      JSON.stringify(Array.from(state.storage.sql.exec('SELECT id, meta FROM sessions'))),
    );
    expect(stored).not.toContain(adminSession);
    expect(stored).toContain(await sha256Hex(adminSession));

    const cookies = started.headers
      .getSetCookie()
      .map((c) => c.split(';')[0])
      .join('; ');
    const stopped = await run('/users/api/stop-impersonation', cookies);
    const restored = stopped.headers.getSetCookie().find((c) => c.startsWith('__Host-session_id='));
    expect(await cm.decrypt(restored!.split(';')[0].slice('__Host-session_id='.length))).toBe(`${adminSession}:${admin.toString()}`);
  });
});
