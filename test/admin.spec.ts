import { env, SELF, runInDurableObject } from 'cloudflare:test';
import { ACCOUNT_NAME_MAX_LENGTH } from '../src/schemas/account';
import { USER_NAME_MAX_LENGTH } from '../src/schemas/user';
import { describe, it, expect, beforeAll } from 'vitest';
import { CookieManager } from '../src/CookieManager';
import { Plan } from '../src/billing/Plan';

describe('Admin Administration', () => {
  beforeAll(() => {
    Plan.init([
      {
        slug: 'free',
        name: 'Free',
        schedules: [{ charge_amount: 0, charge_period: 30, is_default: true }],
      },
      {
        slug: 'pro',
        name: 'Pro',
        schedules: [{ charge_amount: 2900, charge_period: 30, is_default: true }],
      },
    ]);
  });

  const cookieManager = new CookieManager(env.SESSION_SECRET);

  it('should deny access to non-admin users', async () => {
    // 1. Create a normal user
    const userId = env.USER.newUniqueId();
    const userStub = env.USER.get(userId);
    const userIdStr = userId.toString();
    await env.SYSTEM.get(env.SYSTEM.idFromName('global')).registerUser({ id: userIdStr, name: 'Listed user', provider: 'test' } as any);

    // Create session
    const { sessionId } = await userStub.createSession();

    // Add profile data (not admin email)
    await userStub.addCredential('test', '123');
    await userStub.updateProfile({ email: 'normal@example.com' });
    const credentialStub = env.CREDENTIAL.get(env.CREDENTIAL.idFromName('test'));
    await credentialStub.put({
      subject_id: '123',
      user_id: userIdStr,
      profile_data: { email: 'normal@example.com' },
    });

    const cookieHeader = `__Host-session_id=${await cookieManager.encrypt(`${sessionId}:${userIdStr}`)}`;

    // 2. Try to access admin route
    const res = await SELF.fetch('http://example.com/users/admin/api/users', {
      headers: { Cookie: cookieHeader },
    });

    expect(res.status).toBe(403);
  });

  it('should allow access to admin users', async () => {
    // 1. Get an admin user ID
    const userId = env.USER.idFromName('admin');
    const userStub = env.USER.get(userId);
    const userIdStr = userId.toString();
    await env.SYSTEM.get(env.SYSTEM.idFromName('global')).registerUser({ id: userIdStr, name: 'Listed user', provider: 'test' } as any);

    // Create session
    const { sessionId } = await userStub.createSession();

    // Add profile data
    await userStub.addCredential('test', 'admin123');
    await userStub.updateProfile({ email: 'admin@example.com' });
    const credentialStub = env.CREDENTIAL.get(env.CREDENTIAL.idFromName('test'));
    await credentialStub.put({
      subject_id: 'admin123',
      user_id: userIdStr,
      profile_data: { email: 'admin@example.com' },
    });

    const cookieHeader = `__Host-session_id=${await cookieManager.encrypt(`${sessionId}:${userIdStr}`)}`;

    // 2. Access admin route
    const res = await SELF.fetch('http://example.com/users/admin/api/users', {
      headers: { Cookie: cookieHeader },
    });

    expect(res.status).toBe(200);
    const users = (await res.json()) as any[];
    expect(Array.isArray(users)).toBe(true);
  });

  it('should serve admin dashboard at /users/admin/', async () => {
    // 1. Get an admin user ID
    const userId = env.USER.idFromName('admin');
    const userStub = env.USER.get(userId);
    const userIdStr = userId.toString();
    await env.SYSTEM.get(env.SYSTEM.idFromName('global')).registerUser({ id: userIdStr, name: 'Listed user', provider: 'test' } as any);

    // Create session
    const { sessionId } = await userStub.createSession();

    // Add profile data
    await userStub.addCredential('test', 'admin123');
    await userStub.updateProfile({ email: 'admin@example.com' });
    const credentialStub = env.CREDENTIAL.get(env.CREDENTIAL.idFromName('test'));
    await credentialStub.put({
      subject_id: 'admin123',
      user_id: userIdStr,
      profile_data: { email: 'admin@example.com' },
    });

    const cookieHeader = `__Host-session_id=${await cookieManager.encrypt(`${sessionId}:${userIdStr}`)}`;

    // 2. Access admin dashboard
    const res = await SELF.fetch('http://example.com/users/admin/', {
      headers: { Cookie: cookieHeader },
    });

    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('<title>Admin Dashboard</title>');
    // The page arrives with its data: nothing is left for the browser to fetch.
    expect(html).toContain('id="users-table"');
    expect(html).not.toContain('{{ssr:');
  });

  it('SystemDO should list users and accounts', async () => {
    const systemId = env.SYSTEM.idFromName('global');
    const systemStub = env.SYSTEM.get(systemId);

    // Register a user
    await systemStub.registerUser({
      id: 'user1',
      name: 'Alice',
      email: 'alice@example.com',
    });

    // Register an account
    await systemStub.registerAccount({
      id: 'acc1',
      name: 'Alice Inc',
    });

    // List users
    const users = await systemStub.listUsers();
    expect(users.length).toBeGreaterThanOrEqual(1);
    expect(users.find((u: any) => u.id === 'user1')).toBeDefined();

    // List accounts
    const accounts = await systemStub.listAccounts();
    expect(accounts.length).toBeGreaterThanOrEqual(1);
    expect(accounts.find((a: any) => a.id === 'acc1')).toBeDefined();
  });

  it('should create a new account via admin API', async () => {
    // 1. Get an admin user ID
    const userId = env.USER.idFromName('admin');
    const userStub = env.USER.get(userId);
    const userIdStr = userId.toString();
    await env.SYSTEM.get(env.SYSTEM.idFromName('global')).registerUser({ id: userIdStr, name: 'Listed user', provider: 'test' } as any);

    // Create session
    const { sessionId } = await userStub.createSession();

    const cookieHeader = `__Host-session_id=${await cookieManager.encrypt(`${sessionId}:${userIdStr}`)}`;

    // 2. Create a new account
    const accountName = 'New Admin Account';
    const res = await SELF.fetch('http://example.com/users/admin/api/accounts', {
      method: 'POST',
      headers: {
        Cookie: cookieHeader,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: accountName,
        plan: 'pro',
      }),
    });

    expect(res.status).toBe(200);
    const result = (await res.json()) as any;
    expect(result.success).toBe(true);
    expect(result.id).toBeDefined();

    // 3. Verify account exists in list
    const listRes = await SELF.fetch('http://example.com/users/admin/api/accounts', {
      headers: { Cookie: cookieHeader },
    });
    const accounts = (await listRes.json()) as any[];
    const newAccount = accounts.find((a) => a.name === accountName);
    expect(newAccount).toBeDefined();
    expect(newAccount.plan).toBe('pro');

    // 4. Verify AccountDO info
    const accountStub = env.ACCOUNT.get(env.ACCOUNT.idFromString(result.id));
    const info = await accountStub.getInfo();
    expect(info.name).toBe(accountName);

    // 5. Update account plan via admin API
    await SELF.fetch(`http://example.com/users/admin/api/accounts/${result.id}`, {
      method: 'PUT',
      headers: {
        Cookie: cookieHeader,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: accountName,
        plan: 'pro',
      }),
    });

    // 6. Verify AccountDO billing info is updated
    const billingInfo: any = await accountStub.getBillingInfo();
    expect(billingInfo.state.plan_slug).toBe('pro');
    expect(billingInfo.plan_details.name).toBe('Pro');
  });

  it('has no account status: setting one is refused, and none is shown', async () => {
    // A status (suspended, canceled) used to be accepted and stored, but nothing enforced it, so an
    // admin could believe an account was suspended when it was not.
    const adminId = env.USER.idFromName('admin');
    const { sessionId } = await env.USER.get(adminId).createSession();
    const headers = {
      Cookie: `__Host-session_id=${await cookieManager.encrypt(`${sessionId}:${adminId.toString()}`)}`,
      'Content-Type': 'application/json',
    };

    const refusedCreate = await SELF.fetch('http://example.com/users/admin/api/accounts', {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'Status Account', status: 'suspended' }),
    });
    expect(refusedCreate.status).toBe(400);

    const created = (await (
      await SELF.fetch('http://example.com/users/admin/api/accounts', {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: 'Status Account' }),
      })
    ).json()) as any;
    const refusedUpdate = await SELF.fetch(`http://example.com/users/admin/api/accounts/${created.id}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ status: 'suspended' }),
    });
    expect(refusedUpdate.status).toBe(400);

    // A status stored by an older version stays in storage but is not returned.
    const systemStub = env.SYSTEM.get(env.SYSTEM.idFromName('global'));
    await runInDurableObject(systemStub, (instance: any) => {
      instance.sql.exec("UPDATE accounts SET status = 'suspended' WHERE id = ?", created.id);
    });
    const one = (await (await SELF.fetch(`http://example.com/users/admin/api/accounts/${created.id}`, { headers })).json()) as any;
    expect(one).not.toHaveProperty('status');
    const list = (await (await SELF.fetch('http://example.com/users/admin/api/accounts', { headers })).json()) as any[];
    expect(list.find((a) => a.id === created.id)).not.toHaveProperty('status');

    const page = await (await SELF.fetch(`http://example.com/users/admin/accounts/${created.id}`, { headers })).text();
    expect(page).toContain('Edit Account');
    expect(page).not.toContain('edit-account-status');
    expect(page).not.toContain('Suspended');
  });

  it('should create a new account with an owner via admin API', async () => {
    // 1. Get an admin user
    const adminId = env.USER.idFromName('admin');
    const adminStub = env.USER.get(adminId);
    const adminIdStr = adminId.toString();

    const { sessionId } = await adminStub.createSession();
    const cookieHeader = `__Host-session_id=${await cookieManager.encrypt(`${sessionId}:${adminIdStr}`)}`;

    // 2. Create a target user who will be the owner
    const ownerId = env.USER.newUniqueId();
    const ownerIdStr = ownerId.toString();
    await env.SYSTEM.get(env.SYSTEM.idFromName('global')).registerUser({ id: ownerIdStr, name: 'Listed user', provider: 'test' } as any);
    const systemStub = env.SYSTEM.get(env.SYSTEM.idFromName('global'));
    await systemStub.registerUser({
      id: ownerIdStr,
      name: 'Target Owner',
    });

    // 3. Create a new account with this owner
    const accountName = 'Owned Account';
    const res = await SELF.fetch('http://example.com/users/admin/api/accounts', {
      method: 'POST',
      headers: {
        Cookie: cookieHeader,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: accountName,
        ownerId: ownerIdStr,
      }),
    });

    expect(res.status).toBe(200);
    const result = (await res.json()) as any;
    const accountId = result.id;

    // 4. Verify AccountDO has the member
    const accountStub = env.ACCOUNT.get(env.ACCOUNT.idFromString(accountId));
    const members = await accountStub.getMembers();
    expect(members.find((m: any) => m.user_id === ownerIdStr && m.role === 1)).toBeDefined();

    // 5. Verify UserDO has the membership
    const ownerStub = env.USER.get(ownerId);
    const memberships = await ownerStub.getMemberships();
    expect(memberships.find((m: any) => m.account_id === accountId && m.role === 1)).toBeDefined();
  });

  it('should manage account members via admin API', async () => {
    // 1. Get an admin user
    const adminId = env.USER.idFromName('admin');
    const adminStub = env.USER.get(adminId);
    const adminIdStr = adminId.toString();

    const { sessionId } = await adminStub.createSession();
    const cookieHeader = `__Host-session_id=${await cookieManager.encrypt(`${sessionId}:${adminIdStr}`)}`;

    // 2. Create an account
    const createRes = await SELF.fetch('http://example.com/users/admin/api/accounts', {
      method: 'POST',
      headers: {
        Cookie: cookieHeader,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: 'Member Test Account' }),
    });
    const { id: accountId } = (await createRes.json()) as any;

    // 3. Create a user to add
    const userId = env.USER.newUniqueId();
    const userIdStr = userId.toString();
    await env.SYSTEM.get(env.SYSTEM.idFromName('global')).registerUser({ id: userIdStr, name: 'Listed user', provider: 'test' } as any);

    // 4. Add member via admin API
    const addRes = await SELF.fetch(`http://example.com/users/admin/api/accounts/${accountId}/members`, {
      method: 'POST',
      headers: {
        Cookie: cookieHeader,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ user_id: userIdStr, role: 0 }),
    });
    expect(addRes.status).toBe(200);

    // 5. List members via admin API
    const listRes = await SELF.fetch(`http://example.com/users/admin/api/accounts/${accountId}/members`, {
      headers: { Cookie: cookieHeader },
    });
    const members = (await listRes.json()) as any[];
    expect(members.find((m) => m.user_id === userIdStr)).toBeDefined();

    // 6. Remove member via admin API
    const removeRes = await SELF.fetch(`http://example.com/users/admin/api/accounts/${accountId}/members/${userIdStr}`, {
      method: 'DELETE',
      headers: { Cookie: cookieHeader },
    });
    expect(removeRes.status).toBe(200);

    // 7. Verify removed
    const listRes2 = await SELF.fetch(`http://example.com/users/admin/api/accounts/${accountId}/members`, {
      headers: { Cookie: cookieHeader },
    });
    const members2 = (await listRes2.json()) as any[];
    expect(members2.find((m) => m.user_id === userIdStr)).toBeUndefined();
  });

  it('should track member_count in SystemDO', async () => {
    // 1. Get an admin user
    const adminId = env.USER.idFromName('admin');
    const adminStub = env.USER.get(adminId);
    const adminIdStr = adminId.toString();

    const { sessionId } = await adminStub.createSession();
    const cookieHeader = `__Host-session_id=${await cookieManager.encrypt(`${sessionId}:${adminIdStr}`)}`;

    // 2. Create an account
    const createRes = await SELF.fetch('http://example.com/users/admin/api/accounts', {
      method: 'POST',
      headers: {
        Cookie: cookieHeader,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: 'Count Test Account' }),
    });
    const { id: accountId } = (await createRes.json()) as any;

    // 3. Verify initial count is 0
    let listRes = await SELF.fetch('http://example.com/users/admin/api/accounts', {
      headers: { Cookie: cookieHeader },
    });
    let accounts = (await listRes.json()) as any[];
    let account = accounts.find((a) => a.id === accountId);
    expect(account.member_count).toBe(0);

    // 4. Add a member
    const userId = env.USER.newUniqueId().toString();
    await env.SYSTEM.get(env.SYSTEM.idFromName('global')).registerUser({ id: userId, name: 'Listed user', provider: 'test' } as any);
    await SELF.fetch(`http://example.com/users/admin/api/accounts/${accountId}/members`, {
      method: 'POST',
      headers: {
        Cookie: cookieHeader,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ user_id: userId, role: 0 }),
    });

    // 5. Verify count is 1
    listRes = await SELF.fetch('http://example.com/users/admin/api/accounts', {
      headers: { Cookie: cookieHeader },
    });
    accounts = (await listRes.json()) as any[];
    account = accounts.find((a) => a.id === accountId);
    expect(account.member_count).toBe(1);

    // 6. Remove member
    await SELF.fetch(`http://example.com/users/admin/api/accounts/${accountId}/members/${userId}`, {
      method: 'DELETE',
      headers: { Cookie: cookieHeader },
    });

    // 7. Verify count is 0 again
    listRes = await SELF.fetch('http://example.com/users/admin/api/accounts', {
      headers: { Cookie: cookieHeader },
    });
    accounts = (await listRes.json()) as any[];
    account = accounts.find((a) => a.id === accountId);
    expect(account.member_count).toBe(0);
  });

  it('should restore member_count in SystemDO from AccountDO truth', async () => {
    // 1. Get an admin user
    const adminId = env.USER.idFromName('admin');
    const adminStub = env.USER.get(adminId);
    const adminIdStr = adminId.toString();

    const { sessionId } = await adminStub.createSession();
    const cookieHeader = `__Host-session_id=${await cookieManager.encrypt(`${sessionId}:${adminIdStr}`)}`;

    // 2. Create an account
    const createRes = await SELF.fetch('http://example.com/users/admin/api/accounts', {
      method: 'POST',
      headers: {
        Cookie: cookieHeader,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: 'Sync Test Account' }),
    });
    const { id: accountId } = (await createRes.json()) as any;

    // 3. Manually break the count in SystemDO (set it to 100)
    const systemStub = env.SYSTEM.get(env.SYSTEM.idFromName('global'));
    await systemStub.updateMemberCount(accountId, 100);

    // Verify it is broken
    let listRes = await SELF.fetch('http://example.com/users/admin/api/accounts', {
      headers: { Cookie: cookieHeader },
    });
    let accounts = (await listRes.json()) as any[];
    let account = accounts.find((a) => a.id === accountId);
    expect(account.member_count).toBe(100);

    // 4. Add a member via API, which should trigger syncMemberCount()
    const userId = env.USER.newUniqueId().toString();
    await env.SYSTEM.get(env.SYSTEM.idFromName('global')).registerUser({ id: userId, name: 'Listed user', provider: 'test' } as any);
    await SELF.fetch(`http://example.com/users/admin/api/accounts/${accountId}/members`, {
      method: 'POST',
      headers: {
        Cookie: cookieHeader,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ user_id: userId, role: 0 }),
    });

    // 5. Verify count is restored to 1 (actual number of members in AccountDO)
    listRes = await SELF.fetch('http://example.com/users/admin/api/accounts', {
      headers: { Cookie: cookieHeader },
    });
    accounts = (await listRes.json()) as any[];
    account = accounts.find((a) => a.id === accountId);
    expect(account.member_count).toBe(1);
  });

  it('should delete an account via admin API', async () => {
    // 1. Get an admin user
    const adminId = env.USER.idFromName('admin');
    const adminStub = env.USER.get(adminId);
    const adminIdStr = adminId.toString();

    const { sessionId } = await adminStub.createSession();
    const cookieHeader = `__Host-session_id=${await cookieManager.encrypt(`${sessionId}:${adminIdStr}`)}`;

    // 2. Create an account
    const createRes = await SELF.fetch('http://example.com/users/admin/api/accounts', {
      method: 'POST',
      headers: {
        Cookie: cookieHeader,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: 'Delete Me Account' }),
    });
    const { id: accountId } = (await createRes.json()) as any;

    // 3. Delete the account
    const deleteRes = await SELF.fetch(`http://example.com/users/admin/api/accounts/${accountId}`, {
      method: 'DELETE',
      headers: { Cookie: cookieHeader },
    });
    expect(deleteRes.status).toBe(200);

    // 4. Verify account is gone from list
    const listRes = await SELF.fetch('http://example.com/users/admin/api/accounts', {
      headers: { Cookie: cookieHeader },
    });
    const accounts = (await listRes.json()) as any[];
    expect(accounts.find((a) => a.id === accountId)).toBeUndefined();

    // 5. Verify AccountDO is cleared (should return 404 or empty info)
    const accountStub = env.ACCOUNT.get(env.ACCOUNT.idFromString(accountId));
    const info = await accountStub.getInfo();
    expect(Object.keys(info).length).toBe(0);
  });

  it('should delete a user via admin API', async () => {
    // 1. Get an admin user
    const adminId = env.USER.idFromName('admin');
    const adminStub = env.USER.get(adminId);
    const adminIdStr = adminId.toString();

    const { sessionId } = await adminStub.createSession();
    const cookieHeader = `__Host-session_id=${await cookieManager.encrypt(`${sessionId}:${adminIdStr}`)}`;

    // 2. Create a user to delete
    const userId = env.USER.newUniqueId();
    const userIdStr = userId.toString();
    await env.SYSTEM.get(env.SYSTEM.idFromName('global')).registerUser({ id: userIdStr, name: 'Listed user', provider: 'test' } as any);
    const systemStub = env.SYSTEM.get(env.SYSTEM.idFromName('global'));
    await systemStub.registerUser({
      id: userIdStr,
      name: 'Delete Me User',
    });

    // 3. Delete the user
    const deleteRes = await SELF.fetch(`http://example.com/users/admin/api/users/${userIdStr}`, {
      method: 'DELETE',
      headers: { Cookie: cookieHeader },
    });
    expect(deleteRes.status).toBe(200);

    // 4. Verify user is gone from list
    const listRes = await SELF.fetch('http://example.com/users/admin/api/users', {
      headers: { Cookie: cookieHeader },
    });
    const users = (await listRes.json()) as any[];
    expect(users.find((u) => u.id === userIdStr)).toBeUndefined();

    // 5. Verify UserDO is cleared
    const targetUserStub = env.USER.get(userId);
    const profile = await targetUserStub.getProfile();
    expect(Object.keys(profile).length).toBe(0);
  });

  it('should update user profile via admin API', async () => {
    // 1. Get an admin user
    const adminId = env.USER.idFromName('admin');
    const adminStub = env.USER.get(adminId);
    const adminIdStr = adminId.toString();

    const { sessionId } = await adminStub.createSession();
    const cookieHeader = `__Host-session_id=${await cookieManager.encrypt(`${sessionId}:${adminIdStr}`)}`;

    // 2. Create a user to update
    const userId = env.USER.newUniqueId();
    const userIdStr = userId.toString();
    await env.SYSTEM.get(env.SYSTEM.idFromName('global')).registerUser({ id: userIdStr, name: 'Listed user', provider: 'test' } as any);
    const systemStub = env.SYSTEM.get(env.SYSTEM.idFromName('global'));
    await systemStub.registerUser({
      id: userIdStr,
      name: 'Original Name',
      email: 'original@example.com',
    });
    const userStub = env.USER.get(userId);
    await userStub.updateProfile({ name: 'Original Name', email: 'original@example.com' });

    // 3. Update the user
    const updatedName = 'Updated Name Admin';
    const res = await SELF.fetch(`http://example.com/users/admin/api/users/${userIdStr}`, {
      method: 'PATCH',
      headers: {
        Cookie: cookieHeader,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: updatedName }),
    });

    expect(res.status).toBe(200);

    // 4. Verify in SystemDO index
    const users = await systemStub.listUsers();
    const updatedUser = users.find((u: any) => u.id === userIdStr);
    expect(updatedUser.name).toBe(updatedName);

    // 5. Verify in UserDO profile
    const profile = await userStub.getProfile();
    expect(profile.name).toBe(updatedName);
  });

  it('should remove memberships from users when account is deleted', async () => {
    // 1. Get an admin user
    const adminId = env.USER.idFromName('admin');
    const adminStub = env.USER.get(adminId);
    const adminIdStr = adminId.toString();

    const { sessionId } = await adminStub.createSession();
    const cookieHeader = `__Host-session_id=${await cookieManager.encrypt(`${sessionId}:${adminIdStr}`)}`;

    // 2. Create an account with an owner
    const ownerId = env.USER.newUniqueId();
    const ownerIdStr = ownerId.toString();
    await env.SYSTEM.get(env.SYSTEM.idFromName('global')).registerUser({ id: ownerIdStr, name: 'Listed user', provider: 'test' } as any);
    const createRes = await SELF.fetch('http://example.com/users/admin/api/accounts', {
      method: 'POST',
      headers: {
        Cookie: cookieHeader,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: 'Cleanup Test Account', ownerId: ownerIdStr }),
    });
    const { id: accountId } = (await createRes.json()) as any;

    // 3. Verify membership exists in UserDO
    const ownerStub = env.USER.get(ownerId);
    let memberships = await ownerStub.getMemberships();
    expect(memberships.find((m: any) => m.account_id === accountId)).toBeDefined();

    // 4. Delete the account
    await SELF.fetch(`http://example.com/users/admin/api/accounts/${accountId}`, {
      method: 'DELETE',
      headers: { Cookie: cookieHeader },
    });

    // 5. Verify membership is gone from UserDO
    memberships = await ownerStub.getMemberships();
    expect(memberships.find((m: any) => m.account_id === accountId)).toBeUndefined();
  });

  it('should support stop-impersonation', async () => {
    // 1. Get an admin user
    const adminId = env.USER.idFromName('admin');
    const adminStub = env.USER.get(adminId);
    const adminIdStr = adminId.toString();

    const { sessionId: adminSessionId } = await adminStub.createSession();
    const encryptedAdminSession = await cookieManager.encrypt(`${adminSessionId}:${adminIdStr}`);
    const adminCookie = `__Host-session_id=${encryptedAdminSession}`;

    // 2. Impersonate another user
    const targetUserId = env.USER.newUniqueId().toString();
    await env.SYSTEM.get(env.SYSTEM.idFromName('global')).registerUser({ id: targetUserId, name: 'Listed user', provider: 'test' } as any);
    const impRes = await SELF.fetch('http://example.com/users/admin/api/impersonate', {
      method: 'POST',
      headers: {
        Cookie: adminCookie,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ userId: targetUserId }),
    });

    const setCookie = impRes.headers.get('Set-Cookie');
    expect(setCookie).toContain('__Host-backup_session_id=');

    // Get the new session cookie
    const cookies = impRes.headers.getSetCookie();
    const impCookie = cookies.find((c) => c.startsWith('__Host-session_id='));
    const backupCookieStr = cookies.find((c) => c.startsWith('__Host-backup_session_id='));
    const backupCookieValue = backupCookieStr?.split(';')[0].split('=')[1];

    // Verify backup session contains the original session info
    const decryptedBackup = await cookieManager.decrypt(backupCookieValue!);
    expect(decryptedBackup).toBe(`${adminSessionId}:${adminIdStr}`);

    const combinedCookie = `${impCookie}; ${backupCookieStr}`;

    // 3. Stop impersonation
    const stopRes = await SELF.fetch('http://example.com/users/api/stop-impersonation', {
      method: 'POST',
      headers: { Cookie: combinedCookie },
    });

    expect(stopRes.status).toBe(200);
    const stopSetCookie = stopRes.headers.getSetCookie();
    const restoredSessionCookie = stopSetCookie.find((c) => c.startsWith('__Host-session_id='));
    const restoredSessionValue = restoredSessionCookie?.split(';')[0].split('=')[1];
    const decryptedRestored = await cookieManager.decrypt(restoredSessionValue!);
    expect(decryptedRestored).toBe(`${adminSessionId}:${adminIdStr}`);

    const deletedBackup = stopSetCookie.find((c) => c.startsWith('__Host-backup_session_id=;'));
    expect(deletedBackup).toBeDefined();
  });

  it('should not allow admin to impersonate themselves', async () => {
    // 1. Get an admin user
    const adminId = env.USER.idFromName('admin');
    const adminIdStr = adminId.toString();

    const userStub = env.USER.get(adminId);
    const { sessionId } = await userStub.createSession();
    const cookieHeader = `__Host-session_id=${await cookieManager.encrypt(`${sessionId}:${adminIdStr}`)}`;

    // 2. Try to impersonate themselves
    const res = await SELF.fetch('http://example.com/users/admin/api/impersonate', {
      method: 'POST',
      headers: {
        Cookie: cookieHeader,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ userId: adminIdStr }),
    });

    expect(res.status).toBe(400);
    expect(await res.text()).toBe('Cannot impersonate yourself');
  });

  describe('user and account pages', () => {
    async function adminCookie(): Promise<string> {
      const adminId = env.USER.idFromName('admin');
      const { sessionId } = await env.USER.get(adminId).createSession();
      return `__Host-session_id=${await cookieManager.encrypt(`${sessionId}:${adminId.toString()}`)}`;
    }

    const api = (path: string, cookie: string, init: RequestInit = {}) =>
      SELF.fetch(`http://example.com/users/admin/api${path}`, {
        ...init,
        headers: { Cookie: cookie, 'Content-Type': 'application/json', ...(init.headers ?? {}) },
      });

    /** A user in the system index, with a profile and a credential, who is a member of a new account. */
    async function userInAccount(cookie: string) {
      const userId = env.USER.newUniqueId();
      const userIdStr = userId.toString();
      await env.SYSTEM.get(env.SYSTEM.idFromName('global')).registerUser({ id: userIdStr, name: 'Listed user', provider: 'test' } as any);
      const userStub = env.USER.get(userId);
      await userStub.updateProfile({ name: 'Page User', email: 'page@example.com' });
      await userStub.addCredential('test', `page-${userIdStr}`);
      await env.CREDENTIAL.get(env.CREDENTIAL.idFromName('test')).put({
        subject_id: `page-${userIdStr}`,
        user_id: userIdStr,
        profile_data: { email: 'page@example.com' },
      });
      await env.SYSTEM.get(env.SYSTEM.idFromName('global')).registerUser({
        id: userIdStr,
        name: 'Page User',
        email: 'page@example.com',
        provider: 'test',
      });
      const createRes = await api('/accounts', cookie, { method: 'POST', body: JSON.stringify({ name: 'Page Account', plan: 'pro' }) });
      const { id: accountId } = (await createRes.json()) as any;
      await api(`/accounts/${accountId}/members`, cookie, { method: 'POST', body: JSON.stringify({ user_id: userIdStr, role: 0 }) });
      await userStub.switchAccount(accountId);
      return { userIdStr, accountId, userStub };
    }

    it('serves a user page and an account page, each with its own data', async () => {
      const cookie = await adminCookie();
      const { userIdStr, accountId } = await userInAccount(cookie);
      const userHtml = await (
        await SELF.fetch(`http://example.com/users/admin/users/${userIdStr}`, { headers: { Cookie: cookie } })
      ).text();
      expect(userHtml).toContain('<title>Page User – Admin</title>');
      expect(userHtml).toContain('page@example.com');
      expect(userHtml).toContain('Page Account');
      const accountRes = await SELF.fetch(`http://example.com/users/admin/accounts/${accountId}/`, { headers: { Cookie: cookie } });
      expect(accountRes.status).toBe(200);
      const accountHtml = await accountRes.text();
      expect(accountHtml).toContain('<title>Page Account – Admin</title>');
      expect(accountHtml).toContain('Page User');
    });

    it('answers 404 for an id that names nothing', async () => {
      const cookie = await adminCookie();
      for (const [path, text] of [
        ['/users/admin/users/abc', 'User not found'],
        ['/users/admin/accounts/abc/', 'Account not found'],
        [`/users/admin/users/${env.USER.newUniqueId().toString()}`, 'User not found'],
        [`/users/admin/accounts/${env.ACCOUNT.newUniqueId().toString()}`, 'Account not found'],
      ]) {
        const res = await SELF.fetch(`http://example.com${path}`, { headers: { Cookie: cookie } });
        expect(res.status, path).toBe(404);
        expect(await res.text()).toContain(text);
      }
    });

    it('puts the shared name limits on the admin forms', async () => {
      const cookie = await adminCookie();
      const { userIdStr, accountId } = await userInAccount(cookie);
      const page = async (path: string) =>
        (await SELF.fetch(`http://example.com/users/admin/${path}`, { headers: { Cookie: cookie } })).text();
      expect(await page(`users/${userIdStr}`)).toMatch(new RegExp(`id="edit-user-name"[^>]* maxlength="${USER_NAME_MAX_LENGTH}"`));
      expect(await page(`accounts/${accountId}`)).toMatch(new RegExp(`id="edit-account-name"[^>]* maxlength="${ACCOUNT_NAME_MAX_LENGTH}"`));
      expect(await page('')).toMatch(new RegExp(`id="create-account-name"[^>]* maxlength="${ACCOUNT_NAME_MAX_LENGTH}"`));
    });

    it('refuses names over the limits through the admin API', async () => {
      const cookie = await adminCookie();
      const { userIdStr, accountId } = await userInAccount(cookie);
      const longAccount = JSON.stringify({ name: 'a'.repeat(ACCOUNT_NAME_MAX_LENGTH + 1) });

      expect((await api('/accounts', cookie, { method: 'POST', body: longAccount })).status).not.toBe(200);
      expect((await api(`/accounts/${accountId}`, cookie, { method: 'PUT', body: longAccount })).status).not.toBe(200);
      const longUser = JSON.stringify({ name: 'u'.repeat(USER_NAME_MAX_LENGTH + 1) });
      expect((await api(`/users/${userIdStr}`, cookie, { method: 'PUT', body: longUser })).status).not.toBe(200);

      const atLimit = JSON.stringify({ name: 'u'.repeat(USER_NAME_MAX_LENGTH) });
      expect((await api(`/users/${userIdStr}`, cookie, { method: 'PUT', body: atLimit })).status).toBe(200);
      expect(((await (await api(`/accounts/${accountId}`, cookie)).json()) as any).name).toBe('Page Account');
    });

    it('keeps the user and account pages admin-only', async () => {
      const res = await SELF.fetch('http://example.com/users/admin/users/abc');
      expect(res.status).toBe(403);
    });

    it('returns a user with their index row, profile and credentials', async () => {
      const cookie = await adminCookie();
      const { userIdStr } = await userInAccount(cookie);
      const res = await api(`/users/${userIdStr}`, cookie);
      expect(res.status).toBe(200);
      const user = (await res.json()) as any;
      expect(user).toMatchObject({ id: userIdStr, name: 'Page User', email: 'page@example.com', provider: 'test', is_admin: false });
      expect(user.created_at).toBeGreaterThan(0);
      expect(user.credentials).toEqual([expect.objectContaining({ provider: 'test', subject_id: `page-${userIdStr}` })]);
    });

    it('returns 404 for a user or account the system index does not know', async () => {
      const cookie = await adminCookie();
      expect((await api(`/users/${env.USER.newUniqueId().toString()}`, cookie)).status).toBe(404);
      expect((await api(`/accounts/${env.ACCOUNT.newUniqueId().toString()}`, cookie)).status).toBe(404);
    });

    it("lists a user's memberships with each account's name and plan", async () => {
      const cookie = await adminCookie();
      const { userIdStr, accountId } = await userInAccount(cookie);
      const memberships = (await (await api(`/users/${userIdStr}/memberships`, cookie)).json()) as any[];
      expect(memberships).toEqual([
        expect.objectContaining({
          account_id: accountId,
          role: 0,
          account: expect.objectContaining({ name: 'Page Account', plan: 'pro' }),
        }),
      ]);
    });

    it("lists an account's members with each user's name and email", async () => {
      const cookie = await adminCookie();
      const { userIdStr, accountId } = await userInAccount(cookie);
      const account = (await (await api(`/accounts/${accountId}`, cookie)).json()) as any;
      expect(account).toMatchObject({ id: accountId, name: 'Page Account', member_count: 1 });
      const members = (await (await api(`/accounts/${accountId}/members`, cookie)).json()) as any[];
      expect(members).toEqual([
        expect.objectContaining({ user_id: userIdStr, user: expect.objectContaining({ name: 'Page User', email: 'page@example.com' }) }),
      ]);
    });

    it("changes a member's role and keeps it the user's current account", async () => {
      const cookie = await adminCookie();
      const { userIdStr, accountId, userStub } = await userInAccount(cookie);
      const res = await api(`/accounts/${accountId}/members/${userIdStr}`, cookie, { method: 'PATCH', body: JSON.stringify({ role: 1 }) });
      expect(res.status).toBe(200);
      const members = (await (await api(`/accounts/${accountId}/members`, cookie)).json()) as any[];
      expect(members.find((m) => m.user_id === userIdStr)?.role).toBe(1);
      expect(await userStub.getMemberships()).toEqual([expect.objectContaining({ account_id: accountId, role: 1, is_current: 1 })]);
    });
  });
});
