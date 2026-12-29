import { DurableObject } from 'cloudflare:workers';
import { StartupAPIEnv } from '../StartupAPIEnv';
import { OAuthCredentialSchema } from '../schemas/credential';
import type { OAuthCredential, OAuthCredentialOutput } from '../schemas/credential';
import { EntitlementsSchema } from '../schemas/entitlement';
import { TokenCipher } from '../crypto/tokenCipher';

/** Columns holding secrets: encrypted at rest, never returned by list(). */
const SECRET_COLUMNS = ['access_token', 'refresh_token', 'dpop_key'] as const;
type SecretColumn = (typeof SECRET_COLUMNS)[number];

const aad = (subjectId: string, column: SecretColumn) => `credential:${subjectId}:${column}`;

/**
 * A Durable Object representing all OAuth credentials for a specific provider.
 * Each instance is identified by the provider name (e.g., "google", "twitch").
 */
export class CredentialDO extends DurableObject {
  sql: SqlStorage;
  cipher: TokenCipher;
  /** Token refreshes in progress: subject id -> when the claim lapses. In memory only (see claimTokenRefresh). */
  private refreshClaims = new Map<string, number>();

  constructor(state: DurableObjectState, env: StartupAPIEnv) {
    super(state, env);
    this.sql = state.storage.sql;
    this.cipher = new TokenCipher(env);

    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS credentials (
        subject_id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        access_token TEXT,
        refresh_token TEXT,
        expires_at INTEGER,
        scope TEXT,
        profile_data TEXT,
        created_at INTEGER,
        updated_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_user_id ON credentials(user_id);
    `);

    // Entitlement columns were added after the initial schema. SQLite has no
    // "ADD COLUMN IF NOT EXISTS", so guard each ALTER and ignore the duplicate-column error.
    for (const column of ['entitlements TEXT', 'entitlements_checked_at INTEGER', 'dpop_key TEXT']) {
      try {
        this.sql.exec(`ALTER TABLE credentials ADD COLUMN ${column}`);
      } catch (_e) {
        // Column already exists.
      }
    }
    this.sql.exec('CREATE TABLE IF NOT EXISTS credential_meta (key TEXT PRIMARY KEY, value TEXT)');
  }

  /** Decrypt the secret columns of a row in place (legacy plaintext passes through). */
  private async decryptRow(row: any): Promise<any> {
    for (const column of SECRET_COLUMNS) {
      row[column] = await this.cipher.decrypt(row[column], aad(row.subject_id, column));
    }
    return row;
  }

  private async encryptValue(value: string | null | undefined, subjectId: string, column: SecretColumn): Promise<string | null> {
    if (value === null || value === undefined || value === '') return null;
    return this.cipher.encrypt(value, aad(subjectId, column));
  }

  /**
   * Bring stored rows in line with whether this provider keeps tokens (the worker decides, from the
   * factory config, and calls this once per isolate). Discard: clear every stored token. Keep: encrypt
   * any still in plaintext. A marker makes repeat calls with the same policy a single read.
   */
  async applyTokenPolicy(keep: boolean): Promise<{ changed: number }> {
    const policy = keep ? 'keep:v1' : 'discard:v1';
    const current = (this.sql.exec("SELECT value FROM credential_meta WHERE key = 'token_policy'").next().value as any)?.value;
    if (current === policy) return { changed: 0 };

    let changed = 0;
    if (!keep) {
      changed = this.sql.exec(
        `UPDATE credentials SET access_token = NULL, refresh_token = NULL, dpop_key = NULL, expires_at = NULL
         WHERE access_token IS NOT NULL OR refresh_token IS NOT NULL OR dpop_key IS NOT NULL`,
      ).rowsWritten;
    } else {
      const rows = Array.from(
        this.sql.exec(
          `SELECT subject_id, access_token, refresh_token, dpop_key FROM credentials
           WHERE (access_token IS NOT NULL AND access_token NOT LIKE 'enc:v1:%')
              OR (refresh_token IS NOT NULL AND refresh_token NOT LIKE 'enc:v1:%')
              OR (dpop_key IS NOT NULL AND dpop_key NOT LIKE 'enc:v1:%')`,
        ),
      ) as any[];
      for (const row of rows) {
        const values: Record<SecretColumn, string | null> = { access_token: null, refresh_token: null, dpop_key: null };
        for (const column of SECRET_COLUMNS) {
          const value = row[column] as string | null;
          values[column] = TokenCipher.isEncrypted(value) ? value : await this.encryptValue(value, row.subject_id, column);
        }
        // Encrypting awaits, so a login may have replaced this row meanwhile: only overwrite the
        // values that were read, never newer ones.
        changed += this.sql.exec(
          `UPDATE credentials SET access_token = ?, refresh_token = ?, dpop_key = ?
           WHERE subject_id = ? AND access_token IS ? AND refresh_token IS ? AND dpop_key IS ?`,
          values.access_token,
          values.refresh_token,
          values.dpop_key,
          row.subject_id,
          row.access_token,
          row.refresh_token,
          row.dpop_key,
        ).rowsWritten;
      }
    }
    this.sql.exec("INSERT OR REPLACE INTO credential_meta (key, value) VALUES ('token_policy', ?)", policy);
    return { changed };
  }

  /** Parse the JSON columns (profile_data, entitlements) of a credential row in place. */
  private hydrate(row: any): any {
    row.profile_data = row.profile_data ? JSON.parse(row.profile_data) : null;
    // Rows written before the provider's picture URL stopped being kept still hold one. It is never
    // handed out; the row loses it the next time the user logs in.
    if (row.profile_data && typeof row.profile_data === 'object') delete row.profile_data.picture;
    row.entitlements = row.entitlements ? JSON.parse(row.entitlements) : null;
    return row;
  }

  async get(subjectId: string): Promise<any | null> {
    const result = this.sql.exec('SELECT * FROM credentials WHERE subject_id = ?', subjectId);
    const row = result.next().value as any;
    if (!row) return null;

    return this.decryptRow(this.hydrate(row));
  }

  async list(userId: string): Promise<any[]> {
    const result = this.sql.exec('SELECT * FROM credentials WHERE user_id = ?', userId);
    const credentials = [];
    for (const row of result) {
      // Listing is for display and bookkeeping: tokens never leave this object through it.
      const hydrated = this.hydrate(row as any);
      for (const column of SECRET_COLUMNS) delete hydrated[column];
      credentials.push(hydrated);
    }
    return credentials;
  }

  /**
   * Enumerate all credentials for this provider using keyset pagination on the subject_id PK.
   * Used by the scheduled cron re-sync. Returns the next cursor (last subject_id) or null when done.
   */
  async listAll(limit = 500, after?: string): Promise<{ rows: any[]; cursor: string | null }> {
    const result = after
      ? this.sql.exec('SELECT * FROM credentials WHERE subject_id > ? ORDER BY subject_id LIMIT ?', after, limit)
      : this.sql.exec('SELECT * FROM credentials ORDER BY subject_id LIMIT ?', limit);

    const rows: any[] = [];
    for (const row of result) {
      rows.push(await this.decryptRow(this.hydrate(row as any)));
    }
    const cursor = rows.length === limit ? (rows[rows.length - 1].subject_id as string) : null;
    return { rows, cursor };
  }

  /**
   * Claim the right to refresh this credential's tokens. One refresh at a time: a refresh token may
   * only work once, so two refreshes racing can leave a dead token stored. Returns false while another
   * caller holds the claim. A claim lapses on its own after `leaseMs`, so a caller that died can't block
   * refreshes for good. It is kept in memory: losing it when the object restarts only ends the claim early.
   */
  async claimTokenRefresh(subjectId: string, leaseMs = 30_000): Promise<boolean> {
    const now = Date.now();
    if ((this.refreshClaims.get(subjectId) ?? 0) > now) return false;
    this.refreshClaims.set(subjectId, now + leaseMs);
    return true;
  }

  async releaseTokenRefresh(subjectId: string): Promise<void> {
    this.refreshClaims.delete(subjectId);
  }

  /**
   * Store the result of a token refresh. Only the token columns change: the profile, the entitlements
   * and the DPoP key of the row are left as they are. Pass nulls to discard tokens the provider no
   * longer accepts. `scope` is left alone when omitted.
   */
  async updateTokens(
    subjectId: string,
    tokens: { access_token: string | null; refresh_token: string | null; expires_at: number | null; scope?: string | null },
  ): Promise<{ success: boolean }> {
    const accessToken = await this.encryptValue(tokens.access_token, subjectId, 'access_token');
    const refreshToken = await this.encryptValue(tokens.refresh_token, subjectId, 'refresh_token');
    const cursor =
      tokens.scope === undefined
        ? this.sql.exec(
            'UPDATE credentials SET access_token = ?, refresh_token = ?, expires_at = ?, updated_at = ? WHERE subject_id = ?',
            accessToken,
            refreshToken,
            tokens.expires_at,
            Date.now(),
            subjectId,
          )
        : this.sql.exec(
            'UPDATE credentials SET access_token = ?, refresh_token = ?, expires_at = ?, scope = ?, updated_at = ? WHERE subject_id = ?',
            accessToken,
            refreshToken,
            tokens.expires_at,
            tokens.scope,
            Date.now(),
            subjectId,
          );
    return { success: cursor.rowsWritten > 0 };
  }

  /**
   * Persist the entitlements blob for a credential (source of truth). `checked_at` is when the provider
   * was asked, and an answer older than the stored one is not written (see UserDO.setEntitlements).
   */
  async putEntitlements(subjectId: string, entitlements: Record<string, any>): Promise<{ success: boolean; written: boolean }> {
    const validated = EntitlementsSchema.parse(entitlements);
    const result = this.sql.exec(
      `UPDATE credentials SET entitlements = ?, entitlements_checked_at = ?, updated_at = ?
         WHERE subject_id = ? AND (entitlements_checked_at IS NULL OR entitlements_checked_at <= ?)`,
      JSON.stringify(validated),
      validated.checked_at,
      Date.now(),
      subjectId,
      validated.checked_at,
    );
    return { success: true, written: result.rowsWritten > 0 };
  }

  async put(data: OAuthCredential): Promise<{ success: boolean }> {
    return this.write(data, undefined);
  }

  /**
   * put(), but only while the row still belongs to `expectedOwner`, the user id a caller read earlier
   * (null: there was no row). For a flow that reads a credential, awaits other work, and then writes
   * it: a credential removed or linked elsewhere in between is not brought back or taken over. Returns
   * `{ success: false }` and writes nothing when the owner changed.
   */
  async putIfOwner(data: OAuthCredential, expectedOwner: string | null): Promise<{ success: boolean }> {
    return this.write(data, expectedOwner);
  }

  private async write(data: OAuthCredential, expectedOwner: string | null | undefined): Promise<{ success: boolean }> {
    // Never log `data`: it carries the provider's access and refresh tokens.
    const validatedData: OAuthCredentialOutput = OAuthCredentialSchema.parse(data);
    const subjectId = validatedData.subject_id;
    const now = Date.now();
    // Encrypt first: the owner check and the write below run with no await between them, so no other
    // request to this object can change the row in between.
    const accessToken = await this.encryptValue(validatedData.access_token, subjectId, 'access_token');
    const refreshToken = await this.encryptValue(validatedData.refresh_token, subjectId, 'refresh_token');
    const dpopKey = await this.encryptValue(validatedData.dpop_key, subjectId, 'dpop_key');

    if (expectedOwner !== undefined) {
      const current = this.sql.exec('SELECT user_id FROM credentials WHERE subject_id = ?', subjectId).next().value as any;
      if ((current ? String(current.user_id) : null) !== expectedOwner) return { success: false };
    }

    this.sql.exec(
      `INSERT OR REPLACE INTO credentials 
      (subject_id, user_id, access_token, refresh_token, dpop_key, expires_at, scope, profile_data, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      subjectId,
      validatedData.user_id,
      accessToken,
      refreshToken,
      dpopKey,
      validatedData.expires_at,
      validatedData.scope,
      JSON.stringify(validatedData.profile_data),
      validatedData.created_at || now,
      now,
    );
    return { success: true };
  }

  async delete(subjectId: string): Promise<{ success: boolean }> {
    this.sql.exec('DELETE FROM credentials WHERE subject_id = ?', subjectId);
    return { success: true };
  }

  /**
   * delete(), but only while the credential belongs to `userId`. For a user removing their own login
   * method or being deleted: a credential that meanwhile became another user's is theirs, not ours.
   */
  async deleteIfOwner(subjectId: string, userId: string): Promise<{ success: boolean }> {
    this.sql.exec('DELETE FROM credentials WHERE subject_id = ? AND user_id = ?', subjectId, userId);
    return { success: true };
  }
}
