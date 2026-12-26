import { env, SELF } from 'cloudflare:test';
import { describe, it, expect, vi } from 'vitest';
import { CookieManager } from '../src/CookieManager';
import { AccountDO } from '../src/storage/AccountDO';
import { images } from './fixtures/images';

// The AccountDO members table is the record; the UserDO copy of memberships is only an index, written
// after the record and best effort. These tests leave the copy stale, as a failed sync, a race or a
// deleted account does, and check that nothing trusts it.
describe('Membership is decided by the account, not the user copy', () => {
  const cookieManager = new CookieManager(env.SESSION_SECRET);

  async function userWithSession() {
    const userId = env.USER.newUniqueId();
    const userIdStr = userId.toString();
    const userStub = env.USER.get(userId);
    const { sessionId } = await userStub.createSession();
    const cookie = `__Host-session_id=${await cookieManager.encrypt(`${sessionId}:${userIdStr}`)}`;
    return { userIdStr, userStub, cookie };
  }

  async function account(name = 'Acme') {
    const accId = env.ACCOUNT.newUniqueId();
    const accStub = env.ACCOUNT.get(accId);
    await accStub.updateInfo({ name });
    return { accIdStr: accId.toString(), accStub };
  }

  /** A removed admin whose UserDO copy still lists the account as admin and current (a failed sync). */
  async function removedAdminWithStaleCopy() {
    const { accIdStr, accStub } = await account();
    const admin = await userWithSession();
    await accStub.addMember(admin.userIdStr, 1);
    await accStub.removeMember(admin.userIdStr);
    await admin.userStub.addMembership(accIdStr, 1, true);
    return { accIdStr, accStub, ...admin };
  }

  it('refuses account admin actions to a removed admin whose copy still says admin', async () => {
    const { accIdStr, cookie } = await removedAdminWithStaleCopy();
    const base = `http://example.com/users/api/me/accounts/${accIdStr}`;
    const json = { Cookie: cookie, 'Content-Type': 'application/json' };

    expect((await SELF.fetch(`${base}/members`, { headers: { Cookie: cookie } })).status).toBe(403);
    expect((await SELF.fetch(base, { headers: { Cookie: cookie } })).status).toBe(403);
    expect((await SELF.fetch(base, { method: 'POST', headers: json, body: JSON.stringify({ name: 'Mine' }) })).status).toBe(403);
    expect((await SELF.fetch(`${base}/invitations`, { headers: { Cookie: cookie } })).status).toBe(403);
    expect((await SELF.fetch(`${base}/invitations`, { method: 'POST', headers: json, body: JSON.stringify({ role: 1 }) })).status).toBe(
      403,
    );
    expect((await SELF.fetch(`${base}/avatar`, { headers: { Cookie: cookie } })).status).toBe(403);
  });

  it('refuses admin actions to a demoted admin whose copy still says admin', async () => {
    const { accIdStr, accStub } = await account();
    const admin = await userWithSession();
    const other = await userWithSession();
    await accStub.addMember(admin.userIdStr, 1);
    await accStub.addMember(other.userIdStr, 0);
    await accStub.updateMemberRole(admin.userIdStr, 0);
    await admin.userStub.updateMembershipRole(accIdStr, 1); // the role sync failed

    const res = await SELF.fetch(`http://example.com/users/api/me/accounts/${accIdStr}/members/${other.userIdStr}`, {
      method: 'DELETE',
      headers: { Cookie: admin.cookie },
    });
    expect(res.status).toBe(403);
    expect((await accStub.getMembers()).map((m: any) => m.user_id)).toContain(other.userIdStr);
  });

  it('does not tell the origin about an account the user was removed from', async () => {
    const { cookie } = await removedAdminWithStaleCopy();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('OK'));
    try {
      const res = await SELF.fetch('http://example.com/some-page', { headers: { Cookie: cookie } });
      expect(res.status).toBe(200);
      const outbound = fetchSpy.mock.calls[fetchSpy.mock.calls.length - 1][0] as Request;
      expect(outbound.headers.get('X-StartupAPI-User-Id')).toBeTruthy();
      expect(outbound.headers.has('X-StartupAPI-Account-Id')).toBe(false);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('falls back to an account the user still belongs to when the current one is stale', async () => {
    const { userIdStr, userStub, cookie } = await removedAdminWithStaleCopy();
    const kept = await account('Kept');
    await kept.accStub.addMember(userIdStr, 0); // copy: not current
    expect((await userStub.getCurrentAccount())?.account_id).not.toBe(kept.accIdStr);

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('OK'));
    try {
      await SELF.fetch('http://example.com/some-page', { headers: { Cookie: cookie } });
      const outbound = fetchSpy.mock.calls[fetchSpy.mock.calls.length - 1][0] as Request;
      expect(outbound.headers.get('X-StartupAPI-Account-Id')).toBe(kept.accIdStr);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('leaves the stale account out of /api/me, the accounts list and the pages, and corrects the copy', async () => {
    const { accIdStr, userStub, cookie } = await removedAdminWithStaleCopy();

    const me = (await (await SELF.fetch('http://example.com/users/api/me', { headers: { Cookie: cookie } })).json()) as any;
    expect(me.account).toBeUndefined();

    const list = (await (await SELF.fetch('http://example.com/users/api/me/accounts', { headers: { Cookie: cookie } })).json()) as any[];
    expect(list.map((a) => a.account_id)).not.toContain(accIdStr);

    const page = await (await SELF.fetch('http://example.com/users/accounts', { headers: { Cookie: cookie } })).text();
    expect(page).not.toContain(accIdStr);

    expect((await userStub.getMemberships()).map((m: any) => m.account_id)).not.toContain(accIdStr);
  });

  it('refuses to switch to an account the user was removed from', async () => {
    const { accIdStr, cookie } = await removedAdminWithStaleCopy();
    const res = await SELF.fetch('http://example.com/users/api/me/accounts/switch', {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ account_id: accIdStr }),
    });
    expect(res.status).toBe(400);
  });

  it('treats a deleted account as gone even when a member copy still lists it', async () => {
    const { accIdStr, accStub } = await account();
    const admin = await userWithSession();
    await accStub.addMember(admin.userIdStr, 1);
    await accStub.delete();
    await admin.userStub.addMembership(accIdStr, 1, true); // the deletion's member sync failed

    const res = await SELF.fetch(`http://example.com/users/api/me/accounts/${accIdStr}/members`, { headers: { Cookie: admin.cookie } });
    expect(res.status).toBe(403);
    const me = (await (await SELF.fetch('http://example.com/users/api/me', { headers: { Cookie: admin.cookie } })).json()) as any;
    expect(me.account).toBeUndefined();
  });

  it('uses the role the account holds, not the copy, for a member who was promoted', async () => {
    const { accIdStr, accStub } = await account();
    const member = await userWithSession();
    await accStub.addMember(member.userIdStr, 0);
    await member.userStub.switchAccount(accIdStr);
    await accStub.updateMemberRole(member.userIdStr, 1);
    await member.userStub.updateMembershipRole(accIdStr, 0); // copy behind

    const res = await SELF.fetch(`http://example.com/users/api/me/accounts/${accIdStr}/members`, { headers: { Cookie: member.cookie } });
    expect(res.status).toBe(200);
    const me = (await (await SELF.fetch('http://example.com/users/api/me', { headers: { Cookie: member.cookie } })).json()) as any;
    expect(me.account.role).toBe(1);
    expect((await member.userStub.getMemberships()).find((m: any) => m.account_id === accIdStr)?.role).toBe(1);
  });

  it('refuses an account avatar upload when the uploader is demoted while it is being read', async () => {
    const { accIdStr, accStub } = await account();
    const admin = await userWithSession();
    await accStub.addMember(admin.userIdStr, 1);

    // The first role check passes; the admin is demoted before the upload is stored.
    const memberRole = AccountDO.prototype.memberRole;
    vi.spyOn(AccountDO.prototype, 'memberRole').mockImplementationOnce(async function (this: AccountDO, ...args) {
      const role = await memberRole.apply(this, args);
      await this.updateMemberRole(admin.userIdStr, 0);
      return role;
    });
    try {
      const res = await SELF.fetch(`http://example.com/users/api/me/accounts/${accIdStr}/avatar`, {
        method: 'PUT',
        headers: { Cookie: admin.cookie, 'Content-Type': 'image/png' },
        body: images.png,
      });
      expect(res.status).toBe(403);
      expect(await accStub.getImage('avatar')).toBeNull();
    } finally {
      vi.restoreAllMocks();
    }
  });
});
