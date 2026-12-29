import { DurableObject } from 'cloudflare:workers';
import { retryDelayMs } from '../entitlements/backoff';
import { deleteR2Prefix, isMarkedDeleted, markDeleted } from './deleted';
import { sha256Hex } from '../crypto/keys';
import { StartupAPIEnv } from '../StartupAPIEnv';
import { UserProfileSchema } from '../schemas/user';
import type { UserProfile } from '../schemas/user';

/** Safety fallback if a caller does not pass an explicit TTL. Real callers pass the factory-resolved value. */
const DEFAULT_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
/** Renew (extend) a session once less than this fraction of its TTL window remains. */
const SESSION_RENEW_THRESHOLD = 0.5;

/**
 * A Durable Object representing a User.
 * This class handles the storage and management of user profiles,
 * OAuth2 credentials, and login sessions using a SQLite backend.
 */
export class UserDO extends DurableObject {
  sql: SqlStorage;

  /**
   * Initializes the User Durable Object.
   * Sets up the SQLite database schema if it doesn't already exist.
   *
   * @param state - The state of the Durable Object, including storage.
   * @param env - The environment variables and bindings.
   */
  constructor(state: DurableObjectState, env: StartupAPIEnv) {
    super(state, env);
    this.sql = state.storage.sql;
    this.gone = isMarkedDeleted(this.sql);
    this.initSchema();

    this.endLegacySessions();
    this.forgetStoredPictureUrl();
  }

  /** True once this user's data was deleted (see `src/storage/deleted.ts`). */
  private gone: boolean;
  /** True while `delete()` runs: nothing may be written into what is being taken apart. */
  private deleting = false;

  /** Refuse to write into a user that was deleted or is being deleted. */
  private assertLive(): void {
    if (this.gone || this.deleting) throw new Error('This user was deleted');
  }

  private initSchema(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS profile (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        name TEXT,
        email TEXT,
        picture TEXT,
        provider TEXT,
        verified_email INTEGER
      );
      
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        created_at INTEGER,
        expires_at INTEGER,
        meta TEXT
      );

      CREATE TABLE IF NOT EXISTS memberships (
        account_id TEXT PRIMARY KEY,
        role INTEGER,
        is_current INTEGER
      );

      CREATE TABLE IF NOT EXISTS user_credentials (
        provider TEXT NOT NULL,
        subject_id TEXT NOT NULL,
        PRIMARY KEY (provider, subject_id)
      );

      CREATE TABLE IF NOT EXISTS entitlements_cache (
        provider TEXT NOT NULL,
        subject_id TEXT NOT NULL,
        data TEXT,
        checked_at INTEGER,
        PRIMARY KEY (provider, subject_id)
      );

      CREATE TABLE IF NOT EXISTS user_features (
        feature_id TEXT PRIMARY KEY,
        enabled_at INTEGER
      );
    `);

    // The retry schedule for a refresh that did not work, added after the table existed.
    const cacheColumns = new Set(Array.from(this.sql.exec('PRAGMA table_info(entitlements_cache)')).map((c: any) => c.name));
    for (const column of ['retry_at', 'retry_count']) {
      if (!cacheColumns.has(column)) this.sql.exec(`ALTER TABLE entitlements_cache ADD COLUMN ${column} INTEGER`);
    }

    // Ensure the single row exists (a deleted user has no profile).
    if (!this.gone) this.sql.exec('INSERT OR IGNORE INTO profile (id) VALUES (1)');
  }

  /**
   * Whether this id is a user: not deleted, and holding something only a real user has (a login
   * method, a membership or profile data). An id that was never used, or one whose data was wiped
   * before deletions left a marker, has none of these: the constructor gives it empty tables and an
   * empty profile row, which says nothing.
   */
  async exists(): Promise<boolean> {
    if (this.gone || this.deleting) return false;
    if (this.sql.exec('SELECT 1 FROM user_credentials LIMIT 1').toArray().length > 0) return true;
    if (this.sql.exec('SELECT 1 FROM memberships LIMIT 1').toArray().length > 0) return true;
    const profile = this.sql.exec('SELECT name, email, picture, provider FROM profile WHERE id = 1').toArray()[0];
    return !!profile && Object.values(profile).some((value) => value !== null);
  }

  /**
   * The profile used to keep a picture URL: the login provider's own (when the first-login copy of
   * the image failed) or `<USERS_PATH>me/avatar`. The first makes other people's browsers call a
   * server the user chose; the second means "the viewer's avatar", so an admin saw their own picture
   * on someone else's page. Neither is kept any more. The image itself, in the image store, is not
   * touched: a user who has an avatar still has it.
   */
  forgetStoredPictureUrl(): void {
    this.sql.exec('UPDATE profile SET picture = NULL WHERE id = 1 AND picture IS NOT NULL');
  }

  /**
   * Sessions are stored under the SHA-256 of their id. Rows written before that hold the id itself (a
   * UUID, so it has dashes; a hash never does), readable by anyone who could read storage. They are
   * ended when the object starts rather than converted: those users log in again. Lookups are by hash
   * only, so a stored value is never accepted as a session id.
   */
  endLegacySessions(): void {
    this.sql.exec("DELETE FROM sessions WHERE id LIKE '%-%'");
  }

  /**
   * Validates a session ID and returns the user profile if valid.
   *
   * @param sessionId - The sessionId to validate.
   * @returns A Promise resolving to the session status and user profile.
   */
  async validateSession(
    sessionId: string,
    ttlMs?: number,
  ): Promise<{
    valid: boolean;
    profile?: UserProfile;
    credential?: Record<string, any>;
    error?: string;
    renewedExpiresAt?: number;
    impersonator?: string;
    /** SHA-256 of the impersonating admin's own session id (never the id itself). */
    impersonatorSessionHash?: string;
  }> {
    try {
      // Sessions are stored under a hash of their id, and looked up by nothing else.
      const key = await sha256Hex(sessionId);
      const session = this.sql.exec('SELECT * FROM sessions WHERE id = ?', key).next().value as any;

      if (!session) {
        return { valid: false };
      }

      const now = Date.now();
      if (session.expires_at < now) {
        return { valid: false, error: 'Expired' };
      }

      const sessionMeta = session.meta ? JSON.parse(session.meta) : {};
      const impersonator: string | undefined = typeof sessionMeta.impersonator === 'string' ? sessionMeta.impersonator : undefined;

      // Sliding renewal: once less than half the window remains, push the expiry forward. A bump
      // resets "remaining" to the full window, so this writes at most once per ~half-TTL of activity.
      // Impersonation sessions are never renewed: they keep the short lifetime they were created with.
      let renewedExpiresAt: number | undefined;
      if (!impersonator && ttlMs && now > session.expires_at - ttlMs * SESSION_RENEW_THRESHOLD) {
        renewedExpiresAt = now + ttlMs;
        this.sql.exec('UPDATE sessions SET expires_at = ? WHERE id = ?', renewedExpiresAt, key);
      }

      // Get profile data from local 'profile' table
      const profile = await this.getProfile();

      // Determine login context (provider and subject_id)
      const loginProvider = sessionMeta.provider;
      const credential: Record<string, any> = {};

      const sessionSubject = sessionMeta.subject_id;
      if (loginProvider && (typeof sessionSubject === 'string' || typeof sessionSubject === 'number')) {
        // Sessions record the exact login that created them.
        credential.provider = loginProvider;
        credential.subject_id = String(sessionSubject);
      } else if (loginProvider) {
        credential.provider = loginProvider;
        const credResult = this.sql.exec('SELECT subject_id FROM user_credentials WHERE provider = ?', loginProvider);
        const credRow = credResult.next().value as any;
        if (credRow) {
          credential.subject_id = credRow.subject_id;
        }
      } else {
        // Fallback: get first available credential if no provider in session
        const credResult = this.sql.exec('SELECT provider, subject_id FROM user_credentials LIMIT 1');
        const credRow = credResult.next().value as any;
        if (credRow) {
          credential.provider = credRow.provider;
          credential.subject_id = credRow.subject_id;
        }
      }

      // Ensure the ID is set
      profile.id = this.ctx.id.toString();

      return {
        valid: true,
        profile,
        credential,
        renewedExpiresAt,
        impersonator,
        impersonatorSessionHash:
          impersonator && typeof sessionMeta.impersonator_session_hash === 'string' ? sessionMeta.impersonator_session_hash : undefined,
      };
    } catch (_e) {
      return { valid: false };
    }
  }

  /**
   * Retrieves the user's profile data.
   *
   * @returns A Promise resolving to the user profile.
   */
  async getProfile(): Promise<UserProfile> {
    try {
      const result = this.sql.exec('SELECT * FROM profile WHERE id = 1');
      const row = result.next().value as any;
      if (!row) return {};

      return UserProfileSchema.parse({
        // No name stored means no name: the schema coerces to a string, and would turn null into "null".
        name: row.name ?? undefined,
        email: row.email,
        // Never a stored URL (see forgetStoredPictureUrl): callers build the avatar URL themselves.
        picture: null,
        provider: row.provider,
        verified_email: row.verified_email === 1,
      });
    } catch (_e) {
      return {};
    }
  }

  /**
   * Updates the user's profile data.
   * Uses a transaction to ensure atomic updates of multiple fields.
   *
   * @param data - The JSON profile data to update.
   * @returns A Promise resolving to a success or error response.
   */
  async updateProfile(data: Record<string, any>): Promise<{ success: boolean; error?: string }> {
    this.assertLive();
    try {
      const validatedData = UserProfileSchema.partial().parse(data);
      const updates: string[] = [];
      const values: any[] = [];

      if ('name' in validatedData) {
        updates.push('name = ?');
        values.push(validatedData.name);
      }
      if ('email' in validatedData) {
        updates.push('email = ?');
        values.push(validatedData.email);
      }
      // `picture` is accepted and ignored: no URL is stored (see forgetStoredPictureUrl).
      if ('provider' in validatedData) {
        updates.push('provider = ?');
        values.push(validatedData.provider);
      }
      if ('verified_email' in validatedData) {
        updates.push('verified_email = ?');
        values.push(validatedData.verified_email ? 1 : 0);
      }

      if (updates.length > 0) {
        this.ctx.storage.transactionSync(() => {
          this.sql.exec(`UPDATE profile SET ${updates.join(', ')} WHERE id = 1`, ...values);
        });
      }
      return { success: true };
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  async addCredential(provider: string, subject_id: string): Promise<{ success: boolean }> {
    this.assertLive();
    this.sql.exec('INSERT OR REPLACE INTO user_credentials (provider, subject_id) VALUES (?, ?)', provider, subject_id);
    return { success: true };
  }

  /**
   * Read the denormalized entitlements cache for a (provider, subject_id). This is the per-request
   * hot-path read: the proxy already opens this UserDO each request, so no extra DO hop is needed.
   * Returns null when there is no cached entry.
   */
  async getEntitlements(
    provider: string,
    subject_id: string,
  ): Promise<{ data: any; checked_at: number; retry_at: number | null; retry_count: number } | null> {
    const result = this.sql.exec(
      'SELECT data, checked_at, retry_at, retry_count FROM entitlements_cache WHERE provider = ? AND subject_id = ?',
      provider,
      subject_id,
    );
    const row = result.next().value as any;
    if (!row) return null;
    return {
      data: row.data ? JSON.parse(row.data) : null,
      checked_at: row.checked_at ?? 0,
      retry_at: row.retry_at ?? null,
      retry_count: row.retry_count ?? 0,
    };
  }

  /**
   * Take the next turn to refresh these entitlements, if one is due. Returns `claimed: false` when
   * the last attempt was too recent. The check and the update are one step, so of many requests that
   * arrive together only one asks the provider.
   *
   * Taking a turn moves the next one out (a minute after the first, doubling up to an hour): the turn
   * is counted as failed until a refresh stores an answer, which clears the schedule. So an attempt
   * that never reports back (a timeout, a crashed request) still backs off. `checked_at`, the last
   * successful check, is not touched: it alone decides how long the cached value is honored.
   */
  async claimEntitlementRefresh(provider: string, subject_id: string, now: number = Date.now()): Promise<{ claimed: boolean }> {
    // A user that was deleted, or is being deleted, refreshes nothing and gets no rows.
    if (this.gone || this.deleting) return { claimed: false };
    // Only for a login method this user has: no rows for anything else.
    const linked = this.sql.exec('SELECT 1 FROM user_credentials WHERE provider = ? AND subject_id = ?', provider, subject_id).next().value;
    if (!linked) return { claimed: false };
    const row = this.sql
      .exec('SELECT retry_at, retry_count FROM entitlements_cache WHERE provider = ? AND subject_id = ?', provider, subject_id)
      .next().value as { retry_at: number | null; retry_count: number | null } | undefined;
    if (row?.retry_at && now < row.retry_at) return { claimed: false };
    const attempts = Math.min((row?.retry_count ?? 0) + 1, 1000);
    this.sql.exec(
      `INSERT INTO entitlements_cache (provider, subject_id, data, checked_at, retry_at, retry_count) VALUES (?, ?, NULL, NULL, ?, ?)
         ON CONFLICT (provider, subject_id) DO UPDATE SET retry_at = excluded.retry_at, retry_count = excluded.retry_count`,
      provider,
      subject_id,
      now + retryDelayMs(attempts),
      attempts,
    );
    return { claimed: true };
  }

  /**
   * Write-through update of the entitlements cache after a refresh (login / TTL / cron / webhook).
   * `checked_at` is when the provider was asked. Only the newest answer is kept: a refresh that asked
   * before a pledge changed, and finishes after the webhook for that change, must not put the old
   * answer back. `written` is false when a newer answer was already stored.
   */
  async setEntitlements(
    provider: string,
    subject_id: string,
    data: Record<string, any>,
    checked_at: number,
  ): Promise<{ success: boolean; written: boolean }> {
    // Only for a login method this user has: a refresh that was in flight while the user (or the
    // login method) was removed must not leave entitlements behind.
    const linked =
      this.sql.exec('SELECT 1 FROM user_credentials WHERE provider = ? AND subject_id = ?', provider, subject_id).toArray().length > 0;
    if (this.gone || this.deleting || !linked) return { success: false, written: false };
    const result = this.sql.exec(
      // An answer was stored, so the retry schedule starts over.
      `INSERT INTO entitlements_cache (provider, subject_id, data, checked_at, retry_at, retry_count) VALUES (?, ?, ?, ?, NULL, 0)
         ON CONFLICT (provider, subject_id) DO UPDATE SET data = excluded.data, checked_at = excluded.checked_at, retry_at = NULL, retry_count = 0
         WHERE entitlements_cache.checked_at IS NULL OR excluded.checked_at >= entitlements_cache.checked_at`,
      provider,
      subject_id,
      JSON.stringify(data),
      checked_at,
    );
    return { success: true, written: result.rowsWritten > 0 };
  }

  async listCredentials(): Promise<any[]> {
    const credentialsMapping = this.sql.exec('SELECT DISTINCT provider FROM user_credentials');
    const credentials = [];
    for (const row of credentialsMapping) {
      const stub = this.env.CREDENTIAL.get(this.env.CREDENTIAL.idFromName(row.provider as string));
      const providerCreds = await stub.list(this.ctx.id.toString());
      credentials.push(
        ...providerCreds.map((c: any) => ({
          provider: row.provider,
          subject_id: c.subject_id,
          email: c.profile_data?.email,
          handle: c.profile_data?.handle,
          created_at: c.created_at,
        })),
      );
    }
    return credentials;
  }

  /**
   * Bring this user's list of login methods in line with the CredentialDOs, which are the authority on
   * who a provider identity belongs to. The list here is a copy, written after the authority's record,
   * and a row can outlive its record (a removal whose reply was lost). Such a row is dropped, and the
   * sessions its login created end with it. Called before the list is used to decide anything.
   *
   * A provider that can't be asked is left as it is: not knowing is no reason to drop a login method.
   */
  private async reconcileCredentials(): Promise<void> {
    const rows = Array.from(this.sql.exec('SELECT provider, subject_id FROM user_credentials')) as any[];
    const userId = this.ctx.id.toString();
    for (const provider of new Set(rows.map((r) => r.provider as string))) {
      let live: Set<string>;
      try {
        const stub = this.env.CREDENTIAL.get(this.env.CREDENTIAL.idFromName(provider));
        live = new Set((await stub.list(userId)).map((c: any) => String(c.subject_id)));
      } catch (e) {
        console.error('[credentials] could not check login methods against their provider record', e instanceof Error ? e.message : e);
        continue;
      }
      for (const row of rows) {
        if (row.provider !== provider || live.has(String(row.subject_id))) continue;
        this.sql.exec('DELETE FROM user_credentials WHERE provider = ? AND subject_id = ?', row.provider, row.subject_id);
        this.endSessionsOfLogin(row.provider, String(row.subject_id));
      }
    }
  }

  /** End the sessions one login method created (and, from before sessions recorded it, its provider's). */
  private endSessionsOfLogin(provider: string, subjectId: string): void {
    this.sql.exec(
      `DELETE FROM sessions WHERE json_extract(meta, '$.provider') = ?
         AND (CAST(json_extract(meta, '$.subject_id') AS TEXT) = ? OR json_extract(meta, '$.subject_id') IS NULL)`,
      provider,
      subjectId,
    );
  }

  /**
   * Remove one login method: the one with this provider and subject id, never another of the same
   * provider. The sessions that login created end with it, so whoever logged in with it (a compromised
   * provider account, say) loses access. Sessions from before sessions recorded their login's subject
   * end if they came from the same provider.
   */
  async deleteCredential(provider: string, subjectId: string): Promise<{ success: boolean }> {
    // The count below must be of login methods that exist. This list is a copy; ask the authority first.
    await this.reconcileCredentials();

    const result = this.sql.exec('SELECT provider, subject_id FROM user_credentials');
    const all = Array.from(result) as any[];

    if (all.length <= 1) {
      throw new Error('Cannot delete the last credential');
    }

    const cred = all.find((c) => c.provider === provider && String(c.subject_id) === subjectId);
    if (cred) {
      // The count check and this delete run with no await between them, so two removals at the same
      // time can't both pass the check: the second one already sees one login method fewer. (Awaiting
      // the CredentialDO first let both pass and remove the last two, locking the user out.)
      this.sql.exec('DELETE FROM user_credentials WHERE provider = ? AND subject_id = ?', cred.provider, cred.subject_id);
      const stub = this.env.CREDENTIAL.get(this.env.CREDENTIAL.idFromName(cred.provider));
      try {
        await stub.deleteIfOwner(cred.subject_id, this.ctx.id.toString());
      } catch (e) {
        // A call that failed may still have done its work (the reply was lost). Ask the authority what
        // is true now. Only a method that is still this user's there goes back on the list; when it
        // is gone, the removal happened and is finished below. When even that can't be learned, it
        // goes back: the next removal reconciles the list.
        let removed: boolean;
        try {
          const stored = await stub.get(cred.subject_id);
          removed = !stored || String(stored.user_id) !== this.ctx.id.toString();
        } catch {
          removed = false;
        }
        if (!removed) {
          this.sql.exec('INSERT OR REPLACE INTO user_credentials (provider, subject_id) VALUES (?, ?)', cred.provider, cred.subject_id);
          throw e;
        }
      }
      // Sessions end after the credential is gone, never before: a login in flight checks the
      // credential after creating its session (finishLogin), and this order leaves it no gap.
      this.endSessionsOfLogin(cred.provider, String(cred.subject_id));
    }

    return { success: true };
  }

  /**
   * Creates a new login session for the user.
   * Generates a random session ID and sets an expiration `ttlMs` from now.
   *
   * @param meta - Optional metadata to store with the session.
   * @param ttlMs - Session lifetime in milliseconds. Defaults to a 24h safety fallback; callers pass the resolved value.
   * @returns A Promise resolving to a JSON response with the session ID and expiration time.
   */
  async createSession(
    meta?: Record<string, any>,
    ttlMs: number = DEFAULT_SESSION_TTL_MS,
  ): Promise<{ sessionId: string; expiresAt: number }> {
    this.assertLive();
    // Basic session creation
    const sessionId = crypto.randomUUID();
    const now = Date.now();
    const expiresAt = now + ttlMs;

    // Only a hash of the id is stored: the cookie holds the id itself, so reading this table (together
    // with SESSION_SECRET) still isn't enough to mint a working session cookie.
    this.sql.exec(
      'INSERT INTO sessions (id, created_at, expires_at, meta) VALUES (?, ?, ?, ?)',
      await sha256Hex(sessionId),
      now,
      expiresAt,
      meta ? JSON.stringify(meta) : null,
    );

    return { sessionId, expiresAt };
  }

  /**
   * Whether this user still has an unexpired session stored under `sessionHash`. For checking a
   * session that another session was derived from (an admin's session behind an impersonation): the
   * hash must come from server-side storage, never from a request, since it is looked up as stored.
   */
  async hasLiveSessionWithHash(sessionHash: string): Promise<boolean> {
    try {
      const row = this.sql.exec('SELECT expires_at FROM sessions WHERE id = ?', sessionHash).next().value as any;
      return !!row && row.expires_at >= Date.now();
    } catch (_e) {
      return false;
    }
  }

  /**
   * Deletes a login session.
   *
   * @param sessionId - The sessionId to delete.
   * @returns A Promise resolving to a JSON response indicating success.
   */
  async deleteSession(sessionId: string): Promise<{ success: boolean }> {
    try {
      this.sql.exec('DELETE FROM sessions WHERE id = ?', await sha256Hex(sessionId));
    } catch (e) {
      // A deleted user has no tables left, so the session is gone already. Anything else is a delete
      // that did not happen: the caller (logout) must hear about it, not report success.
      if (!(e instanceof Error && e.message.includes('no such table'))) throw e;
    }
    return { success: true };
  }

  async getMemberships(): Promise<any[]> {
    try {
      const result = this.sql.exec('SELECT account_id, role, is_current FROM memberships');
      return Array.from(result);
    } catch (_e) {
      return [];
    }
  }

  /** Whether the copy lists any account: login creates a personal account for a user with none. */
  async hasMemberships(): Promise<boolean> {
    return !!this.sql.exec('SELECT 1 FROM memberships LIMIT 1').next().value;
  }

  async addMembership(account_id: string, role: number, is_current?: boolean): Promise<{ success: boolean }> {
    this.assertLive();
    if (is_current) {
      this.sql.exec('UPDATE memberships SET is_current = 0');
    }

    this.sql.exec(
      'INSERT OR REPLACE INTO memberships (account_id, role, is_current) VALUES (?, ?, ?)',
      account_id,
      role,
      is_current ? 1 : 0,
    );
    return { success: true };
  }

  /** Change the role of an existing membership, keeping which account is current. */
  async updateMembershipRole(account_id: string, role: number): Promise<{ success: boolean }> {
    this.sql.exec('UPDATE memberships SET role = ? WHERE account_id = ?', role, account_id);
    return { success: true };
  }

  async deleteMembership(account_id: string): Promise<{ success: boolean }> {
    this.sql.exec('DELETE FROM memberships WHERE account_id = ?', account_id);
    return { success: true };
  }

  async switchAccount(account_id: string): Promise<{ success: boolean }> {
    // Verify membership exists
    const result = this.sql.exec('SELECT account_id FROM memberships WHERE account_id = ?', account_id);
    const membership = result.next().value;

    if (!membership) {
      throw new Error('Membership not found');
    }

    try {
      this.ctx.storage.transactionSync(() => {
        // Unset current
        this.sql.exec('UPDATE memberships SET is_current = 0');
        // Set new current
        this.sql.exec('UPDATE memberships SET is_current = 1 WHERE account_id = ?', account_id);
      });
      return { success: true };
    } catch (e) {
      throw new Error(e instanceof Error ? e.message : String(e));
    }
  }

  async getCurrentAccount(): Promise<{ account_id: string; role: number } | null> {
    const result = this.sql.exec('SELECT account_id, role FROM memberships WHERE is_current = 1');
    const membership = result.next().value as any;

    if (!membership) {
      // Fallback: Return the first membership if no current is set
      const fallback = this.sql.exec('SELECT account_id, role FROM memberships LIMIT 1');
      const fallbackMembership = fallback.next().value as any;
      if (fallbackMembership) {
        return fallbackMembership;
      }
      return null;
    }

    return membership;
  }

  /** Feature ids explicitly enabled for this user (overrides). Resolution runs in the worker. */
  async getFeatureOverrides(): Promise<string[]> {
    return Array.from(this.sql.exec('SELECT feature_id FROM user_features')).map((r: any) => r.feature_id as string);
  }

  async setFeatureOverride(featureId: string, enabled: boolean): Promise<{ success: boolean }> {
    this.assertLive();
    if (enabled) {
      this.sql.exec('INSERT OR IGNORE INTO user_features (feature_id, enabled_at) VALUES (?, ?)', featureId, Date.now());
    } else {
      this.sql.exec('DELETE FROM user_features WHERE feature_id = ?', featureId);
    }

    // Update SystemDO index (usage counts)
    try {
      const systemStub = this.env.SYSTEM.get(this.env.SYSTEM.idFromName('global'));
      await systemStub.setFeatureIndex('user', this.ctx.id.toString(), featureId, enabled);
    } catch (_e) {
      console.error('Failed to update feature index in SystemDO', _e);
    }

    return { success: true };
  }

  async getImage(key: string): Promise<{ value: ArrayBuffer; mime_type: string } | null> {
    const r2Key = `user/${this.ctx.id.toString()}/${key}`;
    const object = await this.env.IMAGE_STORAGE.get(r2Key);
    if (!object) return null;
    return {
      value: await object.arrayBuffer(),
      mime_type: object.httpMetadata?.contentType || 'image/jpeg',
    };
  }

  /** Whether an image is stored under `key`, without reading it. */
  async hasImage(key: string): Promise<boolean> {
    return (await this.env.IMAGE_STORAGE.head(`user/${this.ctx.id.toString()}/${key}`)) !== null;
  }

  async storeImage(key: string, value: ArrayBuffer, mime_type: string): Promise<{ success: boolean }> {
    // An upload that was in flight while the user was deleted must not put a public image back.
    this.assertLive();
    const r2Key = `user/${this.ctx.id.toString()}/${key}`;
    await this.env.IMAGE_STORAGE.put(r2Key, value, {
      httpMetadata: { contentType: mime_type },
    });
    // The deletion may have started while the upload was being written, after it listed the images.
    if (this.gone || this.deleting) {
      await this.env.IMAGE_STORAGE.delete(r2Key);
      throw new Error('This user was deleted');
    }
    return { success: true };
  }

  async deleteImage(key: string): Promise<{ success: boolean }> {
    const r2Key = `user/${this.ctx.id.toString()}/${key}`;
    await this.env.IMAGE_STORAGE.delete(r2Key);

    return { success: true };
  }

  /**
   * Delete the user. Every step must succeed, in order, before the next: leave every account, remove
   * every login method, delete the images, wipe storage, leave the deleted marker. A step that fails
   * stops the deletion with an error and wipes nothing, so the user is still there and deleting again
   * retries what is left. While it runs, and for good once it is done, nothing can be written into
   * this user (`assertLive`).
   */
  async delete(): Promise<{ success: boolean }> {
    this.deleting = true;
    try {
      // Leave every account first, the same way an account admin removes a member: the account's member
      // list and count drop the user, and the invitations they made stop working. A leftover member row
      // would keep their role, which an invitation they made could hand back to them under a new login.
      // Their own personal account, when nobody else is in it, is deleted there too.
      const memberships = Array.from(this.sql.exec('SELECT account_id FROM memberships')) as { account_id: string }[];
      let failed = 0;
      for (const { account_id } of memberships) {
        try {
          const accountStub = this.env.ACCOUNT.get(this.env.ACCOUNT.idFromString(account_id));
          await accountStub.removeDeletedUser(this.ctx.id.toString());
        } catch (_e) {
          failed++;
          console.error(`Failed to remove the deleted user from account ${account_id}`, _e);
        }
      }
      if (failed > 0) {
        throw new Error(`Could not remove the user from ${failed} account(s). The user was not deleted; try again.`);
      }

      // Remove every login method. One that stays would map a provider identity to this id, and its
      // next login would come back as the deleted user. Each row goes only after its CredentialDO
      // record is gone, so a retry picks up exactly the ones that are left.
      const credentials = Array.from(this.sql.exec('SELECT provider, subject_id FROM user_credentials')) as {
        provider: string;
        subject_id: string;
      }[];
      for (const { provider, subject_id } of credentials) {
        try {
          const stub = this.env.CREDENTIAL.get(this.env.CREDENTIAL.idFromName(provider));
          await stub.deleteIfOwner(subject_id, this.ctx.id.toString());
          this.sql.exec('DELETE FROM user_credentials WHERE provider = ? AND subject_id = ?', provider, subject_id);
        } catch (_e) {
          failed++;
          console.error(`Failed to delete a ${provider} login method of the deleted user`, _e);
        }
      }
      if (failed > 0) {
        throw new Error(`Could not remove ${failed} login method(s). The user was not deleted; try again.`);
      }

      await deleteR2Prefix(this.env.IMAGE_STORAGE, `user/${this.ctx.id.toString()}/`);

      await this.ctx.storage.deleteAll();
      this.gone = true;
      // The wipe took the tables too. Put empty ones back, so reads answer "nothing" instead of
      // failing, and leave the marker that survives a restart.
      this.initSchema();
      markDeleted(this.sql);
    } finally {
      this.deleting = false;
    }

    return { success: true };
  }
}
