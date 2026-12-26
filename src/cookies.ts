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
