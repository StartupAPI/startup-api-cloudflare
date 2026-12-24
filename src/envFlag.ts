/**
 * Whether an env flag is on. A string is on when it reads as "true"/"1"/"yes"/"on" (case-insensitive).
 * A flag set as a JSON value in the Wrangler config's `vars` arrives as that type, so `true` and `1`
 * count too.
 */
export function isEnvFlagTruthy(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value === 1;
  return typeof value === 'string' && ['true', '1', 'yes', 'on'].includes(value.trim().toLowerCase());
}

/** Hostnames of the local machine. */
export const LOOPBACK_HOSTNAMES = ['localhost', '127.0.0.1', '[::1]'];
