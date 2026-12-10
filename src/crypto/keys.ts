/**
 * Key derivation for everything StartupAPI encrypts. Each use gets its own AES-256-GCM key derived from
 * the secret with HKDF-SHA-256 and a distinct `purpose`, so a key recovered from one kind of data (a
 * cookie, a stored token) says nothing about the others.
 */

const SALT = new TextEncoder().encode('startupapi:v1');

const keyCache = new Map<string, Promise<CryptoKey>>();

/** AES-GCM key for `purpose`, derived from `secret` with HKDF-SHA-256. */
export function deriveKey(secret: string, purpose: string): Promise<CryptoKey> {
  const cacheKey = `${purpose}\u0000${secret}`;
  let key = keyCache.get(cacheKey);
  if (!key) {
    key = (async () => {
      const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), 'HKDF', false, ['deriveKey']);
      return crypto.subtle.deriveKey(
        { name: 'HKDF', hash: 'SHA-256', salt: SALT, info: new TextEncoder().encode(purpose) },
        material,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt'],
      );
    })();
    keyCache.set(cacheKey, key);
  }
  return key;
}

/** The single key every cookie used before per-purpose keys: SHA-256 of the secret. Decrypt-only fallback. */
export function legacyKey(secret: string): Promise<CryptoKey> {
  const cacheKey = `legacy\u0000${secret}`;
  let key = keyCache.get(cacheKey);
  if (!key) {
    key = (async () => {
      const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret));
      return crypto.subtle.importKey('raw', hash, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
    })();
    keyCache.set(cacheKey, key);
  }
  return key;
}

/** Shortest SESSION_SECRET we consider strong: 32 characters (e.g. `openssl rand -base64 32` gives 44). */
export const MIN_SECRET_LENGTH = 32;

export function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64Url(value: string): Uint8Array {
  return Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}
