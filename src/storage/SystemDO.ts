import { DurableObject } from 'cloudflare:workers';
import { StartupAPIEnv } from '../StartupAPIEnv';
import { SystemUserSchema } from '../schemas/user';
import { SystemAccountSchema } from '../schemas/account';
import type { SystemUser } from '../schemas/user';
import type { SystemAccount } from '../schemas/account';

/** The accounts-index columns returned to callers (not the unused `status`). */
const ACCOUNT_INDEX_COLUMNS = 'id, name, plan, member_count, created_at';
/** How many users or accounts a list shows at a time. */
export const LIST_PAGE_SIZE = 50;
/** The most rows one list call returns. */
const LIST_MAX_LIMIT = 100;

/** `[limit, offset]` for a list query, whatever was asked for. */
function pageBounds(offset: number, limit: number): [number, number] {
  const whole = (n: number, fallback: number) => (Number.isFinite(n) ? Math.floor(n) : fallback);
  return [Math.min(Math.max(whole(limit, LIST_PAGE_SIZE), 1), LIST_MAX_LIMIT), Math.max(whole(offset, 0), 0)];
}

export class SystemDO extends DurableObject {
  sql: SqlStorage;

  constructor(state: DurableObjectState, env: StartupAPIEnv) {
    super(state, env);
    this.sql = state.storage.sql;

    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        name TEXT,
        email TEXT,
        provider TEXT,
        created_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS accounts (
        id TEXT PRIMARY KEY,
        name TEXT,
        -- Unused: it held an admin-set status that nothing enforced, and a copy of the stub billing
        -- status. Removed until account status is defined; the column is kept so stored values stay.
        status TEXT,
        plan TEXT,
        member_count INTEGER DEFAULT 0,
        created_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS account_features (
        account_id TEXT NOT NULL,
        feature_id TEXT NOT NULL,
        PRIMARY KEY (account_id, feature_id)
      );

      CREATE TABLE IF NOT EXISTS user_features (
        user_id TEXT NOT NULL,
        feature_id TEXT NOT NULL,
        PRIMARY KEY (user_id, feature_id)
      );
    `);
  }

  /**
   * Users, newest first: `limit` of them (1 to 100) starting at `offset`. Lists are read a page at a
   * time; ask for one more than a page shows to learn whether another page follows.
   */
  async listUsers(query?: string, offset: number = 0, limit: number = LIST_PAGE_SIZE): Promise<any[]> {
    let sql = 'SELECT * FROM users';
    const args: any[] = [];

    if (query) {
      sql += ' WHERE name LIKE ? OR email LIKE ?';
      args.push(`%${query}%`, `%${query}%`);
    }

    sql += ' ORDER BY created_at DESC, id LIMIT ? OFFSET ?';
    args.push(...pageBounds(offset, limit));

    const result = this.sql.exec(sql, ...args);
    const users = Array.from(result).map((u: any) => this.withAdminFlag(u));
    return users;
  }

  /** Mark a users-index row with `is_admin` (listed in ADMIN_IDS). */
  private withAdminFlag(u: any): any {
    const adminIds = (this.env.ADMIN_IDS || '').split(',').map((id) => id.trim());
    const isAdmin =
      adminIds.includes(u.id) ||
      (this.env.ENVIRONMENT === 'test' &&
        adminIds.some((id) => {
          try {
            return u.id === this.env.USER.idFromName(id).toString();
          } catch (_e) {
            return false;
          }
        }));
    return { ...u, is_admin: isAdmin };
  }

  /** The users-index rows for these ids (id, name, email, provider, created_at, is_admin). */
  async getUsersByIds(ids: string[]): Promise<any[]> {
    if (ids.length === 0) return [];
    const result = this.sql.exec(`SELECT * FROM users WHERE id IN (${ids.map(() => '?').join(',')})`, ...ids);
    return Array.from(result).map((u: any) => this.withAdminFlag(u));
  }

  /** The accounts-index rows for these ids (id, name, plan, member_count, created_at). */
  async getAccountsByIds(ids: string[]): Promise<any[]> {
    if (ids.length === 0) return [];
    return Array.from(this.sql.exec(`SELECT ${ACCOUNT_INDEX_COLUMNS} FROM accounts WHERE id IN (${ids.map(() => '?').join(',')})`, ...ids));
  }

  async getUser(userId: string): Promise<any> {
    try {
      const userStub = this.env.USER.get(this.env.USER.idFromString(userId));
      const profile = await userStub.getProfile();
      return profile;
    } catch (e) {
      throw new Error(e instanceof Error ? e.message : String(e));
    }
  }

  async registerUser(data: SystemUser): Promise<{ success: boolean }> {
    const validatedData = SystemUserSchema.parse(data);
    const now = Date.now();

    this.sql.exec(
      'INSERT OR REPLACE INTO users (id, name, email, provider, created_at) VALUES (?, ?, ?, ?, ?)',
      validatedData.id,
      validatedData.name,
      validatedData.email || null,
      validatedData.provider || null,
      now,
    );

    return { success: true };
  }

  async deleteUser(userId: string): Promise<{ success: boolean }> {
    // The UserDO first: if it can't leave every account it throws, and the user stays listed so the
    // admin can try again.
    const userStub = this.env.USER.get(this.env.USER.idFromString(userId));
    await userStub.delete();

    this.sql.exec('DELETE FROM users WHERE id = ?', userId);
    this.sql.exec('DELETE FROM user_features WHERE user_id = ?', userId);

    return { success: true };
  }

  async updateUser(userId: string, data: Partial<SystemUser>): Promise<{ success: boolean }> {
    const validatedData = SystemUserSchema.partial().parse(data);
    // Update UserDO
    try {
      const userStub = this.env.USER.get(this.env.USER.idFromString(userId));
      await userStub.updateProfile(validatedData);
    } catch (e) {
      console.error('Failed to update UserDO', e);
    }

    this.updateUserIndexRows(userId, validatedData);

    return { success: true };
  }

  /**
   * Keep the index row in step with a profile the user changed themself, so the admin list and its
   * search show the current name. Only the index: the profile is already written.
   */
  async updateUserIndex(userId: string, data: Pick<Partial<SystemUser>, 'name' | 'email'>): Promise<void> {
    this.updateUserIndexRows(userId, SystemUserSchema.pick({ name: true, email: true }).partial().parse(data));
  }

  private updateUserIndexRows(userId: string, data: Pick<Partial<SystemUser>, 'name' | 'email'>): void {
    const updates: string[] = [];
    const args: any[] = [];
    if (data.name) {
      updates.push('name = ?');
      args.push(data.name);
    }
    if (data.email) {
      updates.push('email = ?');
      args.push(data.email);
    }
    if (updates.length > 0) {
      args.push(userId);
      this.sql.exec(`UPDATE users SET ${updates.join(', ')} WHERE id = ?`, ...args);
    }
  }

  /** Accounts, newest first, a page at a time like {@link listUsers}. */
  async listAccounts(query?: string, offset: number = 0, limit: number = LIST_PAGE_SIZE): Promise<any[]> {
    let sql = `SELECT ${ACCOUNT_INDEX_COLUMNS} FROM accounts`;
    const args: any[] = [];

    if (query) {
      sql += ' WHERE name LIKE ?';
      args.push(`%${query}%`);
    }

    sql += ' ORDER BY created_at DESC, id LIMIT ? OFFSET ?';
    args.push(...pageBounds(offset, limit));

    const result = this.sql.exec(sql, ...args);
    return Array.from(result);
  }

  async getAccount(accountId: string): Promise<any> {
    try {
      const stub = this.env.ACCOUNT.get(this.env.ACCOUNT.idFromString(accountId));
      const info = await stub.getInfo();
      const billing = await stub.getBillingInfo();

      return { ...info, billing };
    } catch (e) {
      throw new Error(e instanceof Error ? e.message : String(e));
    }
  }

  async registerAccount(data: SystemAccount): Promise<{ success: boolean; id: string }> {
    const validatedData = SystemAccountSchema.parse(data);
    let accountIdStr = validatedData.id;
    const accountName = validatedData.name;

    if (!accountIdStr) {
      const id = this.env.ACCOUNT.newUniqueId();
      accountIdStr = id.toString();

      // Initialize AccountDO
      const stub = this.env.ACCOUNT.get(id);
      // The plan goes to the account itself, not only to the index: the account's own record is what
      // its pages, its limits and its features read.
      await stub.updateInfo({
        name: accountName,
        ...(validatedData.plan ? { plan: validatedData.plan } : {}),
      });

      // If owner provided, add them as ADMIN
      if (validatedData.ownerId) {
        await stub.addMember(validatedData.ownerId, 1);
      }
    }

    const now = Date.now();

    this.sql.exec(
      'INSERT OR REPLACE INTO accounts (id, name, plan, member_count, created_at) VALUES (?, ?, ?, ?, ?)',
      accountIdStr,
      accountName,
      validatedData.plan || 'free',
      validatedData.ownerId ? 1 : 0,
      now,
    );

    return { success: true, id: accountIdStr };
  }

  async deleteAccount(accountId: string): Promise<{ success: boolean }> {
    // The AccountDO first: if it can't tell every member or wipe its data it throws, and the account
    // stays listed so the admin can try again. Removing the index rows first would hide an account
    // whose data and memberships are still there.
    const stub = this.env.ACCOUNT.get(this.env.ACCOUNT.idFromString(accountId));
    await stub.delete();

    this.sql.exec('DELETE FROM accounts WHERE id = ?', accountId);
    this.sql.exec('DELETE FROM account_features WHERE account_id = ?', accountId);

    return { success: true };
  }

  async updateMemberCount(accountId: string, count: number): Promise<void> {
    this.sql.exec('UPDATE accounts SET member_count = ? WHERE id = ?', count, accountId);
  }

  async updateAccountIndex(accountId: string, data: Partial<SystemAccount>): Promise<void> {
    this.updateAccountIndexRows(accountId, SystemAccountSchema.partial().parse(data));
  }

  private updateAccountIndexRows(accountId: string, data: Partial<SystemAccount>): void {
    const updates: string[] = [];
    const args: any[] = [];

    if (data.name !== undefined) {
      updates.push('name = ?');
      args.push(data.name);
    }
    if (data.plan !== undefined) {
      updates.push('plan = ?');
      args.push(data.plan);
    }

    if (updates.length > 0) {
      args.push(accountId);
      this.sql.exec(`UPDATE accounts SET ${updates.join(', ')} WHERE id = ?`, ...args);
    }
  }

  async updateAccount(accountId: string, data: Partial<SystemAccount>): Promise<{ success: boolean }> {
    const validatedData = SystemAccountSchema.partial().parse(data);

    // The AccountDO holds the plan that features and member limits are decided on. The index is only
    // a copy for the admin list, so it changes after the account did: a failure here must reach the
    // admin instead of showing a plan the account does not have.
    const stub = this.env.ACCOUNT.get(this.env.ACCOUNT.idFromString(accountId));
    await stub.updateInfo(validatedData);

    // Keep the index update shared with billing-driven plan changes.
    this.updateAccountIndexRows(accountId, validatedData);

    return { success: true };
  }

  /** Mirror of account/user feature overrides, kept for usage counts (the source of truth is in each DO). */
  async setFeatureIndex(kind: 'account' | 'user', entityId: string, featureId: string, enabled: boolean): Promise<void> {
    const [table, column] = kind === 'account' ? ['account_features', 'account_id'] : ['user_features', 'user_id'];
    if (enabled) {
      this.sql.exec(`INSERT OR IGNORE INTO ${table} (${column}, feature_id) VALUES (?, ?)`, entityId, featureId);
    } else {
      this.sql.exec(`DELETE FROM ${table} WHERE ${column} = ? AND feature_id = ?`, entityId, featureId);
    }
  }

  async getTotals(): Promise<{ users: number; accounts: number }> {
    const users = this.sql.exec('SELECT COUNT(*) AS count FROM users').one().count as number;
    const accounts = this.sql.exec('SELECT COUNT(*) AS count FROM accounts').one().count as number;
    return { users, accounts };
  }

  async getFeatureCounts(): Promise<Record<string, { users: number; accounts: number }>> {
    const counts: Record<string, { users: number; accounts: number }> = {};
    for (const row of this.sql.exec('SELECT feature_id, COUNT(*) AS count FROM user_features GROUP BY feature_id')) {
      counts[row.feature_id as string] = { users: row.count as number, accounts: 0 };
    }
    for (const row of this.sql.exec('SELECT feature_id, COUNT(*) AS count FROM account_features GROUP BY feature_id')) {
      const id = row.feature_id as string;
      counts[id] = { users: counts[id]?.users ?? 0, accounts: row.count as number };
    }
    return counts;
  }
}
