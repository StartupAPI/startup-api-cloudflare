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

  /** Persist the entitlements blob for a credential (source of truth). */
  async putEntitlements(subjectId: string, entitlements: Record<string, any>): Promise<{ success: boolean }> {
    const validated = EntitlementsSchema.parse(entitlements);
    this.sql.exec(
      'UPDATE credentials SET entitlements = ?, entitlements_checked_at = ?, updated_at = ? WHERE subject_id = ?',
      JSON.stringify(validated),
      validated.checked_at,
      Date.now(),
      subjectId,
    );
    return { success: true };
  }

  async put(data: OAuthCredential): Promise<{ success: boolean }> {
    // Never log `data`: it carries the provider's access and refresh tokens.
    const validatedData: OAuthCredentialOutput = OAuthCredentialSchema.parse(data);
    const subjectId = validatedData.subject_id;
    const now = Date.now();

    this.sql.exec(
      `INSERT OR REPLACE INTO credentials 
      (subject_id, user_id, access_token, refresh_token, dpop_key, expires_at, scope, profile_data, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      subjectId,
      validatedData.user_id,
      await this.encryptValue(validatedData.access_token, subjectId, 'access_token'),
      await this.encryptValue(validatedData.refresh_token, subjectId, 'refresh_token'),
      await this.encryptValue(validatedData.dpop_key, subjectId, 'dpop_key'),
      validatedData.expires_at,
      validatedData.scope,
      JSON.stringify(validatedData.profile_data),
      validatedData.created_at || now,
      now,
    );
    return { success: true };
  }

  /**
   * Key rotation: move one batch of stored secrets (in subject_id order, after `after`) to the current
   * key. Values under a previous key are re-encrypted, legacy plaintext is encrypted, and values no
   * configured key can decrypt are counted (and cleared with `clearUndecryptable`, e.g. after a key was
   * lost). `dryRun` only counts. Returns the cursor for the next batch, or null when done.
   */
  async reencrypt(opts: { after?: string; limit?: number; dryRun?: boolean; clearUndecryptable?: boolean } = {}): Promise<{
    scanned: number;
    current: number;
    reencrypted: number;
    encrypted: number;
    undecryptable: number;
    cleared: number;
    cursor: string | null;
  }> {
    const limit = Math.min(Math.max(opts.limit ?? 200, 1), 1000);
    const rows = Array.from(
      opts.after
        ? this.sql.exec(
            'SELECT subject_id, access_token, refresh_token, dpop_key FROM credentials WHERE subject_id > ? ORDER BY subject_id LIMIT ?',
            opts.after,
            limit,
          )
        : this.sql.exec('SELECT subject_id, access_token, refresh_token, dpop_key FROM credentials ORDER BY subject_id LIMIT ?', limit),
    ) as any[];

    const counts = { scanned: rows.length, current: 0, reencrypted: 0, encrypted: 0, undecryptable: 0, cleared: 0 };
    for (const row of rows) {
      const updates: Partial<Record<SecretColumn, string | null>> = {};
      for (const column of SECRET_COLUMNS) {
        const { state, value } = await this.cipher.inspect(row[column], aad(row.subject_id, column));
        if (state === 'current') counts.current++;
        else if (state === 'previous' || state === 'plaintext') {
          if (state === 'previous') counts.reencrypted++;
          else counts.encrypted++;
          if (!opts.dryRun) updates[column] = await this.encryptValue(value, row.subject_id, column);
        } else if (state === 'undecryptable') {
          counts.undecryptable++;
          if (opts.clearUndecryptable && !opts.dryRun) {
            updates[column] = null;
            counts.cleared++;
          }
        }
      }
      const columns = Object.keys(updates) as SecretColumn[];
      if (columns.length) {
        // Only where the row still holds what was read: encrypting awaits, and a login that stored new
        // tokens meanwhile must not be overwritten with the old ones. A skipped row is picked up by the next run.
        this.sql.exec(
          `UPDATE credentials SET ${columns.map((c) => `${c} = ?`).join(', ')} WHERE subject_id = ? AND ${columns.map((c) => `${c} IS ?`).join(' AND ')}`,
          ...columns.map((c) => updates[c] ?? null),
          row.subject_id,
          ...columns.map((c) => row[c] ?? null),
        );
      }
    }
    const cursor = rows.length === limit ? (rows[rows.length - 1].subject_id as string) : null;
    return { ...counts, cursor };
  }

  async delete(subjectId: string): Promise<{ success: boolean }> {
    this.sql.exec('DELETE FROM credentials WHERE subject_id = ?', subjectId);
    return { success: true };
  }
}
