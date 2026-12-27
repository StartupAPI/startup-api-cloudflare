import { StartupAPIEnv } from '../StartupAPIEnv';
import { CookieManager } from '../CookieManager';
import { CLEAR_BACKUP_SESSION_COOKIE, CLEAR_SESSION_COOKIE, endSessions, sessionsInCookies } from './utils';
import { safeHtml } from '../safeHtml';

export async function handleLogout(
  request: Request,
  env: StartupAPIEnv,
  url: URL,
  usersPath: string,
  cookieManager: CookieManager,
): Promise<Response> {
  // End the current session and, when impersonating, the admin session saved in the backup cookie too:
  // logging out must not leave a way back into the admin account on this browser.
  const ended = await endSessions(env, await sessionsInCookies(request, cookieManager));

  const headers = new Headers();
  headers.set('Set-Cookie', CLEAR_SESSION_COOKIE);
  headers.append('Set-Cookie', CLEAR_BACKUP_SESSION_COOKIE);

  // The cookies are cleared either way, so this browser is logged out. But a session that could not be
  // ended on the server still works for anyone holding a copy of its cookie, so say so instead of
  // reporting a clean logout.
  if (!ended) {
    headers.set('Content-Type', 'text/html; charset=utf-8');
    headers.set('Cache-Control', 'no-store');
    headers.set('Content-Security-Policy', "default-src 'none'; style-src 'self'; base-uri 'none'; frame-ancestors 'none'");
    headers.set('X-Content-Type-Options', 'nosniff');
    const page = safeHtml`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Log out did not complete</title>
<link rel="stylesheet" href="${usersPath}style.css" />
</head>
<body>
  <main>
    <h1>Log out did not complete</h1>
    <p>This browser is logged out, but the session could not be ended on the server. If the session was only ever used in this browser, there is nothing more to do: it expires on its own.</p>
    <p>If someone else may have a copy of it, <a href="${usersPath}">log in again</a> and log out once more.</p>
  </main>
</body>
</html>`;
    return new Response(String(page), { status: 500, headers });
  }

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
