/**
 * The one place that decides whether a `return_url` taken from a request may be redirected to.
 *
 * Returns the absolute URL when it points at `origin`, otherwise null. A value the URL parser refuses
 * is refused here too: it is never handed to the browser to interpret (a browser may read `//host…`
 * or `/\host…` as another site even when our parser gave up on it).
 */
export function sameOriginReturnUrl(returnUrl: string | null | undefined, origin: string): string | null {
  if (!returnUrl) return null;
  try {
    const base = new URL(origin).origin;
    const parsed = new URL(returnUrl, base);
    return parsed.origin === base ? parsed.toString() : null;
  } catch {
    return null;
  }
}
