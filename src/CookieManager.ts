import { deriveKey, fromBase64Url, toBase64Url } from './crypto/keys';

/** What a cookie is for. Each purpose has its own key, so one cookie can never be replayed as another. */
export type CookiePurpose = 'session' | 'oauth-state' | 'atproto-flow';

/**
 * Encrypts and decrypts cookie values with AES-256-GCM under a key derived from SESSION_SECRET for the
 * cookie's purpose (HKDF, see crypto/keys.ts).
 *
 * Cookies set before per-purpose keys existed were encrypted with SHA-256(secret). They are not
 * accepted: session ids were stored in the clear back then, so every session from that time is ended
 * by the upgrade (users log in again) and the worker clears such cookies when it sees them.
 */
export class CookieManager {
  constructor(
    private secret: string,
    readonly purpose: CookiePurpose = 'session',
  ) {}

  /** A manager for another kind of cookie, sharing the same secret. */
  forPurpose(purpose: CookiePurpose): CookieManager {
    return new CookieManager(this.secret, purpose);
  }

  async encrypt(value: string): Promise<string> {
    const key = await deriveKey(this.secret, `cookie:${this.purpose}`);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(value));

    const combined = new Uint8Array(iv.length + ciphertext.byteLength);
    combined.set(iv);
    combined.set(new Uint8Array(ciphertext), iv.length);
    return toBase64Url(combined);
  }

  async decrypt(encrypted: string): Promise<string | null> {
    let combined: Uint8Array;
    try {
      combined = fromBase64Url(encrypted);
    } catch {
      return null;
    }
    if (combined.length <= 12) return null;
    const iv = combined.slice(0, 12);
    const ciphertext = combined.slice(12);

    try {
      const key = await deriveKey(this.secret, `cookie:${this.purpose}`);
      const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
      return new TextDecoder().decode(decrypted);
    } catch {
      // Wrong key (another purpose, another secret, or a cookie from before per-purpose keys) or tampered.
    }
    return null;
  }
}
