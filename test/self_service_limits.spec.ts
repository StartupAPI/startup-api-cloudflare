import { env, SELF } from 'cloudflare:test';
import { describe, it, expect } from 'vitest';
import { CookieManager } from '../src/CookieManager';

const cookieManager = new CookieManager('dev-secret');

async function userWithSession(): Promise<{ id: string; cookie: string }> {
  const id = env.USER.newUniqueId();
  const { sessionId } = await env.USER.get(id).createSession();
  return { id: id.toString(), cookie: `session_id=${await cookieManager.encrypt(`${sessionId}:${id.toString()}`)}` };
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
