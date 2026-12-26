import type { StartupAPIEnv } from '../StartupAPIEnv';
import type { AmbiguousPathOptions } from '../schemas/policy';
import { matchPatternExact, readPath } from '../policy/accessPolicy';

/** Methods that can't change state, so they never need a cross-origin check. */
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Whether a state-changing request (POST, PUT, PATCH, DELETE, or a WebSocket handshake) was sent by a
 * page on another origin.
 * This is the Fetch Metadata check with an `Origin` fallback, as OWASP's CSRF guidance describes:
 *
 * - `Sec-Fetch-Site` (sent by all current browsers) of `same-origin` is ours; `none` (typed into the
 *   address bar, a bookmark) is allowed too. `same-site` and `cross-site` are another origin.
 * - Without it, an `Origin` header that is not this worker's origin or `AUTH_ORIGIN` is another origin.
 * - With neither header the request didn't come from a browser page (curl, server-to-server), so a
 *   forged request can't carry the victim's cookies, and it is not treated as cross-origin.
 *
 * An origin listed in `trustedOrigins` counts as ours. A page can't set either header itself.
 */
export function isCrossOrigin(request: Request, url: URL, env: StartupAPIEnv, trustedOrigins: readonly string[] = []): boolean {
  // A WebSocket handshake is a GET, but it opens a channel the page can then send anything over, and
  // browsers don't apply the same-origin policy to it: check it like a state change.
  const webSocket = request.headers.get('Upgrade')?.toLowerCase() === 'websocket';
  if (SAFE_METHODS.has(request.method.toUpperCase()) && !webSocket) return false;

  const origin = request.headers.get('Origin');
  const fetchSite = request.headers.get('Sec-Fetch-Site');
  if (fetchSite !== null) {
    if (fetchSite === 'same-origin' || fetchSite === 'none') return false;
    return origin === null || !trustedOrigins.includes(origin);
  }

  if (origin === null) return false;

  const allowed = new Set([url.origin, ...trustedOrigins]);
  if (env.AUTH_ORIGIN) {
    try {
      allowed.add(new URL(env.AUTH_ORIGIN).origin);
    } catch {
      // A malformed AUTH_ORIGIN adds nothing.
    }
  }
  return !allowed.has(origin);
}

/**
 * Cross-site request forgery check for the framework's own state-changing routes (everything under
 * USERS_PATH). The session cookie is `SameSite=Lax`, which stops other *sites* from sending it on a
 * POST, but not sibling subdomains (they are the same site), and not every client honors it.
 *
 * Returns a 403 response to send, or null when the request may proceed.
 */
export function rejectCrossOrigin(request: Request, url: URL, env: StartupAPIEnv): Response | null {
  return isCrossOrigin(request, url, env) ? crossOriginRefused() : null;
}

/** Whether a request path matches one of the patterns exempt from the origin check. */
export function isExemptPath(pathname: string, patterns: readonly string[], allow: AmbiguousPathOptions = {}): boolean {
  if (patterns.length === 0) return false;
  // Read the path the way the access policy does; a path that can't be read one way is never exempt.
  const reading = readPath(pathname, allow);
  if (!reading.ok) return false;
  const path = reading.path.toLowerCase();
  // Exact spellings only: an exemption waives the check, so it must not spread to aliases of its path.
  return patterns.some((pattern) => matchPatternExact(pattern.toLowerCase(), path));
}

export function crossOriginRefused(): Response {
  return new Response('Cross-origin request refused', { status: 403, headers: { Vary: 'Origin, Sec-Fetch-Site' } });
}
