import { escape as escapeHtml } from 'he';

import type { StartupAPIEnv } from '../StartupAPIEnv';
import type { CookieManager } from '../CookieManager';
import { handleLogout } from './auth';
import { getUserFromSession } from './utils';

/** Where to send the user after logging out (or cancelling): `return_url` if it's same-origin, else `/`. */
function safeReturnUrl(env: StartupAPIEnv, url: URL): string {
  const returnUrl = url.searchParams.get('return_url');
  if (!returnUrl) return '/';
  const origin = env.AUTH_ORIGIN ? new URL(env.AUTH_ORIGIN).origin : url.origin;
  try {
    const parsed = new URL(returnUrl, origin);
    return parsed.origin === origin ? parsed.toString() : '/';
  } catch {
    return '/';
  }
}

/**
 * `/logout`. Logging out changes state, so it only happens on POST, which the framework's CSRF check
 * covers. A GET (an old bookmark, a middle-clicked menu link, a page without JavaScript) shows a
 * confirmation page whose button sends that POST, so other sites, sibling subdomains and link
 * prefetchers can't log anyone out by loading the URL.
 */
export async function handleLogoutRoute(
  request: Request,
  env: StartupAPIEnv,
  url: URL,
  usersPath: string,
  cookieManager: CookieManager,
): Promise<Response> {
  if (request.method === 'POST') {
    return handleLogout(request, env, url, usersPath, cookieManager);
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'GET, POST' } });
  }

  const back = safeReturnUrl(env, url);
  // Nobody to log out: just go back.
  if (!(await getUserFromSession(request, env, cookieManager))) {
    return new Response(null, { status: 302, headers: { Location: back, 'Cache-Control': 'no-store' } });
  }

  const action = `${url.pathname}${url.search}`;
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Log out?</title>
<link rel="stylesheet" href="${escapeHtml(usersPath)}style.css" />
<style>
  body { margin: 0; padding: 1rem; box-sizing: border-box; min-height: 100vh; display: flex; align-items: center; justify-content: center; background: var(--bg); color: var(--text); }
  .card { background: var(--surface); border: 1px solid var(--border); padding: 2rem; border-radius: 12px; box-shadow: 0 8px 30px rgba(0,0,0,0.08); width: 320px; max-width: 100%; box-sizing: border-box; }
  .card h1 { font-size: 1.15rem; margin: 0 0 1.25rem; }
  .card button { width: 100%; padding: 0.65rem; border: 1px solid transparent; border-radius: 8px; box-sizing: border-box; background: #4a8ad4; color: #fff; font: inherit; font-size: 0.95rem; line-height: 1.2; cursor: pointer; }
  .card p { margin: 0.6rem 0 0; }
  /* Cancel: a quiet secondary button the same size as Log out, never the browser's link colours. */
  .card a, .card a:visited { display: block; padding: 0.65rem; border: 1px solid var(--border); border-radius: 8px; box-sizing: border-box; color: var(--text-secondary); font-size: 0.95rem; line-height: 1.2; text-align: center; text-decoration: none; }
  .card a:hover, .card a:focus-visible { background: var(--hover-bg); }
</style>
</head>
<body>
  <main class="card">
    <h1>Log out?</h1>
    <form method="POST" action="${escapeHtml(action)}"><button type="submit" autofocus>Log out</button></form>
    <p><a href="${escapeHtml(back)}">Cancel</a></p>
  </main>
</body>
</html>`;
  return new Response(request.method === 'HEAD' ? null : html, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      // No scripts; the button can't be framed (clickjacking); never cached.
      'Content-Security-Policy':
        "default-src 'none'; style-src 'self' 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
      'Cache-Control': 'no-store',
    },
  });
}
