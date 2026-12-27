/**
 * The one Cookie-header parser. A name sent more than once is ambiguous: another site on the same
 * registrable domain (a sibling subdomain) can add a cookie of the same name for a wider Domain or
 * Path, and browsers don't say which is which. Such a name is treated as absent, never resolved by
 * order, so a planted copy can't stand in for ours.
 */
export function parseCookies(header: string | null | undefined): Record<string, string> {
  const values: Record<string, string> = {};
  const seen = new Set<string>();
  const ambiguous = new Set<string>();
  for (const part of (header ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (!name) continue;
    if (seen.has(name)) ambiguous.add(name);
    seen.add(name);
    if (value) values[name] = value;
  }
  for (const name of ambiguous) delete values[name];
  return values;
}

/** One cookie's value, or undefined when it is missing, empty or sent more than once. */
export function readCookie(header: string | null | undefined, name: string): string | undefined {
  return parseCookies(header)[name];
}

/**
 * The cookies this worker sets: the session, the impersonation backup, their names from before the
 * `__Host-` prefix, and the login flow cookies. They are bearer values meant for the worker alone.
 * `test/own_cookies.spec.ts` fails when a cookie the worker sets is not matched here.
 */
const OWN_COOKIE_NAMES: ReadonlySet<string> = new Set([
  '__Host-session_id',
  '__Host-backup_session_id',
  'session_id',
  'backup_session_id',
  '__Host-atproto_flow',
]);
const OWN_COOKIE_PREFIXES: readonly string[] = ['__Host-oauth_state'];

export function isOwnCookieName(name: string): boolean {
  return OWN_COOKIE_NAMES.has(name) || OWN_COOKIE_PREFIXES.some((prefix) => name.startsWith(prefix));
}

/**
 * A Cookie header without the worker's own cookies, or null when nothing else is left. The origin
 * learns who the visitor is from the `X-StartupAPI-*` headers; it has no use for the session cookie,
 * and a copy in its logs or code would let it act as the visitor against the worker.
 */
export function withoutOwnCookies(header: string | null | undefined): string | null {
  const kept = (header ?? '')
    .split(';')
    .map((part) => part.trim())
    .filter((part) => {
      if (!part) return false;
      const eq = part.indexOf('=');
      return !isOwnCookieName((eq < 0 ? part : part.slice(0, eq)).trim());
    });
  return kept.length > 0 ? kept.join('; ') : null;
}
