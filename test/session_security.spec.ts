import { env, SELF, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { createStartupAPI } from '../src/createStartupAPI';
import { CookieManager } from '../src/CookieManager';
import { IMPERSONATION_TTL_MS, getUserFromSession, isAdmin } from '../src/handlers/utils';
import { sha256Hex } from '../src/crypto/keys';
import { cookieValue as flowCookieValue, startRequest, stateCookieName } from './helpers/authFlow';

const cm = new CookieManager('dev-secret');
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

const cookieValue = (setCookies: string[], name: string) => setCookies.find((c) => c.startsWith(`${name}=`))?.split(';')[0];

async function sessionFor(id: DurableObjectId, meta?: Record<string, unknown>, ttlMs?: number) {
  const { sessionId } = await env.USER.get(id).createSession(meta, ttlMs);
  return { sessionId, value: await cm.encrypt(`${sessionId}:${id.toString()}`) };
}

async function isValid(id: DurableObjectId, sessionId: string) {
  return (await env.USER.get(id).validateSession(sessionId)).valid;
}

/** The test env treats `idFromName('admin')` as a system admin. */
const adminId = () => env.USER.idFromName('admin');

async function impersonate(adminCookie: string, target: string): Promise<Response> {
  // Only a listed user can be impersonated.
  if (/^[0-9a-f]{64}$/.test(target) && !(await env.SYSTEM.get(env.SYSTEM.idFromName('global')).getUsersByIds([target])).length) {
    await env.SYSTEM.get(env.SYSTEM.idFromName('global')).registerUser({ id: target, name: 'Target', provider: 'test' } as any);
  }
  return SELF.fetch('http://example.com/users/admin/api/impersonate', {
    method: 'POST',
    headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ user_id: target }),
  });
}

/** Run a Google login for `subject` with the given browser cookies; returns the callback response. */
async function googleLogin(subject: string, cookies = ''): Promise<Response> {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : (input as Request).url;
    if (url === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: `t-${subject}`, expires_in: 3600 });
    if (url === 'https://www.googleapis.com/oauth2/v2/userinfo') return Response.json({ id: subject, name: subject });
    throw new Error(`Unexpected fetch in test: ${url}`);
  }) as typeof fetch;
  const api = createStartupAPI();
  const run = async (req: Request) => {
    const ctx = createExecutionContext();
    const res = await api.fetch(req, env, ctx);
    await waitOnExecutionContext(ctx);
    return res;
  };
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

async function linkedUser(subject: string): Promise<string | undefined> {
  return (await env.CREDENTIAL.get(env.CREDENTIAL.idFromName('google')).get(subject))?.user_id;
}

describe('linking a new login to the current user', () => {
  it('links when the session is valid', async () => {
    const id = env.USER.newUniqueId();
    await env.USER.get(id).updateProfile({ name: 'Owner' });
    const { value } = await sessionFor(id);

    const res = await googleLogin('link-valid', `__Host-session_id=${value}`);
    expect(res.status).toBe(302);
    expect(await linkedUser('link-valid')).toBe(id.toString());
  });

  it('does not link to a user whose session cookie was logged out', async () => {
    const id = env.USER.newUniqueId();
    await env.USER.get(id).updateProfile({ name: 'Victim' });
    const { sessionId, value } = await sessionFor(id);
    await env.USER.get(id).deleteSession(sessionId); // logged out; the cookie value was stolen earlier

    const res = await googleLogin('link-stale', `__Host-session_id=${value}`);
    expect(res.status).toBe(302);
    const owner = await linkedUser('link-stale');
    expect(owner).toBeDefined();
    expect(owner).not.toBe(id.toString());
  });

  it('refuses to link while impersonating', async () => {
    const target = env.USER.newUniqueId();
    await env.USER.get(target).updateProfile({ name: 'Target' });
    const admin = await sessionFor(adminId());
    const { value } = await sessionFor(target, {
      provider: 'admin-impersonation',
      impersonator: adminId().toString(),
      impersonator_session_hash: await sha256Hex(admin.sessionId),
    });

    const res = await googleLogin('link-imp', `__Host-session_id=${value}`);
    expect(res.status).toBe(400);
    expect(await linkedUser('link-imp')).toBeUndefined();
  });

  it('clears an impersonation backup cookie on any login', async () => {
    const res = await googleLogin('login-clears-backup', `__Host-backup_session_id=whatever`);
    expect(res.headers.getSetCookie().some((c) => c.startsWith('__Host-backup_session_id=;') && c.includes('Max-Age=0'))).toBe(true);
  });
});

describe('impersonation', () => {
  async function startImpersonation() {
    const admin = await sessionFor(adminId());
    const target = env.USER.newUniqueId();
    await env.USER.get(target).updateProfile({ name: 'Target' });
    const res = await impersonate(`__Host-session_id=${admin.value}`, target.toString());
    expect(res.status).toBe(200);
    const setCookies = res.headers.getSetCookie();
    const impCookie = cookieValue(setCookies, '__Host-session_id')!;
    const backupCookie = cookieValue(setCookies, '__Host-backup_session_id')!;
    const impSessionId = (await cm.decrypt(impCookie.split('=')[1]))!.split(':')[0];
    return { admin, target, setCookies, impCookie, backupCookie, impSessionId };
  }

  it('uses a short, non-renewing session and short-lived cookies', async () => {
    const { target, setCookies, impSessionId } = await startImpersonation();
    const maxAge = `Max-Age=${IMPERSONATION_TTL_MS / 1000}`;
    expect(setCookies.find((c) => c.startsWith('__Host-session_id='))).toContain(maxAge);
    expect(setCookies.find((c) => c.startsWith('__Host-backup_session_id='))).toContain(maxAge);

    // Even with a long sliding TTL requested, the impersonation session is never extended.
    const result = await env.USER.get(target).validateSession(impSessionId, 30 * 24 * 60 * 60 * 1000);
    expect(result.valid).toBe(true);
    expect(result.renewedExpiresAt).toBeUndefined();
    expect(result.impersonator).toBe(adminId().toString());
  });

  it('reports impersonation from the session, not from the presence of a cookie', async () => {
    const id = env.USER.newUniqueId();
    await env.USER.get(id).updateProfile({ name: 'Plain' });
    const { value } = await sessionFor(id);
    const me = await SELF.fetch('http://example.com/users/api/me', {
      headers: { Cookie: `__Host-session_id=${value}; __Host-backup_session_id=x` },
    });
    expect(((await me.json()) as any).is_impersonated).toBe(false);
  });

  it('logout ends both the impersonation and the saved admin session', async () => {
    const { admin, target, impCookie, backupCookie, impSessionId } = await startImpersonation();

    const res = await SELF.fetch('http://example.com/users/logout', {
      method: 'POST', // logging out is a POST (GET only shows a confirmation page)
      headers: { Cookie: `${impCookie}; ${backupCookie}` },
      redirect: 'manual',
    });
    expect(res.headers.getSetCookie().some((c) => c.startsWith('__Host-backup_session_id=;') && c.includes('Max-Age=0'))).toBe(true);
    expect(await isValid(target, impSessionId)).toBe(false);
    expect(await isValid(adminId(), admin.sessionId)).toBe(false);

    // The leftover backup cookie (e.g. in another tab) can no longer restore the admin.
    const stop = await SELF.fetch('http://example.com/users/api/stop-impersonation', { method: 'POST', headers: { Cookie: backupCookie } });
    expect(stop.status).toBe(400);
    expect(cookieValue(stop.headers.getSetCookie(), '__Host-session_id') ?? '__Host-session_id=').toBe('__Host-session_id=');
  });

  it('stop-impersonation refuses a backup cookie when the current session is not an impersonation', async () => {
    const { backupCookie } = await startImpersonation();
    const other = env.USER.newUniqueId();
    await env.USER.get(other).updateProfile({ name: 'Someone' });
    const { value } = await sessionFor(other);

    const stop = await SELF.fetch('http://example.com/users/api/stop-impersonation', {
      method: 'POST',
      headers: { Cookie: `__Host-session_id=${value}; ${backupCookie}` },
    });
    expect(stop.status).toBe(400);
    expect(stop.headers.getSetCookie().some((c) => c.startsWith('__Host-session_id=') && !c.startsWith('__Host-session_id=;'))).toBe(false);
  });

  it('stop-impersonation only returns to the admin session that started it', async () => {
    const { target, impCookie, impSessionId } = await startImpersonation();
    const otherAdminSession = await sessionFor(adminId());

    const stop = await SELF.fetch('http://example.com/users/api/stop-impersonation', {
      method: 'POST',
      headers: { Cookie: `${impCookie}; __Host-backup_session_id=${otherAdminSession.value}` },
    });
    expect(stop.status).toBe(401);
    expect(await isValid(target, impSessionId)).toBe(false);
  });

  it('stop-impersonation restores the admin and deletes the impersonation session', async () => {
    const { admin, target, impCookie, backupCookie, impSessionId } = await startImpersonation();

    const stop = await SELF.fetch('http://example.com/users/api/stop-impersonation', {
      method: 'POST',
      headers: { Cookie: `${impCookie}; ${backupCookie}` },
    });
    expect(stop.status).toBe(200);
    const restored = cookieValue(stop.headers.getSetCookie(), '__Host-session_id')!;
    expect(await cm.decrypt(restored.split('=')[1])).toBe(`${admin.sessionId}:${adminId().toString()}`);
    expect(await isValid(target, impSessionId)).toBe(false);
  });

  it('refuses nested impersonation', async () => {
    // An admin account reached through an impersonation session has no admin rights, so it can't
    // start another one.
    const admin = await sessionFor(adminId());
    const { value } = await sessionFor(adminId(), {
      provider: 'admin-impersonation',
      impersonator: adminId().toString(),
      impersonator_session_hash: await sha256Hex(admin.sessionId),
    });
    const res = await impersonate(`__Host-session_id=${value}`, env.USER.newUniqueId().toString());
    expect(res.status).toBe(403);
  });

  const me = (cookie: string) => SELF.fetch('http://example.com/users/api/me', { headers: { Cookie: cookie } });

  it('works while the admin session behind it is live', async () => {
    const { impCookie } = await startImpersonation();
    expect((await me(impCookie)).status).toBe(200);
  });

  it('ends when the admin logs out', async () => {
    const { admin, target, impCookie, impSessionId } = await startImpersonation();
    await env.USER.get(adminId()).deleteSession(admin.sessionId);
    expect((await me(impCookie)).status).toBe(401);
    // The dead impersonation session is deleted, not just refused.
    expect(await isValid(target, impSessionId)).toBe(false);
  });

  it('ends when the admin session expires', async () => {
    const admin = await sessionFor(adminId(), undefined, 1);
    const target = env.USER.newUniqueId();
    const { value } = await sessionFor(target, {
      provider: 'admin-impersonation',
      impersonator: adminId().toString(),
      impersonator_session_hash: await sha256Hex(admin.sessionId),
    });
    await new Promise((r) => setTimeout(r, 5));
    expect((await me(`__Host-session_id=${value}`)).status).toBe(401);
  });

  it('ends when the admin user is deleted', async () => {
    const adminUser = env.USER.newUniqueId();
    const admin = await sessionFor(adminUser);
    const target = env.USER.newUniqueId();
    const { value } = await sessionFor(target, {
      provider: 'admin-impersonation',
      impersonator: adminUser.toString(),
      impersonator_session_hash: await sha256Hex(admin.sessionId),
    });
    const asAdmin = { ...env, ADMIN_IDS: adminUser.toString() };
    const request = new Request('http://example.com/', { headers: { Cookie: `__Host-session_id=${value}` } });
    expect(await getUserFromSession(request, asAdmin, cm)).not.toBeNull();
    await env.USER.get(adminUser).delete();
    expect(await getUserFromSession(request, asAdmin, cm)).toBeNull();
  });

  it('ends when the admin is removed from ADMIN_IDS', async () => {
    const { impCookie } = await startImpersonation();
    const request = new Request('http://example.com/', { headers: { Cookie: impCookie } });
    expect(await getUserFromSession(request, env, cm)).not.toBeNull();
    expect(await getUserFromSession(request, { ...env, ADMIN_IDS: 'someone-else' }, cm)).toBeNull();
  });

  it('refuses a session that claims an impersonator but records no admin session', async () => {
    const target = env.USER.newUniqueId();
    const { value } = await sessionFor(target, { provider: 'admin-impersonation', impersonator: adminId().toString() });
    expect((await me(`__Host-session_id=${value}`)).status).toBe(401);
  });

  it('never grants admin rights, even when the impersonated user is an admin', async () => {
    const admin = await sessionFor(adminId());
    const { value } = await sessionFor(adminId(), {
      provider: 'admin-impersonation',
      impersonator: adminId().toString(),
      impersonator_session_hash: await sha256Hex(admin.sessionId),
    });
    const request = new Request('http://example.com/', { headers: { Cookie: `__Host-session_id=${value}` } });
    const user = await getUserFromSession(request, env, cm);
    expect(user?.impersonator).toBeDefined();
    expect(isAdmin(user, env)).toBe(false);
    const res = await SELF.fetch('http://example.com/users/admin/api/users', { headers: { Cookie: `__Host-session_id=${value}` } });
    expect(res.status).toBe(403);
  });
});
