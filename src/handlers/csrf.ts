import type { StartupAPIEnv } from '../StartupAPIEnv';

/** Methods that can't change state, so they never need a cross-origin check. */
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Cross-site request forgery check for the framework's own state-changing routes (everything under
 * USERS_PATH with POST, PUT, PATCH or DELETE). The session cookie is `SameSite=Lax`, which stops
 * other *sites* from sending it on a POST, but not sibling subdomains (they are the same site), and not
 * every client honors it. This checks the request came from one of our own pages:
 *
 * - `Sec-Fetch-Site` (sent by all current browsers) must be `same-origin`; `none` (typed into the
 *   address bar, a bookmark) is allowed too, and `same-site` / `cross-site` are refused.
 * - Without it, an `Origin` header must be this worker's origin or `AUTH_ORIGIN`.
 * - With neither header the request didn't come from a browser page (curl, server-to-server), so a
 *   forged request can't carry the victim's cookies, and it is allowed.
 *
 * Returns a 403 response to send, or null when the request may proceed.
 */
export function rejectCrossOrigin(request: Request, url: URL, env: StartupAPIEnv): Response | null {
  if (SAFE_METHODS.has(request.method.toUpperCase())) return null;

  const fetchSite = request.headers.get('Sec-Fetch-Site');
  if (fetchSite !== null) {
    return fetchSite === 'same-origin' || fetchSite === 'none' ? null : forbidden();
  }

  const origin = request.headers.get('Origin');
  if (origin === null) return null;

  const allowed = new Set([url.origin]);
  if (env.AUTH_ORIGIN) {
    try {
      allowed.add(new URL(env.AUTH_ORIGIN).origin);
    } catch {
      // A malformed AUTH_ORIGIN adds nothing.
    }
  }
  return allowed.has(origin) ? null : forbidden();
}

function forbidden(): Response {
  return new Response('Cross-origin request refused', { status: 403, headers: { Vary: 'Origin, Sec-Fetch-Site' } });
}
