import { env, SELF } from 'cloudflare:test';
import { describe, it, expect } from 'vitest';
import { CookieManager } from '../src/CookieManager';
import { ACCOUNT_NAME_MAX_LENGTH, personalAccountName } from '../src/schemas/account';
import { USER_NAME_MAX_LENGTH } from '../src/schemas/user';

const cookieManager = new CookieManager('dev-secret');

async function userWithSession(): Promise<{ id: string; cookie: string }> {
  const id = env.USER.newUniqueId();
  const { sessionId } = await env.USER.get(id).createSession();
  return { id: id.toString(), cookie: `__Host-session_id=${await cookieManager.encrypt(`${sessionId}:${id.toString()}`)}` };
}

/** A personal-style account where the user is the account admin, like every user gets at signup. */
async function ownAccount(userId: string): Promise<string> {
  const accountId = env.ACCOUNT.newUniqueId();
  const stub = env.ACCOUNT.get(accountId);
  await stub.updateInfo({ name: 'Mine', personal: true });
  await env.SYSTEM.get(env.SYSTEM.idFromName('global')).registerAccount({
    id: accountId.toString(),
    name: 'Mine',
    status: 'active',
    plan: 'free',
  });
  await stub.addMember(userId, 1);
  return accountId.toString();
}

function post(path: string, cookie: string, body: unknown): Promise<Response> {
  return SELF.fetch(`http://example.com${path}`, {
    method: 'POST',
    headers: { Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('account admins cannot change their own plan', () => {
  it('rejects a plan change and leaves plan and billing untouched', async () => {
    const { id, cookie } = await userWithSession();
    const accountId = await ownAccount(id);

    const res = await post(`/users/api/me/accounts/${accountId}`, cookie, { plan: 'pro' });
    expect(res.status).toBe(400);

    const stub = env.ACCOUNT.get(env.ACCOUNT.idFromString(accountId));
    const info = await stub.getInfo();
    expect(info.plan ?? 'free').not.toBe('pro');
    const billing = await stub.getBillingInfo();
    expect(billing.state.plan_slug).toBe('free');
  });

  it('rejects a rename that smuggles in plan, billing or personal', async () => {
    const { id, cookie } = await userWithSession();
    const accountId = await ownAccount(id);

    for (const extra of [{ plan: 'pro' }, { billing: { plan_slug: 'pro' } }, { personal: false }]) {
      const res = await post(`/users/api/me/accounts/${accountId}`, cookie, { name: 'Renamed', ...extra });
      expect(res.status).toBe(400);
    }
    expect((await env.ACCOUNT.get(env.ACCOUNT.idFromString(accountId)).getInfo()).name).toBe('Mine');
  });

  it('still lets the account admin rename the account, and syncs the index', async () => {
    const { id, cookie } = await userWithSession();
    const accountId = await ownAccount(id);

    const res = await post(`/users/api/me/accounts/${accountId}`, cookie, { name: '  Team Rocket  ' });
    expect(res.status).toBe(200);
    expect((await env.ACCOUNT.get(env.ACCOUNT.idFromString(accountId)).getInfo()).name).toBe('Team Rocket');
    const [row] = await env.SYSTEM.get(env.SYSTEM.idFromName('global')).getAccountsByIds([accountId]);
    expect(row.name).toBe('Team Rocket');
  });
});

describe('users cannot self-assert profile fields managed by the login provider', () => {
  it('rejects email, verified_email, provider and picture', async () => {
    const { id, cookie } = await userWithSession();
    const stub = env.USER.get(env.USER.idFromString(id));
    await stub.updateProfile({ name: 'Real', email: 'real@example.com', verified_email: false, provider: 'google' });

    for (const body of [
      { email: 'ceo@example.com' },
      { verified_email: true },
      { provider: 'admin-impersonation' },
      { picture: 'https://evil.test/x.svg' },
      { name: 'Real', email: 'ceo@example.com', verified_email: true },
    ]) {
      const res = await post('/users/api/me/profile', cookie, body);
      expect(res.status).toBe(400);
    }

    expect(await stub.getProfile()).toMatchObject({
      name: 'Real',
      email: 'real@example.com',
      verified_email: false,
      provider: 'google',
    });
  });

  it('still lets users change their name', async () => {
    const { id, cookie } = await userWithSession();
    const res = await post('/users/api/me/profile', cookie, { name: 'New Name' });
    expect(res.status).toBe(200);
    expect((await env.USER.get(env.USER.idFromString(id)).getProfile()).name).toBe('New Name');
  });

  it('rejects an empty name', async () => {
    const { cookie } = await userWithSession();
    expect((await post('/users/api/me/profile', cookie, { name: '   ' })).status).toBe(400);
  });
});

describe('name length limits come from one place', () => {
  it('refuses an account name longer than storage keeps, instead of cutting it silently', async () => {
    const { id, cookie } = await userWithSession();
    const accountId = await ownAccount(id);

    const tooLong = await post(`/users/api/me/accounts/${accountId}`, cookie, { name: 'a'.repeat(ACCOUNT_NAME_MAX_LENGTH + 1) });
    expect(tooLong.status).toBe(400);
    expect((await env.ACCOUNT.get(env.ACCOUNT.idFromString(accountId)).getInfo()).name).toBe('Mine');
  });

  it('stores the longest allowed account name whole, in the account and in the admin index', async () => {
    const { id, cookie } = await userWithSession();
    const accountId = await ownAccount(id);
    const longest = 'b'.repeat(ACCOUNT_NAME_MAX_LENGTH);

    const res = await post(`/users/api/me/accounts/${accountId}`, cookie, { name: longest });
    expect(res.status).toBe(200);
    expect((await env.ACCOUNT.get(env.ACCOUNT.idFromString(accountId)).getInfo()).name).toBe(longest);
    const indexed = await env.SYSTEM.get(env.SYSTEM.idFromName('global')).getAccount(accountId);
    expect(indexed?.name).toBe(longest);
  });

  it('refuses an account name over the limit in the admin index too', async () => {
    const systemStub = env.SYSTEM.get(env.SYSTEM.idFromName('global'));
    await expect(systemStub.registerAccount({ name: 'c'.repeat(ACCOUNT_NAME_MAX_LENGTH + 1) })).rejects.toThrow();
  });

  it('cuts the generated personal account name to fit', () => {
    expect(personalAccountName('Ann')).toBe("Ann's Account");
    // The longest name a user may set still gets its account name whole.
    const longestUser = 'n'.repeat(USER_NAME_MAX_LENGTH);
    expect(personalAccountName(longestUser)).toBe(`${longestUser}'s Account`);
    expect(personalAccountName(longestUser).length).toBeLessThanOrEqual(ACCOUNT_NAME_MAX_LENGTH);
    const long = personalAccountName('d'.repeat(200));
    expect(long).toHaveLength(ACCOUNT_NAME_MAX_LENGTH);
    expect(long.endsWith("'s Account")).toBe(true);
  });

  it('refuses a profile name over the limit and accepts one at the limit', async () => {
    const { cookie } = await userWithSession();
    expect((await post('/users/api/me/profile', cookie, { name: 'e'.repeat(USER_NAME_MAX_LENGTH + 1) })).status).toBe(400);
    expect((await post('/users/api/me/profile', cookie, { name: 'e'.repeat(USER_NAME_MAX_LENGTH) })).status).toBe(200);
  });

  it('puts the limits on the forms', async () => {
    const { id, cookie } = await userWithSession();
    await ownAccount(id);
    const profile = await (await SELF.fetch('http://example.com/users/profile', { headers: { Cookie: cookie } })).text();
    expect(profile).toContain(`maxlength="${USER_NAME_MAX_LENGTH}"`);
  });
});
