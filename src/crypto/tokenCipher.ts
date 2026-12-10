import { deriveKey, fromBase64Url, toBase64Url } from './keys';

/** Prefix of an encrypted stored value; anything without it is legacy plaintext. */
const PREFIX = 'enc:v1:';
const PURPOSE = 'oauth-tokens';

export interface TokenCipherEnv {
  SESSION_SECRET: string;
  /** Optional dedicated secret for stored provider tokens; without it the key derives from SESSION_SECRET. */
  TOKEN_ENCRYPTION_KEY?: string;
}

/**
 * Encrypts provider tokens (access/refresh tokens, atproto DPoP keys) before they are stored, with
 * AES-256-GCM under an HKDF-derived key. Each value is bound to its row and column (`aad`), so a value
 * copied into another credential or column fails to decrypt instead of being used there.
 *
 * The key comes from TOKEN_ENCRYPTION_KEY when set, else from SESSION_SECRET. Decryption tries both, so a
 * deployment can add TOKEN_ENCRYPTION_KEY later: old values still decrypt and are re-encrypted as written.
 */
export class TokenCipher {
  constructor(private env: TokenCipherEnv) {}

  static isEncrypted(value: string | null | undefined): boolean {
    return typeof value === 'string' && value.startsWith(PREFIX);
  }

  private secrets(): string[] {
    const secrets = [this.env.TOKEN_ENCRYPTION_KEY, this.env.SESSION_SECRET].filter((s): s is string => !!s);
    return Array.from(new Set(secrets));
  }

  async encrypt(value: string, aad: string): Promise<string> {
    const [secret] = this.secrets();
    if (!secret) throw new Error('No SESSION_SECRET or TOKEN_ENCRYPTION_KEY to encrypt tokens with');
    const key = await deriveKey(secret, PURPOSE);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(aad) },
      key,
      new TextEncoder().encode(value),
    );
    const combined = new Uint8Array(12 + ciphertext.byteLength);
    combined.set(iv);
    combined.set(new Uint8Array(ciphertext), 12);
    return PREFIX + toBase64Url(combined);
  }

  /** The stored value in the clear: decrypted, legacy plaintext as-is, or null when it can't be decrypted. */
  async decrypt(value: string | null | undefined, aad: string): Promise<string | null> {
    if (value === null || value === undefined) return null;
    if (!TokenCipher.isEncrypted(value)) return value;
    let combined: Uint8Array;
    try {
      combined = fromBase64Url(value.slice(PREFIX.length));
    } catch {
      return null;
    }
    const iv = combined.slice(0, 12);
    const ciphertext = combined.slice(12);
    for (const secret of this.secrets()) {
      try {
        const plain = await crypto.subtle.decrypt(
          { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(aad) },
          await deriveKey(secret, PURPOSE),
          ciphertext,
        );
        return new TextDecoder().decode(plain);
      } catch {
        // Not this key; try the next.
      }
    }
    console.error('[tokens] A stored token could not be decrypted (key changed?); treating it as missing');
    return null;
  }
}
