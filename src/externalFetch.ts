/**
 * The one way this package makes a request to a server it doesn't control: login providers, atproto
 * PDSes, authorization servers, PLC and DNS-over-HTTPS directories, typeahead hosts and avatar hosts.
 * Several of those are discovered from user input and can be run by an attacker, so every request:
 *
 * - goes to an `https:` URL only (anything else is refused before it is sent),
 * - follows redirects itself, one hop at a time, so every hop is held to the same rule and there are
 *   at most {@link MAX_REDIRECTS} of them (the runtime's own `redirect: 'follow'` would follow a
 *   redirect to `http:` and up to 20 hops), and
 * - is aborted after a timeout that covers all hops, so a server that never answers can't hold the
 *   request open.
 *
 * Read the response with `readJsonLimited` / `readTextLimited` / `readTextPreview` from
 * `src/limitedBody.ts`, never `res.json()` or `res.text()`. The lint rules in `eslint.config.mjs` make
 * a bare `fetch()` and an unbounded body read an error everywhere in `src/` except this file.
 *
 * Requests to the app's own origin go through {@link fetchOrigin} instead: no timeout, because the
 * origin may stream a long response, and its URL is the operator's choice.
 */

import { LOOPBACK_HOSTNAMES } from './envFlag';

/** How long a request to an outside server may take, unless the caller passes its own `timeoutMs`. */
export const EXTERNAL_FETCH_TIMEOUT_MS = 10_000;

export class InsecureUrlError extends Error {
  constructor(protocol: string) {
    super(`Refusing to fetch a URL that is not https: (${protocol})`);
    this.name = 'InsecureUrlError';
  }
}

export interface ExternalFetchOptions {
  /** Abort the request after this many milliseconds. Defaults to {@link EXTERNAL_FETCH_TIMEOUT_MS}. */
  timeoutMs?: number;
}

/** Most redirects followed for one request. */
export const MAX_REDIRECTS = 5;

export class TooManyRedirectsError extends Error {
  constructor() {
    super(`Refusing to follow more than ${MAX_REDIRECTS} redirects`);
    this.name = 'TooManyRedirectsError';
  }
}

/**
 * A request that sends something (anything but GET or HEAD) was answered with a redirect. Its body
 * holds what was meant for the server it was sent to (a client secret, a login code, a refresh
 * token), and no token, revocation or pushed-authorization endpoint has a reason to redirect.
 */
export class RedirectNotFollowedError extends Error {
  constructor(method: string, origin: string) {
    super(`Refusing to follow a redirect of a ${method} request from ${origin}`);
    this.name = 'RedirectNotFollowedError';
  }
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** Headers that name the sender to one server and must not follow a redirect to another. */
const CREDENTIAL_HEADERS = ['authorization', 'dpop', 'cookie', 'proxy-authorization'];

/**
 * `init.redirect`:
 * - `'follow'` (the default): redirects of a GET or HEAD are followed here, each hop checked. A
 *   redirect to anything but `https:` throws {@link InsecureUrlError}; too many throw
 *   {@link TooManyRedirectsError}. A redirect of any other method is never followed, to any address:
 *   it throws {@link RedirectNotFollowedError}, so a body is only ever sent to the URL the caller gave.
 * - `'manual'`: the redirect response is returned as it is, for a caller that treats it as a failure.
 * - `'error'`: a redirect throws.
 */
export async function fetchExternal(input: string | URL, init: RequestInit = {}, options: ExternalFetchOptions = {}): Promise<Response> {
  let url = new URL(input.toString());
  if (url.protocol !== 'https:') throw new InsecureUrlError(url.protocol);
  const timeout = AbortSignal.timeout(options.timeoutMs ?? EXTERNAL_FETCH_TIMEOUT_MS);
  const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  const mode = init.redirect ?? 'follow';

  const method = (init.method ?? 'GET').toUpperCase();
  const headers = new Headers(init.headers);

  for (let hops = 0; ; hops++) {
    // Never the runtime's own following: it would not check the scheme of the next hop.
    const res = await fetch(url.toString(), { ...init, method, headers, signal, redirect: 'manual' });
    const location = REDIRECT_STATUSES.has(res.status) ? res.headers.get('Location') : null;
    if (!location || mode === 'manual') return res;

    await res.body?.cancel();
    if (mode === 'error') throw new Error(`Unexpected redirect from ${url.origin}`);
    if (method !== 'GET' && method !== 'HEAD') throw new RedirectNotFollowedError(method, url.origin);
    if (hops >= MAX_REDIRECTS) throw new TooManyRedirectsError();

    const next = new URL(location, url);
    if (next.protocol !== 'https:') throw new InsecureUrlError(next.protocol);
    // A token meant for one server is not handed to the server it redirects to.
    if (next.origin !== url.origin) for (const name of CREDENTIAL_HEADERS) headers.delete(name);
    url = next;
  }
}

/**
 * Whether requests may be sent to an origin at this URL over the network: `https:` only, so nobody
 * between the worker and the origin can read or change the request (it carries the visitor's identity
 * headers and ORIGIN_SECRET) or answer in the origin's place. Plain `http:` is accepted to this
 * machine alone, for local development.
 */
export function isAllowedOriginUrl(url: URL): boolean {
  if (url.protocol === 'https:') return true;
  return url.protocol === 'http:' && LOOPBACK_HOSTNAMES.includes(url.hostname);
}

/**
 * Forward a request to the app's origin (ORIGIN_URL or the `origin` option) when there is no ORIGIN
 * service binding. Refuses a URL that {@link isAllowedOriginUrl} does not accept; the worker checks
 * the origin before it gets here, so this is the backstop for any path that forgot to.
 */
export function fetchOrigin(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (!isAllowedOriginUrl(url)) throw new InsecureUrlError(url.protocol);
  return fetch(request);
}
