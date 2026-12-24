import type { StartupAPIEnv } from './StartupAPIEnv';
import { isEnvFlagTruthy, LOOPBACK_HOSTNAMES } from './envFlag';

/**
 * Local development in Safari. Every cookie the worker sets is `Secure`, and the flow cookies also use
 * the `__Host-` prefix, which requires `Secure`. Chrome and Firefox keep `Secure` cookies on
 * `http://localhost` and `http://127.0.0.1`; Safari (WebKit) drops them, so no login can finish there.
 *
 * With `INSECURE_LOOPBACK_COOKIES` set, and only for a request to `http://` on a loopback host, the
 * worker sends its cookies without `Secure`, renaming the prefixed ones (a browser refuses a `__Host-`
 * or `__Secure-` cookie without `Secure`), and reads them back under their real names. Everything in
 * between sees the usual cookies. A request over https, or to any other host, is never changed, so the
 * flag does nothing in production even if it is set by mistake.
 */

/** Real cookie name prefix → the name it has in the browser while this is on. */
const RENAMES: ReadonlyArray<readonly [string, string]> = [
  ['__Host-', 'insecure-loopback-host-'],
  ['__Secure-', 'insecure-loopback-secure-'],
];

/** Whether this request gets cookies without `Secure`: the flag is on and it is plain http to this machine. */
export function usesInsecureLoopbackCookies(request: Request, env: Pick<StartupAPIEnv, 'INSECURE_LOOPBACK_COOKIES'>): boolean {
  if (!isEnvFlagTruthy(env.INSECURE_LOOPBACK_COOKIES)) return false;
  const url = new URL(request.url);
  return url.protocol === 'http:' && LOOPBACK_HOSTNAMES.includes(url.hostname);
}

/** The request with its browser-side cookie names turned back into the real ones. */
export function restoreCookieNames(request: Request): Request {
  const header = request.headers.get('Cookie');
  if (!header) return request;
  const restored = header
    .split(';')
    .map((part) => {
      const trimmed = part.trim();
      for (const [real, browser] of RENAMES) {
        if (trimmed.startsWith(browser)) return real + trimmed.slice(browser.length);
      }
      return trimmed;
    })
    .join('; ');
  if (restored === header) return request;
  const headers = new Headers(request.headers);
  headers.set('Cookie', restored);
  return new Request(request, { headers });
}

/** One Set-Cookie line without `Secure`, under its browser-side name. */
export function insecureSetCookie(line: string): string {
  let out = line;
  for (const [real, browser] of RENAMES) {
    if (out.startsWith(real)) {
      out = browser + out.slice(real.length);
      break;
    }
  }
  return out.replace(/;\s*Secure\s*(?=;|$)/gi, '');
}

/** The response with every cookie it sets made insecure (see {@link insecureSetCookie}). */
export function withInsecureCookies(response: Response): Response {
  const cookies = response.headers.getSetCookie();
  if (cookies.length === 0 || response.status === 101) return response;
  const headers = new Headers(response.headers);
  headers.delete('Set-Cookie');
  for (const line of cookies) headers.append('Set-Cookie', insecureSetCookie(line));
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
