/** Helpers for tests that run a login flow: a flow starts only with a same-origin POST of a form. */

/** Name of the cookie that holds a classic OAuth provider's flow state. */
export function stateCookieName(provider: string): string {
  return `__Host-oauth_state_${provider}`;
}

/** Name of the cookie that holds the atproto flow state. */
export const ATPROTO_FLOW_COOKIE = '__Host-atproto_flow';

/**
 * The request our own login button sends: a POST of a form from a page of this origin. `url` may carry
 * a query; `params` are the form's fields.
 */
export function startRequest(url: string, params: Record<string, string> = {}, cookie?: string, fetchSite = 'same-origin'): Request {
  const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded', 'Sec-Fetch-Site': fetchSite };
  if (cookie) headers.Cookie = cookie;
  return new Request(url, { method: 'POST', headers, body: new URLSearchParams(params).toString(), redirect: 'manual' });
}

/** The value a response sets for one cookie, or '' when it sets none. */
export function cookieValue(res: Response, name: string): string {
  for (const header of res.headers.getSetCookie()) {
    if (header.startsWith(`${name}=`)) return header.slice(name.length + 1).split(';')[0];
  }
  return '';
}

/** The full Set-Cookie line a response sends for one cookie, or ''. */
export function setCookieLine(res: Response, name: string): string {
  return res.headers.getSetCookie().find((header) => header.startsWith(`${name}=`)) ?? '';
}
