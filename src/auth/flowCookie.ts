/**
 * Cookies that carry a login flow's state between its start and its callback.
 *
 * They use the `__Host-` prefix: the browser accepts such a cookie only from this exact host, with
 * `Secure`, `Path=/` and no `Domain`. So a sibling subdomain (which can set cookies for the parent
 * domain) can't plant a flow cookie of its own in a visitor's browser.
 */

/** A flow only needs to survive the round-trip to the provider and back. */
export const FLOW_TTL_SECONDS = 600;

export function setFlowCookie(name: string, value: string): string {
  return `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${FLOW_TTL_SECONDS}`;
}

export function clearFlowCookie(name: string): string {
  return `${name}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

/**
 * Whether a flow started at `issuedAt` (ms) is too old to finish. The cookie's `Max-Age` is only a
 * request to the browser; a copy kept by an attacker would decrypt forever, so the age is checked here.
 */
export function flowExpired(issuedAt: unknown, now = Date.now()): boolean {
  return typeof issuedAt !== 'number' || !Number.isFinite(issuedAt) || issuedAt > now || now - issuedAt > FLOW_TTL_SECONDS * 1000;
}

/** Read a single cookie value from a Cookie header, or undefined. */
export function readCookie(header: string | null, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const [key, ...rest] = part.split('=');
    if (key.trim() === name) return rest.join('=').trim();
  }
  return undefined;
}
