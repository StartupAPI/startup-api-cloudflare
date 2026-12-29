import { StartupAPIEnv } from '../StartupAPIEnv';
import { CookieManager } from '../CookieManager';
import { isAtprotoEnabled } from '../auth/AtprotoProvider';
import { isTestLoginEnabled } from '../auth/TestLoginProvider';
import type { ProviderConfigs } from '../auth/providers';

/**
 * The configured login providers. With `requestUrl`, also the local test login when it is on for that URL.
 * `enabled: false` in a provider's options turns it off, whatever the environment holds. This must agree
 * with each provider's `create()`: a provider listed here and not created would show a button that fails.
 */
export function getActiveProviders(env: StartupAPIEnv, providerConfigs: ProviderConfigs = {}, requestUrl?: URL): string[] {
  const providers: string[] = [];
  if (providerConfigs.google?.enabled !== false && env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET) {
    providers.push('google');
  }
  if (providerConfigs.twitch?.enabled !== false && env.TWITCH_CLIENT_ID && env.TWITCH_CLIENT_SECRET) {
    providers.push('twitch');
  }
  if (providerConfigs.patreon?.enabled !== false && env.PATREON_CLIENT_ID && env.PATREON_CLIENT_SECRET) {
    providers.push('patreon');
  }
  // atproto has no env credentials; it is enabled via factory config or the ATPROTO_ENABLED env flag.
  if (isAtprotoEnabled(providerConfigs.atproto, env)) {
    providers.push('atproto');
  }
  if (requestUrl && isTestLoginEnabled(env, requestUrl)) {
    providers.push('test');
  }
  return providers;
}

export function isAdmin(user: any, env: StartupAPIEnv): boolean {
  if (!env.ADMIN_IDS) return false;
  // Impersonation shows the app as the user sees it and never grants admin rights, even when the
  // impersonated user is an admin: the impersonator's own rights are checked on their own session.
  if (user?.impersonator) return false;
  const adminIds = env.ADMIN_IDS.split(',')
    .map((e) => e.trim())
    .filter(Boolean);

  const userId = user.id;

  return (
    adminIds.includes(userId) ||
    (env.ENVIRONMENT === 'test' &&
      adminIds.some((id) => {
        try {
          return userId === env.USER.idFromName(id).toString();
        } catch (_e) {
          return false;
        }
      }))
  );
}

import { parseCookies } from '../cookies';
export { parseCookies };

/**
 * The session cookie. `__Host-` makes the browser accept it only from this exact host, over https,
 * with `Path=/` and no `Domain`, so a sibling subdomain can't set or overwrite it.
 */
export const SESSION_COOKIE = '__Host-session_id';

/** Cookie names used before the `__Host-` prefix. Never read; cleared when a browser still sends them. */
export const LEGACY_SESSION_COOKIES = ['session_id', 'backup_session_id'] as const;

/** `Set-Cookie` value that removes a cookie set with `Path=/`. */
export function clearCookie(name: string): string {
  return `${name}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

/** `Set-Cookie` value that removes the session cookie. */
export const CLEAR_SESSION_COOKIE = clearCookie(SESSION_COOKIE);

/**
 * Build the `Set-Cookie` string for the encrypted session cookie. A positive `ttlSeconds` makes it a
 * persistent cookie (survives browser restarts); pass 0 via the clear paths to expire it.
 */
export function sessionSetCookie(value: string, ttlSeconds: number): string {
  return `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${ttlSeconds}`;
}

/** Name of the cookie holding the admin's own session while they impersonate someone. */
export const BACKUP_SESSION_COOKIE = '__Host-backup_session_id';

/** Lifetime of an impersonation session (and its cookies). Not renewed by activity. */
export const IMPERSONATION_TTL_MS = 60 * 60 * 1000;

/** `Set-Cookie` value that removes the impersonation backup cookie. */
export const CLEAR_BACKUP_SESSION_COOKIE = clearCookie(BACKUP_SESSION_COOKIE);

/**
 * Whether the admin behind an impersonation session is still an admin with a live session of their own.
 * Fails closed: a missing hash, an unknown user or an error all mean no.
 */
async function derivedSessionHolds(
  env: StartupAPIEnv,
  impersonatorId: string,
  impersonatorSessionHash: string | undefined,
): Promise<boolean> {
  if (!impersonatorSessionHash || !isAdmin({ id: impersonatorId }, env)) return false;
  try {
    const impersonatorStub = env.USER.get(env.USER.idFromString(impersonatorId));
    return await impersonatorStub.hasLiveSessionWithHash(impersonatorSessionHash);
  } catch (_e) {
    return false;
  }
}

/**
 * The sessions this browser holds: the one in the session cookie and, while impersonating, the admin's
 * own in the backup cookie. Read from the cookies alone, valid or not, for the places that end them
 * (logout, a login that replaces them).
 */
export async function sessionsInCookies(request: Request, cookieManager: CookieManager): Promise<{ sessionId: string; userId: string }[]> {
  const cookies = parseCookies(request.headers.get('Cookie') || '');
  const sessions: { sessionId: string; userId: string }[] = [];
  for (const name of [SESSION_COOKIE, BACKUP_SESSION_COOKIE]) {
    const encrypted = cookies[name];
    if (!encrypted) continue;
    const value = await cookieManager.decrypt(encrypted);
    if (!value || !value.includes(':')) continue;
    const [sessionId, userId] = value.split(':');
    sessions.push({ sessionId, userId });
  }
  return sessions;
}

/**
 * End the given sessions on the server. Returns false when any could not be ended: each is tried
 * twice, and an id that names no user counts as ended (there is nothing to end).
 */
export async function endSessions(env: StartupAPIEnv, sessions: { sessionId: string; userId: string }[]): Promise<boolean> {
  let allEnded = true;
  for (const { sessionId, userId } of sessions) {
    let id: DurableObjectId;
    try {
      id = env.USER.idFromString(userId);
    } catch (_e) {
      continue;
    }
    let ended = false;
    for (let attempt = 0; attempt < 2 && !ended; attempt++) {
      try {
        await env.USER.get(id).deleteSession(sessionId);
        ended = true;
      } catch (e) {
        console.error('[session] Ending a session failed', e instanceof Error ? e.message : 'unknown error');
      }
    }
    if (!ended) allEnded = false;
  }
  return allEnded;
}

export async function getUserFromSession(request: Request, env: StartupAPIEnv, cookieManager: CookieManager, ttlMs?: number): Promise<any> {
  const cookieHeader = request.headers.get('Cookie');
  if (!cookieHeader) return null;

  const cookies = parseCookies(cookieHeader);
  const sessionCookieEncrypted = cookies[SESSION_COOKIE];
  if (!sessionCookieEncrypted) return null;

  const sessionCookie = await cookieManager.decrypt(sessionCookieEncrypted);
  if (!sessionCookie || !sessionCookie.includes(':')) return null;

  const [sessionId, doId] = sessionCookie.split(':');
  try {
    const id = env.USER.idFromString(doId);
    const userStub = env.USER.get(id);
    const result = await userStub.validateSession(sessionId, ttlMs);
    if (result.valid) {
      const user: any = { id: doId, sessionId, profile: result.profile, credential: result.credential };
      if (result.impersonator) {
        // An impersonation session is derived from the admin's own session, so it holds only while that
        // session and the admin's rights still do. Checked on every request: ending the admin's session
        // (logout, a removed login method, deletion) or removing them from ADMIN_IDS ends it too.
        if (!(await derivedSessionHolds(env, result.impersonator, result.impersonatorSessionHash))) {
          await userStub.deleteSession(sessionId);
          return null;
        }
        user.impersonator = result.impersonator;
        user.impersonatorSessionHash = result.impersonatorSessionHash;
      }
      // If the DO extended the session, surface enough to re-issue the persistent cookie on the response.
      if (result.renewedExpiresAt && ttlMs) {
        user.renew = { encryptedValue: sessionCookieEncrypted, ttlMs };
      }
      return user;
    }
  } catch (_e) {
    // ignore
  }
  return null;
}

/**
 * Re-issue the `session_id` cookie with a fresh `Max-Age` when the DO extended the session (sliding
 * renewal). The encrypted value is unchanged — only the cookie's lifetime is refreshed. Mirrors the
 * response-cloning shape of `checkAndClearStaleSession`.
 */
export function applySessionRenewal(response: Response, renew: { encryptedValue: string; ttlMs: number } | undefined): Response {
  if (!renew) return response;
  const headers = new Headers(response.headers);
  headers.append('Set-Cookie', sessionSetCookie(renew.encryptedValue, Math.floor(renew.ttlMs / 1000)));
  if (response.status === 301 || response.status === 302) {
    return new Response(null, { status: response.status, headers });
  }
  return new Response(response.body, { status: response.status, headers });
}

export async function checkAndClearStaleSession(
  request: Request,
  env: StartupAPIEnv,
  cookieManager: CookieManager,
  originalResponse: Response,
): Promise<Response> {
  const cookieHeader = request.headers.get('Cookie');
  if (!cookieHeader) return originalResponse;

  const cookies = parseCookies(cookieHeader);
  const sessionCookieEncrypted = cookies[SESSION_COOKIE];
  if (!sessionCookieEncrypted) return originalResponse;

  const sessionCookie = await cookieManager.decrypt(sessionCookieEncrypted);
  if (!sessionCookie || !sessionCookie.includes(':')) return originalResponse;

  const [sessionId, doId] = sessionCookie.split(':');
  try {
    const id = env.USER.idFromString(doId);
    const userStub = env.USER.get(id);

    // If we are here, it means getUserFromSession already returned null.
    // We want to know IF it's because the user was deleted.
    if (!(await userStub.exists())) {
      // User was deleted! Clear session in DO and remove cookie.
      await userStub.deleteSession(sessionId);

      const headers = new Headers(originalResponse.headers);
      headers.set('Set-Cookie', sessionSetCookie('', 0));

      // If it was a redirect, we just update the headers
      if (originalResponse.status === 301 || originalResponse.status === 302) {
        return new Response(null, {
          status: originalResponse.status,
          headers,
        });
      }

      // Otherwise return new response with same body/status but updated headers
      return new Response(originalResponse.body, {
        status: originalResponse.status,
        headers,
      });
    }
  } catch (_e) {
    // ignore
  }

  return originalResponse;
}
