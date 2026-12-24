/** A string env flag is truthy when it reads as "true"/"1"/"yes"/"on" (case-insensitive). */
export function isEnvFlagTruthy(value: string | undefined): boolean {
  return value !== undefined && ['true', '1', 'yes', 'on'].includes(value.trim().toLowerCase());
}

/** Hostnames of the local machine. */
export const LOOPBACK_HOSTNAMES = ['localhost', '127.0.0.1', '[::1]'];
