import { deriveKey, fromBase64Url, legacyKey, toBase64Url } from './crypto/keys';

/** What a cookie is for. Each purpose has its own key, so one cookie can never be replayed as another. */
export type CookiePurpose = 'session' | 'oauth-state' | 'atproto-flow';

/**
 * Encrypts and decrypts cookie values with AES-256-GCM under a key derived from SESSION_SECRET for the
 * cookie's purpose (HKDF, see crypto/keys.ts).
 *
 * Session cookies set before per-purpose keys existed were encrypted with SHA-256(secret); those still
 * decrypt, so nobody is logged out by the upgrade, and are re-issued under the new key as they renew.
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

    // Only session cookies live long enough to predate the upgrade; flow cookies last minutes.
    // TODO: drop the legacy key once the longest session TTL has passed since the upgrade.
    const keys = [deriveKey(this.secret, `cookie:${this.purpose}`)];
    if (this.purpose === 'session') keys.push(legacyKey(this.secret));
    for (const key of keys) {
      try {
        const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, await key, ciphertext);
        return new TextDecoder().decode(decrypted);
      } catch {
        // Wrong key or tampered value: try the next key.
      }
    }
    return null;
  }
}
