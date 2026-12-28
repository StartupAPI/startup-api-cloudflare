import { DEFAULT_USERS_PATH } from '../usersPath';
import { DurableObject } from 'cloudflare:workers';
import { deleteR2Prefix, isMarkedDeleted, markDeleted } from './deleted';
import { initPlans } from '../billing/plansConfig';
import { Plan } from '../billing/Plan';
import { MockPaymentEngine } from '../billing/PaymentEngine';
import { StartupAPIEnv } from '../StartupAPIEnv';
import { isAdmin } from '../handlers/utils';
import { ACCOUNT_NAME_MAX_LENGTH, AccountInfoSchema, MemberSchema } from '../schemas/account';
import { BillingStateSchema } from '../schemas/billing';
import { INVITATION_LOG_SIZE_DEFAULT } from '../schemas/config';
import type { AccountInfo, Member } from '../schemas/account';
import type { BillingState } from '../schemas/billing';

/** Cryptographically random base64url token. */
function randomToken(byteLength: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(byteLength));
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * A Durable Object representing an Account (Tenant).
 * This class handles account-specific data, settings, and memberships.
 */
/** An invitation as the account's admins see it: who it was for and what became of it. Never the secret. */
export type InvitationRecord = {
  id: string;
  role: number;
  /** The invitee as the inviting admin wrote it down; null when they left it out. */
  name: string | null;
  email: string | null;
  status: 'pending' | 'accepted' | 'revoked' | 'expired';
  created_by: string;
  created_at: number;
  expires_at: number;
  accepted_by: string | null;
  accepted_at: number | null;
  revoked_by: string | null;
  revoked_at: number | null;
};

export class AccountDO extends DurableObject {
  static ROLE_USER = 0;
  static ROLE_ADMIN = 1;
  /**
   * How many invitations the log keeps and the list shows, unless the app configures another number
   * (`invitations.log_size`). It is also the most invitations that can be open at one time, so every
   * open one is on the list.
   */
  static INVITATION_LOG_SIZE = INVITATION_LOG_SIZE_DEFAULT;

  sql: SqlStorage;
  paymentEngine: MockPaymentEngine;

  constructor(state: DurableObjectState, env: StartupAPIEnv) {
    super(state, env);
    this.sql = state.storage.sql;
    this.paymentEngine = new MockPaymentEngine();

    // Initialize plans if not already done
    if (!Plan.isInitialized()) {
      initPlans();
    }

    this.initSchema();

    // Ensure the single row exists (a deleted account has none).
    this.gone = isMarkedDeleted(this.sql);
    if (!this.gone) this.sql.exec('INSERT OR IGNORE INTO account_info (id, plan) VALUES (1, "free")');
  }

  /** Create the tables. Also run after the account is wiped, so reads answer "nothing" instead of failing. */
  private initSchema(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS account_info (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        name TEXT,
        plan TEXT,
        billing TEXT,
        personal INTEGER
      );

      CREATE TABLE IF NOT EXISTS members (
        user_id TEXT PRIMARY KEY,
        role INTEGER,
        joined_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS account_features (
        feature_id TEXT PRIMARY KEY,
        enabled_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS invitations (
        id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        role INTEGER NOT NULL,
        created_by TEXT,
        created_at INTEGER,
        expires_at INTEGER,
        used_by TEXT,
        used_at INTEGER,
        invitee_name TEXT,
        invitee_email TEXT,
        revoked_at INTEGER,
        revoked_by TEXT
      );
    `);

    // Invitation tables created before these columns existed.
    const invitationColumns = new Set(Array.from(this.sql.exec('PRAGMA table_info(invitations)')).map((c: any) => c.name));
    for (const [column, type] of [
      ['invitee_name', 'TEXT'],
      ['invitee_email', 'TEXT'],
      ['revoked_at', 'INTEGER'],
      ['revoked_by', 'TEXT'],
    ]) {
      if (!invitationColumns.has(column)) this.sql.exec(`ALTER TABLE invitations ADD COLUMN ${column} ${type}`);
    }
  }

  /** True once this account's data was deleted (see `src/storage/deleted.ts`). */
  private gone = false;
  /** True while `delete()` runs. */
  private deleting = false;

  /**
   * Every method that adds or changes something calls this first: a deleted account, or one being
   * deleted, takes no members, invitations, plan or feature. Removing a member is not refused, so a
   * user who is being deleted can always leave.
   */
  private assertLive(): void {
    if (this.gone || this.deleting) throw new Error('This account was deleted');
  }

  async getImage(key: string): Promise<{ value: ArrayBuffer; mime_type: string } | null> {
    const r2Key = `account/${this.ctx.id.toString()}/${key}`;
    const object = await this.env.IMAGE_STORAGE.get(r2Key);
    if (!object) return null;
    return {
      value: await object.arrayBuffer(),
      mime_type: object.httpMetadata?.contentType || 'image/jpeg',
    };
  }

  async storeImage(key: string, value: ArrayBuffer, mime_type: string): Promise<{ success: boolean }> {
    // An upload that was in flight while the account was deleted must not put a public image back.
    if (this.gone || this.deleting) throw new Error('This account was deleted');
    const r2Key = `account/${this.ctx.id.toString()}/${key}`;
    await this.env.IMAGE_STORAGE.put(r2Key, value, {
      httpMetadata: { contentType: mime_type },
    });
    // The deletion may have started while the upload was being written, after it listed the images.
    if (this.gone || this.deleting) {
      await this.env.IMAGE_STORAGE.delete(r2Key);
      throw new Error('This account was deleted');
    }
    return { success: true };
  }

  async deleteImage(key: string): Promise<{ success: boolean }> {
    const r2Key = `account/${this.ctx.id.toString()}/${key}`;
    await this.env.IMAGE_STORAGE.delete(r2Key);
    return { success: true };
  }

  async getInfo(): Promise<AccountInfo> {
    try {
      const result = this.sql.exec('SELECT * FROM account_info WHERE id = 1');
      const row = result.next().value as any;
      if (!row) return {};

      return AccountInfoSchema.parse({
        name: row.name,
        plan: row.plan,
        personal: row.personal === 1,
        billing: row.billing ? JSON.parse(row.billing) : undefined,
      });
    } catch (_e) {
      return {};
    }
  }

  async updateInfo(data: Record<string, any>): Promise<{ success: boolean }> {
    this.assertLive();
    try {
      const validatedData = AccountInfoSchema.partial().parse(data);
      const updates: string[] = [];
      const values: any[] = [];

      if ('name' in validatedData) {
        updates.push('name = ?');
        values.push(typeof validatedData.name === 'string' ? validatedData.name.substring(0, ACCOUNT_NAME_MAX_LENGTH) : validatedData.name);
      }
      if ('plan' in validatedData) {
        updates.push('plan = ?');
        values.push(validatedData.plan);
      }
      if ('personal' in validatedData) {
        updates.push('personal = ?');
        values.push(validatedData.personal ? 1 : 0);
      }

      if (updates.length > 0) {
        this.ctx.storage.transactionSync(() => {
          this.sql.exec(`UPDATE account_info SET ${updates.join(', ')} WHERE id = 1`, ...values);

          // If plan is updated manually (e.g. via Admin API), update billing state too
          if ('plan' in data) {
            const currentState = this.getBillingState();
            if (currentState.plan_slug !== data.plan) {
              const newState: BillingState = {
                ...currentState,
                plan_slug: data.plan,
              };
              this.sql.exec('UPDATE account_info SET billing = ? WHERE id = 1', JSON.stringify(newState));
            }
          }
        });
      }
      return { success: true };
    } catch (e) {
      throw new Error(e instanceof Error ? e.message : String(e));
    }
  }

  /**
   * The names of the account's admins, and nothing else about them. This is all a member who is not
   * an admin is shown about the other members: who to ask when something needs changing.
   */
  async getAdminNames(): Promise<string[]> {
    const admins = Array.from(this.sql.exec('SELECT user_id FROM members WHERE role = ? ORDER BY joined_at', AccountDO.ROLE_ADMIN)) as {
      user_id: string;
    }[];
    const names = await Promise.all(
      admins.map(async ({ user_id }): Promise<string> => {
        try {
          const profile = await this.env.USER.get(this.env.USER.idFromString(user_id)).getProfile();
          return typeof profile.name === 'string' ? profile.name.trim() : '';
        } catch (_e) {
          return '';
        }
      }),
    );
    return names.filter((name) => name !== '');
  }

  /** The members, each with a picture URL under `usersPath` (the caller's USERS_PATH) when they have an avatar. */
  async getMembers(usersPath: string = DEFAULT_USERS_PATH): Promise<Member[]> {
    const result = Array.from(this.sql.exec('SELECT user_id, role, joined_at FROM members'));
    const membersWithNames = await Promise.all(
      result.map(async (m: any) => {
        try {
          const userStub = this.env.USER.get(this.env.USER.idFromString(m.user_id));
          const profile = await userStub.getProfile();
          const image = await userStub.getImage('avatar');

          let picture = profile.picture || null;
          if (image) {
            picture = `${usersPath}api/users/${m.user_id}/avatar`;
          } else {
            picture = null;
          }

          return MemberSchema.parse({
            ...m,
            name: profile.name || 'Unknown User',
            picture: picture,
          });
        } catch (_e) {
          return MemberSchema.parse({ ...m, name: 'Unknown User', picture: null });
        }
      }),
    );
    return membersWithNames;
  }

  async addMember(user_id: string, role: number): Promise<{ success: boolean }> {
    this.assertLive();
    const now = Date.now();

    // Update Account DO
    this.sql.exec('INSERT OR REPLACE INTO members (user_id, role, joined_at) VALUES (?, ?, ?)', user_id, role, now);
    // Re-adding an admin with another role (the system-admin API) is a demotion too.
    if (role !== AccountDO.ROLE_ADMIN) this.revokeInvitationsCreatedBy(user_id);
    await this.afterMemberAdded(user_id, role);
    return { success: true };
  }

  /** Sync a newly added member to the SystemDO count and the member's UserDO. */
  private async afterMemberAdded(user_id: string, role: number): Promise<void> {
    // Update SystemDO index
    await this.syncMemberCount();

    // Sync with User DO
    try {
      const userStub = this.env.USER.get(this.env.USER.idFromString(user_id));
      await userStub.addMembership(this.ctx.id.toString(), role, false);
    } catch (_e) {
      console.error('Failed to sync membership to UserDO', _e);
    }
  }

  /**
   * The member's role in this account, or null when they are not a member. This table is the record:
   * the copy of memberships in each UserDO is only an index of which accounts to ask, and its sync can
   * fail or lose a race, so every decision about an account asks here (`src/accounts/membership.ts`).
   *
   * `mirroredRole` is what the caller read from the member's UserDO copy (undefined when it read none).
   * When it differs, the copy is corrected (or the entry removed) while no other request runs in this
   * account, so a member added at the same time is not removed by mistake.
   */
  async memberRole(userId: string, mirroredRole?: number): Promise<number | null> {
    const role = this.readMemberRole(userId);
    if (mirroredRole === undefined || mirroredRole === role) return role;

    return this.ctx.blockConcurrencyWhile(async () => {
      const current = this.readMemberRole(userId);
      try {
        const userStub = this.env.USER.get(this.env.USER.idFromString(userId));
        if (current === null) await userStub.deleteMembership(this.ctx.id.toString());
        else await userStub.updateMembershipRole(this.ctx.id.toString(), current);
      } catch (_e) {
        console.error('Failed to correct the UserDO membership copy');
      }
      return current;
    });
  }

  private readMemberRole(userId: string): number | null {
    try {
      const row = this.sql.exec('SELECT role FROM members WHERE user_id = ?', userId).next().value as any;
      return row ? Number(row.role) : null;
    } catch (e) {
      // A deleted account (delete() wipes storage) has no members table until the object restarts.
      if (e instanceof Error && e.message.includes('no such table')) return null;
      throw e;
    }
  }

  async getMemberCount(): Promise<number> {
    const row = this.sql.exec('SELECT COUNT(*) AS count FROM members').next().value as any;
    return row ? Number(row.count) : 0;
  }

  // Invitations: a single-use secret link an account admin hands to someone. Only a hash of the secret
  // is stored, so the stored rows can't be turned back into working links.

  /**
   * Create an invitation; returns the secret token, which is shown once and never stored.
   * `invitee` is the inviting admin's own note of who the link is for, so the list of invitations
   * shows who has accepted and who hasn't. It is never used to decide who may accept.
   */
  async createInvitation(
    role: number,
    createdBy: string,
    ttlMs: number,
    invitee: { name?: string | null; email?: string | null } = {},
    limits: { maxMembers: number; logSize?: number },
  ): Promise<{ id: string; token: string; role: number; expires_at: number } | { limit: number; open: number; spots: number }> {
    this.assertLive();
    const token = randomToken(32);
    const id = randomToken(9);
    const tokenHash = await sha256Hex(token);
    // From here to the insert nothing is awaited, so concurrent requests can't each count the same
    // free slot and go over the limit together.
    const now = Date.now();
    const expiresAt = now + ttlMs;
    const logSize = limits.logSize ?? AccountDO.INVITATION_LOG_SIZE;
    const allowed = this.openInvitationLimit(limits.maxMembers, logSize, now);
    if (allowed.open >= allowed.limit) return allowed;
    this.pruneInvitationLog(logSize);
    this.sql.exec(
      'INSERT INTO invitations (id, token_hash, role, created_by, created_at, expires_at, invitee_name, invitee_email) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      id,
      tokenHash,
      role,
      createdBy,
      now,
      expiresAt,
      invitee.name || null,
      invitee.email || null,
    );
    return { id, token, role, expires_at: expiresAt };
  }

  /**
   * How many invitations may be open: one per open spot (the plan's `maxMembers` less the members the
   * account has), and never more than the log holds, so a plan with a huge member limit can't fill
   * the account with open links. An invitation past the open spots could not be accepted anyway.
   */
  private openInvitationLimit(maxMembers: number, logSize: number, now: number): { limit: number; open: number; spots: number } {
    const members = (this.sql.exec('SELECT COUNT(*) AS count FROM members').one() as { count: number }).count;
    const spots = Number.isFinite(maxMembers) ? Math.max(0, Math.floor(maxMembers) - members) : 0;
    return { limit: Math.min(spots, logSize), open: this.countOpenInvitations(now), spots };
  }

  /** What `createInvitation` would decide now, for the page that offers the button. */
  async invitationLimit(
    maxMembers: number,
    logSize: number = AccountDO.INVITATION_LOG_SIZE,
  ): Promise<{ limit: number; open: number; spots: number }> {
    return this.openInvitationLimit(maxMembers, logSize, Date.now());
  }

  /** Invitations that still work: not accepted, revoked or expired, and made by someone who can still invite. */
  private countOpenInvitations(now: number): number {
    const rows = Array.from(
      this.sql.exec('SELECT created_by FROM invitations WHERE used_at IS NULL AND revoked_at IS NULL AND expires_at > ?', now),
    ) as { created_by: string | null }[];
    return rows.filter((row) => this.creatorCanStillInvite(row.created_by)).length;
  }

  /**
   * Keep the table from growing without end: an admin can create and revoke invitations for ever. The
   * list shows the latest `logSize`; older rows that are no longer open can never be seen again, so
   * they are removed. An open invitation is never removed.
   */
  private pruneInvitationLog(logSize: number): void {
    this.sql.exec(
      `DELETE FROM invitations
       WHERE (used_at IS NOT NULL OR revoked_at IS NOT NULL OR expires_at <= ?)
         AND id NOT IN (SELECT id FROM invitations ORDER BY created_at DESC LIMIT ?)`,
      Date.now(),
      logSize,
    );
  }

  /**
   * The log of invitations, newest first (the latest `logSize`), without the secrets: pending,
   * accepted, revoked and expired ones, so an admin can see who joined and who hasn't. Older rows are
   * removed once they are no longer open.
   */
  async listInvitations(logSize: number = AccountDO.INVITATION_LOG_SIZE): Promise<InvitationRecord[]> {
    const now = Date.now();
    // Open invitations first, so one that still works is always listed (and can be revoked), however
    // many newer rows there are; then the result is put back in order, newest first.
    const rows = Array.from(
      this.sql.exec(
        `SELECT id, role, created_by, created_at, expires_at, used_by, used_at, revoked_by, revoked_at, invitee_name, invitee_email
         FROM invitations
         ORDER BY (used_at IS NULL AND revoked_at IS NULL AND expires_at > ?) DESC, created_at DESC
         LIMIT ?`,
        now,
        logSize,
      ),
    ) as any[];
    rows.sort((a, b) => b.created_at - a.created_at);
    return rows.map((row: any) => ({
      id: row.id,
      role: row.role,
      name: row.invitee_name ?? null,
      email: row.invitee_email ?? null,
      // An open link whose creator can no longer invite doesn't work, so it isn't listed as pending.
      status: row.used_at
        ? 'accepted'
        : row.revoked_at
          ? 'revoked'
          : row.expires_at <= now
            ? 'expired'
            : this.creatorCanStillInvite(row.created_by)
              ? 'pending'
              : 'revoked',
      created_by: row.created_by,
      created_at: row.created_at,
      expires_at: row.expires_at,
      accepted_by: row.used_by ?? null,
      accepted_at: row.used_at ?? null,
      revoked_by: row.revoked_by ?? null,
      revoked_at: row.revoked_at ?? null,
    }));
  }

  /**
   * Revoke a pending invitation: its link stops working. The row is kept and marked, since the list
   * is a log of every invitation. Accepted, expired and already revoked ones are left as they are
   * (`success` is false).
   */
  async revokeInvitation(id: string, revokedBy?: string): Promise<{ success: boolean }> {
    this.assertLive();
    const now = Date.now();
    const result = this.sql.exec(
      'UPDATE invitations SET revoked_at = ?, revoked_by = ? WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?',
      now,
      revokedBy ?? null,
      id,
      now,
    );
    return { success: result.rowsWritten > 0 };
  }

  /** The pending invitation for a token, or null when it is unknown, used, revoked or expired. */
  async getInvitation(token: string): Promise<{ id: string; role: number; expires_at: number } | null> {
    const row = this.sql
      .exec(
        'SELECT id, role, expires_at, created_by FROM invitations WHERE token_hash = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?',
        await sha256Hex(token),
        Date.now(),
      )
      .next().value as any;
    if (!row || !this.creatorCanStillInvite(row.created_by)) return null;
    return { id: row.id, role: row.role, expires_at: row.expires_at };
  }

  /**
   * Accept an invitation for `userId`. The checks and the insert run without awaiting in between, so
   * concurrent acceptances can't push the account past `maxMembers` or use one invitation twice.
   */
  async acceptInvitation(
    token: string,
    userId: string,
    maxMembers: number,
  ): Promise<{ status: 'joined' | 'already_member' | 'invalid' | 'full'; role?: number }> {
    this.assertLive();
    const tokenHash = await sha256Hex(token);
    const now = Date.now();
    const invite = this.sql
      .exec(
        'SELECT id, role, created_by FROM invitations WHERE token_hash = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?',
        tokenHash,
        now,
      )
      .next().value as any;
    if (!invite || !this.creatorCanStillInvite(invite.created_by)) return { status: 'invalid' };

    const existing = this.sql.exec('SELECT role FROM members WHERE user_id = ?', userId).next().value as any;
    if (existing) return { status: 'already_member', role: existing.role };

    const count = (this.sql.exec('SELECT COUNT(*) AS count FROM members').next().value as any).count as number;
    if (count >= maxMembers) return { status: 'full' };

    this.sql.exec('INSERT INTO members (user_id, role, joined_at) VALUES (?, ?, ?)', userId, invite.role, now);
    this.sql.exec('UPDATE invitations SET used_by = ?, used_at = ? WHERE id = ?', userId, now, invite.id);
    await this.afterMemberAdded(userId, invite.role);
    return { status: 'joined', role: invite.role };
  }

  /**
   * Whether the invitation's creator can still vouch for it: an admin of this account, or a system
   * admin (`ADMIN_IDS`, who may not be a member). Checked when an invitation is shown or accepted, so
   * one made by someone who has since left or been demoted grants nothing, including invitations made
   * before removal revoked them, or through any path that misses the revocation.
   */
  private creatorCanStillInvite(createdBy: string | null): boolean {
    if (!createdBy) return false;
    const creator = this.sql.exec('SELECT role FROM members WHERE user_id = ?', createdBy).next().value as any;
    return creator?.role === AccountDO.ROLE_ADMIN || isAdmin({ id: createdBy }, this.env as StartupAPIEnv);
  }

  /**
   * Revoke the pending invitations `userId` created. An invitation carries its creator's authority, so
   * it must not outlive it: a removed or demoted admin could otherwise rejoin, as an admin, through a
   * link made beforehand.
   */
  private revokeInvitationsCreatedBy(userId: string): void {
    const now = Date.now();
    this.sql.exec(
      'UPDATE invitations SET revoked_at = ?, revoked_by = NULL WHERE created_by = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?',
      now,
      userId,
      now,
    );
  }

  async updateMemberRole(userId: string, role: number): Promise<{ success: boolean }> {
    this.assertLive();
    this.sql.exec('UPDATE members SET role = ? WHERE user_id = ?', role, userId);
    if (role !== AccountDO.ROLE_ADMIN) this.revokeInvitationsCreatedBy(userId);

    // Sync with User DO
    try {
      const userStub = this.env.USER.get(this.env.USER.idFromString(userId));
      // Only the role: re-adding the membership would also clear which account is current.
      await userStub.updateMembershipRole(this.ctx.id.toString(), role);
    } catch (_e) {
      console.error('Failed to sync membership role to UserDO', _e);
    }

    return { success: true };
  }

  async removeMember(userId: string): Promise<{ success: boolean }> {
    this.sql.exec('DELETE FROM members WHERE user_id = ?', userId);
    this.revokeInvitationsCreatedBy(userId);

    // Update SystemDO index
    await this.syncMemberCount();

    // Sync with User DO
    try {
      const userStub = this.env.USER.get(this.env.USER.idFromString(userId));
      await userStub.deleteMembership(this.ctx.id.toString());
    } catch (_e) {
      console.error('Failed to sync membership removal to UserDO', _e);
    }

    return { success: true };
  }

  /**
   * A user who is being deleted leaves the account. Their own personal account goes with them, when
   * nobody else is in it: it holds their name and picture, and nobody could open it again. Every other
   * account stays, also when it is left with no members, so a system admin can see and delete it.
   *
   * Throws when the personal account could not be deleted, so the user's deletion stops and is
   * tried again; calling this again, also on an account that is already wiped, finishes the job.
   */
  async removeDeletedUser(userId: string): Promise<{ success: boolean; account_deleted: boolean }> {
    // One step with no await: nobody can join between the count and the start of the deletion.
    let own = this.gone;
    if (!this.gone) {
      const info = this.sql.exec('SELECT personal FROM account_info WHERE id = 1').next().value as any;
      this.sql.exec('DELETE FROM members WHERE user_id = ?', userId);
      this.revokeInvitationsCreatedBy(userId);
      const left = (this.sql.exec('SELECT COUNT(*) as count FROM members').next().value as any).count as number;
      own = info?.personal === 1 && left === 0;
      if (own) this.deleting = true;
    }

    if (own) {
      // The same path as an admin deleting the account: the account wipes itself, then its rows in
      // the admin list go. Deleting an account that is already wiped succeeds.
      const systemStub = this.env.SYSTEM.get(this.env.SYSTEM.idFromName('global'));
      try {
        await systemStub.deleteAccount(this.ctx.id.toString());
      } finally {
        this.deleting = false;
      }
    } else {
      await this.syncMemberCount();
    }

    try {
      const userStub = this.env.USER.get(this.env.USER.idFromString(userId));
      await userStub.deleteMembership(this.ctx.id.toString());
    } catch (_e) {
      console.error('Failed to sync membership removal to UserDO', _e);
    }

    return { success: true, account_deleted: own };
  }

  private async syncMemberCount(): Promise<void> {
    try {
      const result = this.sql.exec('SELECT COUNT(*) as count FROM members');
      const row = result.next().value as any;
      const count = row ? row.count : 0;

      const systemStub = this.env.SYSTEM.get(this.env.SYSTEM.idFromName('global'));
      await systemStub.updateMemberCount(this.ctx.id.toString(), count);
    } catch (_e) {
      console.error('Failed to update member count in SystemDO', _e);
    }
  }

  // Feature flags: this DO stores account overrides; resolution runs in the worker (src/features/resolve.ts).

  /** The account's plan slug and feature overrides, in one call for feature resolution. */
  async getFeatureContext(): Promise<{ plan: string | null; features: string[] }> {
    const row = this.sql.exec('SELECT plan FROM account_info WHERE id = 1').next().value as any;
    const features = Array.from(this.sql.exec('SELECT feature_id FROM account_features')).map((r: any) => r.feature_id as string);
    return { plan: row?.plan ?? null, features };
  }

  async setFeatureOverride(featureId: string, enabled: boolean): Promise<{ success: boolean }> {
    this.assertLive();
    if (enabled) {
      this.sql.exec('INSERT OR IGNORE INTO account_features (feature_id, enabled_at) VALUES (?, ?)', featureId, Date.now());
    } else {
      this.sql.exec('DELETE FROM account_features WHERE feature_id = ?', featureId);
    }

    // Update SystemDO index (usage counts)
    try {
      const systemStub = this.env.SYSTEM.get(this.env.SYSTEM.idFromName('global'));
      await systemStub.setFeatureIndex('account', this.ctx.id.toString(), featureId, enabled);
    } catch (_e) {
      console.error('Failed to update feature index in SystemDO', _e);
    }

    return { success: true };
  }

  /**
   * Delete the account. Every member is told first, so nobody keeps a membership of an account that
   * is gone; if one can't be reached the deletion stops with an error and nothing is wiped, so
   * deleting again retries. Then the images (every page of them), then storage, then the marker.
   */
  async delete(): Promise<{ success: boolean }> {
    this.deleting = true;
    try {
      const members = Array.from(this.sql.exec('SELECT user_id FROM members')) as { user_id: string }[];
      let failed = 0;
      for (const member of members) {
        try {
          const userStub = this.env.USER.get(this.env.USER.idFromString(member.user_id));
          await userStub.deleteMembership(this.ctx.id.toString());
        } catch (_e) {
          failed++;
          console.error(`Failed to notify UserDO ${member.user_id} of account deletion`, _e);
        }
      }
      if (failed > 0) {
        throw new Error(`Could not remove ${failed} member(s) from the account. The account was not deleted; try again.`);
      }

      await deleteR2Prefix(this.env.IMAGE_STORAGE, `account/${this.ctx.id.toString()}/`);

      await this.ctx.storage.deleteAll();
      this.gone = true;
      // The wipe took the tables too. Put empty ones back, so reads answer "nothing" and deleting
      // again (an admin retrying after the index was not updated) succeeds.
      this.initSchema();
      markDeleted(this.sql);
    } finally {
      this.deleting = false;
    }

    return { success: true };
  }

  // Billing Implementation

  private getBillingState(): BillingState {
    try {
      const result = this.sql.exec('SELECT billing FROM account_info WHERE id = 1');
      const row = result.next().value as any;
      if (row && row.billing) {
        return BillingStateSchema.parse(JSON.parse(row.billing));
      }
    } catch (_e) {
      // ignore
    }
    return {
      plan_slug: 'free',
      status: 'active',
    };
  }

  private async setBillingState(state: BillingState): Promise<void> {
    this.ctx.storage.transactionSync(() => {
      this.sql.exec('UPDATE account_info SET billing = ?, plan = ? WHERE id = 1', JSON.stringify(state), state.plan_slug);
    });

    // Update SystemDO index
    try {
      const systemStub = this.env.SYSTEM.get(this.env.SYSTEM.idFromName('global'));
      await systemStub.updateAccountIndex(this.ctx.id.toString(), { plan: state.plan_slug });
    } catch (_e) {
      console.error('Failed to update account index in SystemDO', _e);
    }
  }

  async getBillingInfo(): Promise<{ state: BillingState; plan_details: any }> {
    const state = this.getBillingState();
    const plan = Plan.get(state.plan_slug);

    // Create a serializable version of the plan
    const planDetails = plan
      ? {
          slug: plan.slug,
          name: plan.name,
          capabilities: plan.capabilities,
          features: plan.features,
          downgrade_to_slug: plan.downgrade_to_slug,
          grace_period: plan.grace_period,
          schedules: plan.schedules.map((s) => ({
            charge_amount: s.charge_amount,
            charge_period: s.charge_period,
            is_default: s.is_default,
          })),
        }
      : null;

    return {
      state,
      plan_details: planDetails,
    };
  }

  async subscribe(plan_slug: string, schedule_idx: number = 0): Promise<{ success: boolean; state: BillingState }> {
    this.assertLive();
    const plan = Plan.get(plan_slug);

    if (!plan) {
      throw new Error('Plan not found');
    }

    const currentState = this.getBillingState();

    // Call hook if changing plans (simplification)
    if (currentState.plan_slug !== plan_slug) {
      if (currentState.plan_slug) {
        const oldPlan = Plan.get(currentState.plan_slug);
        if (oldPlan?.account_deactivate_hook) {
          await oldPlan.account_deactivate_hook(this.ctx.id.toString());
        }
      }
      if (plan.account_activate_hook) {
        await plan.account_activate_hook(this.ctx.id.toString());
      }
    }

    // Setup recurring payment
    try {
      await this.paymentEngine.setupRecurring(this.ctx.id.toString(), plan_slug, schedule_idx);
    } catch (e) {
      throw new Error(`Payment setup failed: ${e instanceof Error ? e.message : String(e)}`);
    }

    const newState: BillingState = {
      ...currentState,
      plan_slug,
      status: 'active',
      schedule_idx,
      next_billing_date: Date.now() + (plan.schedules[schedule_idx]?.charge_period || 30) * 24 * 60 * 60 * 1000,
    };

    await this.setBillingState(newState);

    return { success: true, state: newState };
  }

  async cancelSubscription(): Promise<{ success: boolean; state: BillingState }> {
    this.assertLive();
    const currentState = this.getBillingState();
    const currentPlan = Plan.get(currentState.plan_slug);

    if (!currentPlan) {
      throw new Error('No active plan');
    }

    await this.paymentEngine.cancelRecurring(this.ctx.id.toString());

    // Downgrade logic (immediate or scheduled - simplification: scheduled if downgrade_to_slug exists)
    // For this prototype, we'll mark it as canceled and set the next plan if applicable.

    const newState: BillingState = {
      ...currentState,
      status: 'canceled',
      next_plan_slug: currentPlan.downgrade_to_slug,
    };

    await this.setBillingState(newState);

    return { success: true, state: newState };
  }
}
