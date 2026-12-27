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

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** Headers that name the sender to one server and must not follow a redirect to another. */
const CREDENTIAL_HEADERS = ['authorization', 'dpop', 'cookie', 'proxy-authorization'];

/**
 * `init.redirect`:
 * - `'follow'` (the default): redirects are followed here, each hop checked. A redirect to anything
 *   but `https:` throws {@link InsecureUrlError}; too many throw {@link TooManyRedirectsError}.
 * - `'manual'`: the redirect response is returned as it is, for a caller that treats it as a failure.
 * - `'error'`: a redirect throws.
 */
export async function fetchExternal(input: string | URL, init: RequestInit = {}, options: ExternalFetchOptions = {}): Promise<Response> {
  let url = new URL(input.toString());
  if (url.protocol !== 'https:') throw new InsecureUrlError(url.protocol);
  const timeout = AbortSignal.timeout(options.timeoutMs ?? EXTERNAL_FETCH_TIMEOUT_MS);
  const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  const mode = init.redirect ?? 'follow';

  let method = (init.method ?? 'GET').toUpperCase();
  let body = init.body;
  const headers = new Headers(init.headers);

  for (let hops = 0; ; hops++) {
    // Never the runtime's own following: it would not check the scheme of the next hop.
    const res = await fetch(url.toString(), { ...init, method, body, headers, signal, redirect: 'manual' });
    const location = REDIRECT_STATUSES.has(res.status) ? res.headers.get('Location') : null;
    if (!location || mode === 'manual') return res;

    await res.body?.cancel();
    if (mode === 'error') throw new Error(`Unexpected redirect from ${url.origin}`);
    if (hops >= MAX_REDIRECTS) throw new TooManyRedirectsError();

    const next = new URL(location, url);
    if (next.protocol !== 'https:') throw new InsecureUrlError(next.protocol);
    // As a browser does: 303 always, and 301 or 302 after a POST, continue with a GET and no body.
    if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
      if (method !== 'HEAD') method = 'GET';
      body = undefined;
      for (const name of ['content-type', 'content-length', 'content-encoding']) headers.delete(name);
    }
    // A token meant for one server is not handed to the server it redirects to.
    if (next.origin !== url.origin) for (const name of CREDENTIAL_HEADERS) headers.delete(name);
    url = next;
  }
}

/** Forward a request to the app's origin (ORIGIN_URL) when there is no ORIGIN service binding. */
export function fetchOrigin(request: Request): Promise<Response> {
  return fetch(request);
}
