/**
 * The one way this package makes a request to a server it doesn't control: login providers, atproto
 * PDSes, authorization servers, PLC and DNS-over-HTTPS directories, typeahead hosts and avatar hosts.
 * Several of those are discovered from user input and can be run by an attacker, so every request:
 *
 * - goes to an `https:` URL only (anything else is refused before it is sent), and
 * - is aborted after a timeout, so a server that never answers can't hold the request open.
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

export async function fetchExternal(input: string | URL, init: RequestInit = {}, options: ExternalFetchOptions = {}): Promise<Response> {
  const url = new URL(input.toString());
  if (url.protocol !== 'https:') throw new InsecureUrlError(url.protocol);
  const timeout = AbortSignal.timeout(options.timeoutMs ?? EXTERNAL_FETCH_TIMEOUT_MS);
  const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  return fetch(url.toString(), { ...init, signal });
}

/** Forward a request to the app's origin (ORIGIN_URL) when there is no ORIGIN service binding. */
export function fetchOrigin(request: Request): Promise<Response> {
  return fetch(request);
}
