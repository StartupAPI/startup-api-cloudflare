import { deriveKey, fromBase64Url, toBase64Url } from './keys';

/** Prefix of an encrypted stored value; anything without it is legacy plaintext. */
const PREFIX = 'enc:v1:';
const PURPOSE = 'oauth-tokens';

export interface TokenCipherEnv {
  SESSION_SECRET: string;
  /** Optional dedicated secret for stored provider tokens; without it the key derives from SESSION_SECRET. */
  TOKEN_ENCRYPTION_KEY?: string;
  /** While rotating: the previous TOKEN_ENCRYPTION_KEY / SESSION_SECRET, still accepted for decryption. */
  TOKEN_ENCRYPTION_KEY_PREVIOUS?: string;
  SESSION_SECRET_PREVIOUS?: string;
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

  /**
   * Keys to try, current first: the key new values are encrypted with (TOKEN_ENCRYPTION_KEY, else
   * SESSION_SECRET), then every other configured or previous secret, so values written under any of them
   * still decrypt during a rotation until `reencrypt` has moved them to the current key.
   */
  private secrets(): string[] {
    const { TOKEN_ENCRYPTION_KEY, TOKEN_ENCRYPTION_KEY_PREVIOUS, SESSION_SECRET, SESSION_SECRET_PREVIOUS } = this.env;
    const current = TOKEN_ENCRYPTION_KEY || SESSION_SECRET;
    const secrets = [current, TOKEN_ENCRYPTION_KEY_PREVIOUS, SESSION_SECRET, SESSION_SECRET_PREVIOUS].filter((s): s is string => !!s);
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
    const result = await this.inspect(value, aad);
    if (result.state === 'undecryptable') {
      console.error('[tokens] A stored token could not be decrypted (key changed?); treating it as missing');
    }
    return result.value;
  }

  /**
   * What a stored value is: `current` (encrypted with the current key), `previous` (encrypted with an
   * older key: re-encrypt it), `plaintext` (legacy: encrypt it), `undecryptable` (no configured key fits)
   * or `empty`. Used by the key rotation tooling.
   */
  async inspect(
    value: string | null | undefined,
    aad: string,
  ): Promise<{ state: 'empty' | 'plaintext' | 'current' | 'previous' | 'undecryptable'; value: string | null }> {
    if (value === null || value === undefined || value === '') return { state: 'empty', value: null };
    if (!TokenCipher.isEncrypted(value)) return { state: 'plaintext', value };
    let combined: Uint8Array;
    try {
      combined = fromBase64Url(value.slice(PREFIX.length));
    } catch {
      return { state: 'undecryptable', value: null };
    }
    const iv = combined.slice(0, 12);
    const ciphertext = combined.slice(12);
    const secrets = this.secrets();
    for (let i = 0; i < secrets.length; i++) {
      try {
        const plain = await crypto.subtle.decrypt(
          { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(aad) },
          await deriveKey(secrets[i], PURPOSE),
          ciphertext,
        );
        return { state: i === 0 ? 'current' : 'previous', value: new TextDecoder().decode(plain) };
      } catch {
        // Not this key; try the next.
      }
    }
    return { state: 'undecryptable', value: null };
  }
}
