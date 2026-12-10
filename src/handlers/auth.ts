import { StartupAPIEnv } from '../StartupAPIEnv';
import { CookieManager } from '../CookieManager';
import { parseCookies, BACKUP_SESSION_COOKIE, CLEAR_BACKUP_SESSION_COOKIE } from './utils';

export async function handleLogout(
  request: Request,
  env: StartupAPIEnv,
  url: URL,
  usersPath: string,
  cookieManager: CookieManager,
): Promise<Response> {
  const cookies = parseCookies(request.headers.get('Cookie') || '');
  // End the current session and, when impersonating, the admin session saved in the backup cookie too:
  // logging out must not leave a way back into the admin account on this browser.
  for (const name of ['session_id', BACKUP_SESSION_COOKIE]) {
    const encrypted = cookies[name];
    if (!encrypted) continue;
    const sessionCookie = await cookieManager.decrypt(encrypted);
    if (sessionCookie && sessionCookie.includes(':')) {
      const [sessionId, doId] = sessionCookie.split(':');
      try {
        await env.USER.get(env.USER.idFromString(doId)).deleteSession(sessionId);
      } catch (_e) {
        console.error('Error deleting session:', _e);
        // Continue to clear cookies even if DO call fails
      }
    }
  }

  const headers = new Headers();
  headers.set('Set-Cookie', 'session_id=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0');
  headers.append('Set-Cookie', CLEAR_BACKUP_SESSION_COOKIE);

  let redirectUrl = '/';
  const returnUrl = url.searchParams.get('return_url');
  if (returnUrl) {
    const origin = env.AUTH_ORIGIN && env.AUTH_ORIGIN !== '' ? env.AUTH_ORIGIN : url.origin;
    try {
      const parsedReturn = new URL(returnUrl, origin);
      if (parsedReturn.origin === origin) {
        redirectUrl = parsedReturn.toString();
      }
    } catch (_e) {
      if (returnUrl.startsWith('/')) {
        redirectUrl = returnUrl;
      }
    }
  }

  headers.set('Location', redirectUrl);
  return new Response(null, { status: 302, headers });
}
