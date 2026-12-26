import type { StartupAPIEnv } from '../StartupAPIEnv';
import { isEnvFlagTruthy, LOOPBACK_HOSTNAMES } from '../envFlag';
import { safeHtml } from '../safeHtml';
import { OAuthProvider } from './OAuthProvider';
import type { AuthContext, OAuthTokenResponse, UserProfile } from './OAuthProvider';

/**
 * Local development and automated tests only: log in as a made-up test user, without an account at a
 * real provider, so pages can be tried end to end (by a person or by Playwright) with several users.
 *
 * It is a login bypass, so it works only when both hold:
 * - `INSECURE_TEST_LOGIN` is set, and
 * - the worker is reached over plain `http://` on this machine (localhost, 127.0.0.1, [::1]).
 * A deployed worker is reached over https on its own hostname, so it never offers this provider, even
 * with the flag set by mistake.
 *
 * Apart from where the identity comes from, it is an ordinary login: it starts only with a POST from
 * our own page, binds `state` to the browser in the flow cookie, and finishes through `finishLogin`
 * like every other provider. The "provider" is the worker itself: the start redirects straight to the
 * callback with the chosen name as the code.
 */

/** A test user's name: what the start form accepts and what becomes the login's subject id. */
const TEST_USER_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** Whether a URL is plain http on this machine. */
function isLoopbackHttp(url: URL): boolean {
  return url.protocol === 'http:' && LOOPBACK_HOSTNAMES.includes(url.hostname);
}

/** Whether test logins are on for a worker reached at `origin`: the flag is set and it is plain http to this machine. */
export function isTestLoginEnabled(env: Pick<StartupAPIEnv, 'INSECURE_TEST_LOGIN'>, origin: string | URL): boolean {
  if (!isEnvFlagTruthy(env.INSECURE_TEST_LOGIN)) return false;
  try {
    return isLoopbackHttp(new URL(origin));
  } catch {
    return false;
  }
}

export class TestLoginProvider extends OAuthProvider {
  /** The name from the start form, used to build the callback URL. */
  private pendingName = '';

  static create(env: StartupAPIEnv, redirectBase: string): TestLoginProvider | null {
    if (!isTestLoginEnabled(env, redirectBase)) return null;
    return new TestLoginProvider('', '', redirectBase + '/test/callback', 'test');
  }

  getIcon(): string {
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">
      <circle cx="12" cy="12" r="11" fill="#6b7280" stroke="white" stroke-width="1"/>
      <path d="M9 6h6v2h-2v4.5l3.5 5.5h-9L11 12.5V8H9z" fill="white"/>
    </svg>`;
  }

  /** The start page: a form for the test user's name. Only its POST starts a login. */
  renderStartPage(ctx: AuthContext): Response {
    return this.renderNameForm(ctx);
  }

  async authorize(ctx: AuthContext): Promise<Response> {
    // The provider is only created for a loopback origin; check the request itself as well.
    if (!isLoopbackHttp(ctx.url)) return new Response('Not Found', { status: 404 });
    const name = (ctx.params.get('name') ?? '').trim().toLowerCase();
    if (!TEST_USER_NAME.test(name)) {
      return this.renderNameForm(ctx, 'Use 1–32 lowercase letters, digits, "-" or "_", starting with a letter or digit.');
    }
    console.warn(`[test-login] INSECURE_TEST_LOGIN is on: logging in as test user "${name}"`);
    this.pendingName = name;
    return super.authorize(ctx);
  }

  async exchange(ctx: AuthContext) {
    if (!isLoopbackHttp(ctx.url)) {
      const err = new Error('Not Found') as Error & { status: number };
      err.status = 404;
      throw err;
    }
    return super.exchange(ctx);
  }

  /** "Redirect to the provider": straight to our own callback, with the name as the code. */
  getAuthUrl(state: string): string {
    const params = new URLSearchParams({ code: this.pendingName, state });
    return `${this.redirectUri}?${params.toString()}`;
  }

  async getToken(code: string): Promise<OAuthTokenResponse> {
    if (!TEST_USER_NAME.test(code)) throw new Error('Not a test user name');
    return { access_token: code, token_type: 'test' };
  }

  async getUserProfile(name: string): Promise<UserProfile> {
    // No email: an address, even an unverified one, could be taken for a real person's.
    return { id: name, name: `Test ${name.charAt(0).toUpperCase()}${name.slice(1)}` };
  }

  private renderNameForm(ctx: AuthContext, error?: string): Response {
    const returnUrl = ctx.params.get('return_url');
    const page = safeHtml`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Test login</title>
<link rel="stylesheet" href="${ctx.usersPath}style.css" />
<style>
  body { margin: 0; padding: 1rem; box-sizing: border-box; min-height: 100vh; display: flex; align-items: center; justify-content: center; background: var(--bg); color: var(--text); }
  .auth-card { background: var(--surface); border: 1px solid var(--border); padding: 2rem; border-radius: 12px; width: 360px; max-width: 100%; box-sizing: border-box; }
  .auth-card h1 { font-size: 1.15rem; margin: 0 0 0.5rem; }
  .auth-card p { font-size: 0.85rem; color: var(--text-secondary); margin: 0 0 1rem; line-height: 1.45; }
  .auth-card .error { color: var(--danger); }
  .auth-card input { width: 100%; box-sizing: border-box; padding: 0.5rem; margin: 0 0 0.75rem; }
</style>
</head>
<body>
  <form class="auth-card" method="POST" action="${ctx.authPath}/test?start">
    <h1>Test login</h1>
    <p>Local development only (<code>INSECURE_TEST_LOGIN</code>). Logs in as a made-up user with this name.</p>
    ${ctx.viewerName !== null ? safeHtml`<p>You are logged in${ctx.viewerName ? safeHtml` as ${ctx.viewerName}` : ''}: continuing adds this test login to your account.</p>` : ''}
    ${error ? safeHtml`<p class="error" role="alert">${error}</p>` : ''}
    <label for="name">Test user name</label>
    <input id="name" name="name" required autocomplete="off" pattern="[a-z0-9][a-z0-9_\\-]{0,31}" placeholder="alice" />
    ${returnUrl ? safeHtml`<input type="hidden" name="return_url" value="${returnUrl}" />` : ''}
    <button type="submit">Log in</button>
  </form>
</body>
</html>`;
    return new Response(String(page), {
      status: error ? 400 : 200,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; style-src 'self' 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
      },
    });
  }
}
