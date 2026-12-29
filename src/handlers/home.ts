import type { StartupAPIEnv } from '../StartupAPIEnv';
import type { CookieManager } from '../CookieManager';
import type { ProviderConfigs } from '../auth/providers';
import { ATMOSPHERE_MARK_PATH } from '../auth/atmosphereMark';
import { safeHtml, rawHtml, type SafeMarkup } from '../safeHtml';
import { sameOriginReturnUrl } from '../returnUrl';
import { getActiveProviders, getUserFromSession, isAdmin } from './utils';

/** `return_url` if it points at this site (the auth origin), otherwise null. */
function sameOriginReturn(env: StartupAPIEnv, url: URL): string | null {
  return sameOriginReturnUrl(url.searchParams.get('return_url'), env.AUTH_ORIGIN || url.origin);
}

const PROVIDERS: Record<string, { label: string; icon: SafeMarkup }> = {
  google: {
    label: 'Continue with Google',
    icon: rawHtml(`<svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z" fill="#4285F4"/>
      <path d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z" fill="#34A853"/>
      <path d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l3.66-2.84z" fill="#FBBC05"/>
      <path d="M12 5.38c1.62 0 3.06.56 4.21 1.66l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z" fill="#EA4335"/>
    </svg>`),
  },
  twitch: {
    label: 'Continue with Twitch',
    icon: rawHtml(
      `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M11.571 4.714h1.715v5.143H11.57zm4.715 0H18v5.143h-1.714zM6 0L1.714 4.286v15.428h5.143V24l4.286-4.286h3.428L22.286 12V0zm14.571 11.143l-3.428 3.428h-3.429l-3 3v-3H6.857V1.714h13.714z" fill="currentColor"/></svg>`,
    ),
  },
  patreon: {
    label: 'Continue with Patreon',
    icon: rawHtml(
      `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14.82 2.41c3.96 0 7.18 3.24 7.18 7.21 0 3.96-3.22 7.18-7.18 7.18-3.97 0-7.21-3.22-7.21-7.18 0-3.97 3.24-7.21 7.21-7.21M2 21.6h3.5V2.41H2V21.6z" fill="currentColor"/></svg>`,
    ),
  },
  test: {
    label: 'Test login (local development)',
    icon: rawHtml(
      `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 3h6v2h-2v5.5l5.5 8.5A1.5 1.5 0 0 1 17.2 21H6.8a1.5 1.5 0 0 1-1.3-2l5.5-8.5V5H9z" fill="currentColor"/></svg>`,
    ),
  },
  atproto: {
    label: 'Login with your Atmosphere account',
    icon: safeHtml`<svg viewBox="0 0 32 32" aria-hidden="true"><path fill-rule="evenodd" clip-rule="evenodd" d="${ATMOSPHERE_MARK_PATH}" fill="currentColor"/></svg>`,
  },
};

/**
 * `USERS_PATH` itself (e.g. `/users/`): the framework's own front door, so people can log in even when the
 * site's pages don't show the power strip yet. Modeled on the PHP StartupAPI's `index.php`:
 *
 * - logged out: a server-rendered "Log in" page with a button per configured provider (no scripts), each
 *   returning to `return_url` (same-origin only) or the site's home page;
 * - logged in: straight on to `return_url`, or to the admin dashboard (admins) or profile (everyone else);
 * - no providers configured yet: a short note on what to set up, in place of the PHP installer's checklist.
 */
export async function handleUsersHome(
  request: Request,
  env: StartupAPIEnv,
  url: URL,
  usersPath: string,
  cookieManager: CookieManager,
  providerConfigs: ProviderConfigs,
  registrationClosed = false,
): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'GET, HEAD' } });
  }

  const back = sameOriginReturn(env, url);
  const user = await getUserFromSession(request, env, cookieManager);
  if (user) {
    const next = back ?? (isAdmin(user, env) ? `${usersPath}admin/` : `${usersPath}profile`);
    return new Response(null, { status: 302, headers: { Location: next, 'Cache-Control': 'private, no-store' } });
  }

  const providers = getActiveProviders(env, providerConfigs, url);
  const returnTo = back ?? new URL('/', url).toString();
  const body = providers.length
    ? safeHtml`<h1>Log in</h1>
    <nav class="providers" aria-label="Log in with">
      ${providers
        .filter((p) => PROVIDERS[p])
        .map((p, i) =>
          // A form, not a link: a login starts only with a POST from our own page (see handleAuth).
          // atproto's start page is its handle form, and the test login's its name form; both post themselves.
          p === 'atproto' || p === 'test'
            ? safeHtml`${i > 0 ? '\n      ' : ''}<a class="auth-btn ${p}" href="${`${usersPath}auth/${p}?return_url=${encodeURIComponent(returnTo)}`}">${PROVIDERS[p].icon}<span>${PROVIDERS[p].label}</span></a>`
            : safeHtml`${i > 0 ? '\n      ' : ''}<form method="POST" action="${usersPath}auth/${p}"><input type="hidden" name="return_url" value="${returnTo}" /><button type="submit" class="auth-btn ${p}">${PROVIDERS[p].icon}<span>${PROVIDERS[p].label}</span></button></form>`,
        )}
    </nav>${
      registrationClosed
        ? safeHtml`
    <p class="closed-note">New sign-ups are closed for now. If you have an account, log in the way you did before.</p>`
        : ''
    }`
    : safeHtml`<h1>Setup needed</h1>
    <p>No login methods are configured yet. Set the client ID and secret for at least one provider
    (<code>GOOGLE_CLIENT_ID</code>/<code>GOOGLE_CLIENT_SECRET</code>, <code>TWITCH_…</code> or <code>PATREON_…</code>),
    or enable atproto, then reload this page. See the README's "Setting up OAuth" section.</p>`;

  const page = safeHtml`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${providers.length ? 'Log in' : 'Setup needed'}</title>
<link rel="stylesheet" href="${usersPath}style.css" />
<style>
  body { margin: 0; padding: 1rem; box-sizing: border-box; min-height: 100vh; display: flex; align-items: center; justify-content: center; background: var(--bg); color: var(--text); font-family: system-ui, -apple-system, sans-serif; }
  main { background: var(--surface); border: 1px solid var(--border); padding: 2rem; border-radius: 12px; box-shadow: 0 8px 30px rgba(0,0,0,0.08); width: 360px; max-width: 100%; box-sizing: border-box; }
  h1 { font-size: 1.25rem; margin: 0 0 1.25rem; }
  p { font-size: 0.9rem; line-height: 1.5; color: var(--text-secondary); margin: 0; }
  code { font-size: 0.85em; }
  .providers { display: flex; flex-direction: column; gap: 0.75rem; }
  .providers form { display: contents; }
  .closed-note { margin-top: 1.25rem; }
  .auth-btn { width: 100%; font: inherit; cursor: pointer; display: flex; align-items: center; justify-content: center; gap: 0.75rem; padding: 0.75rem 1rem; border: 1px solid var(--border); border-radius: 0.375rem; font-weight: 500; font-size: 0.95rem; text-decoration: none; color: var(--text); background: var(--surface); }
  .auth-btn:hover { background: var(--hover-bg); }
  .auth-btn:focus-visible { outline: 2px solid #4a8ad4; outline-offset: 2px; }
  .auth-btn svg { width: 1.5rem; height: 1.5rem; flex-shrink: 0; }
  .auth-btn.twitch { background: #9146ff; border-color: #9146ff; color: #fff; }
  .auth-btn.twitch:hover { background: #7d2ee6; }
  .auth-btn.patreon { background: #ff424d; border-color: #ff424d; color: #fff; }
  .auth-btn.patreon:hover { background: #e63a44; }
  .auth-btn.atproto { background: #4a8ad4; border-color: #4a8ad4; color: #fff; }
  .auth-btn.atproto:hover { background: #3d77ba; }
</style>
</head>
<body>
  <main>
    ${body}
  </main>
</body>
</html>`;

  return new Response(request.method === 'HEAD' ? null : String(page), {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy':
        // No form-action: it applies to the whole redirect chain, and a login form's POST redirects to the provider.
        "default-src 'none'; style-src 'self' 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
      // Differs per visitor (logged in → redirect) and carries the return_url.
      'Cache-Control': 'private, no-store',
    },
  });
}
