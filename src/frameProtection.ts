/**
 * Nothing under USERS_PATH may be shown in a frame. The cross-origin (CSRF) check trusts requests that
 * come from the framework's own pages, so a page that a sibling subdomain could frame would let it
 * lure a click on Remove, Make admin or Impersonate, and the request would pass as our own. Applied to
 * every response under USERS_PATH in one place (createStartupAPI), so a new page or route is covered
 * without having to remember it.
 *
 * `frame-ancestors` does not fall back to `default-src`, so it is added to a policy that lacks it.
 * `X-Frame-Options` covers browsers without CSP frame-ancestors.
 */
export const FRAME_ANCESTORS_NONE = "frame-ancestors 'none'";

export function withFrameProtection(response: Response): Response {
  if (response.status === 101) return response; // a WebSocket upgrade carries no document
  const headers = new Headers(response.headers);
  headers.set('X-Frame-Options', 'DENY');
  const csp = headers.get('Content-Security-Policy');
  if (!csp) {
    headers.set('Content-Security-Policy', FRAME_ANCESTORS_NONE);
  } else if (!/(^|;)\s*frame-ancestors\s/i.test(csp)) {
    headers.set('Content-Security-Policy', `${csp.replace(/;\s*$/, '')}; ${FRAME_ANCESTORS_NONE}`);
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
