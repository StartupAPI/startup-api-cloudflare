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
  private previousSecrets: string[];

  /**
   * @param previousSecrets - Earlier values of SESSION_SECRET (SESSION_SECRET_PREVIOUS) that cookies may
   *   still be encrypted with during a key rotation. Decrypt-only: new cookies always use `secret`.
   */
  constructor(
    private secret: string,
    readonly purpose: CookiePurpose = 'session',
    previousSecrets: (string | undefined)[] = [],
  ) {
    this.previousSecrets = previousSecrets.filter((p): p is string => !!p && p !== secret);
  }

  /** The manager for this deployment: SESSION_SECRET, plus SESSION_SECRET_PREVIOUS while rotating. */
  static fromEnv(env: { SESSION_SECRET: string; SESSION_SECRET_PREVIOUS?: string }, purpose: CookiePurpose = 'session'): CookieManager {
    return new CookieManager(env.SESSION_SECRET, purpose, [env.SESSION_SECRET_PREVIOUS]);
  }

  /** A manager for another kind of cookie, sharing the same secrets. */
  forPurpose(purpose: CookiePurpose): CookieManager {
    return new CookieManager(this.secret, purpose, this.previousSecrets);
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
    return (await this.decryptWithKeyInfo(encrypted))?.value ?? null;
  }

  /**
   * Decrypt, and say whether the current key was used. `current: false` means the cookie was encrypted
   * under a previous SESSION_SECRET, and should be re-issued (see getUserFromSession).
   */
  async decryptWithKeyInfo(encrypted: string): Promise<{ value: string; current: boolean } | null> {
    let combined: Uint8Array;
    try {
      combined = fromBase64Url(encrypted);
    } catch {
      return null;
    }
    if (combined.length <= 12) return null;
    const iv = combined.slice(0, 12);
    const ciphertext = combined.slice(12);

    // The current key first, then the same purpose's key under each previous secret (rotation only).
    const keys = [deriveKey(this.secret, `cookie:${this.purpose}`)];
    for (const previous of this.previousSecrets) keys.push(deriveKey(previous, `cookie:${this.purpose}`));
    for (let i = 0; i < keys.length; i++) {
      try {
        const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, await keys[i], ciphertext);
        return { value: new TextDecoder().decode(decrypted), current: i === 0 };
      } catch {
        // Wrong key (another purpose, another secret, or a cookie from before per-purpose keys) or
        // tampered: try the next key.
      }
    }
    return null;
  }
}
