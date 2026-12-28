import { env, SELF, runInDurableObject, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { createStartupAPI } from '../src/createStartupAPI';
import { CookieManager } from '../src/CookieManager';
import type { UserDO } from '../src/storage/UserDO';
import type { AccountDO } from '../src/storage/AccountDO';
import { deleteR2Prefix } from '../src/storage/deleted';
import { cookieValue as flowCookieValue, startRequest, stateCookieName } from './helpers/authFlow';

const cm = new CookieManager('dev-secret');
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

const system = () => env.SYSTEM.get(env.SYSTEM.idFromName('global'));
const credentialDO = (provider: string) => env.CREDENTIAL.get(env.CREDENTIAL.idFromName(provider));
const unique = (prefix: string) => `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
const PNG = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='), (c) =>
  c.charCodeAt(0),
);

/** A registered user with one Google login method and a session. */
async function user(name: string) {
  const id = env.USER.newUniqueId();
  const stub = env.USER.get(id);
  const subject = unique('g');
  await stub.updateProfile({ name });
  await stub.addCredential('google', subject);
  await credentialDO('google').put({ subject_id: subject, user_id: id.toString(), provider: 'google' } as any);
  await system().registerUser({ id: id.toString(), name, provider: 'google' } as any);
  const { sessionId } = await stub.createSession({ provider: 'google', subject_id: subject });
  return { id, stub, subject, sessionId, cookie: `__Host-session_id=${await cm.encrypt(`${sessionId}:${id.toString()}`)}` };
}

/** Run a Google login for `subject`; returns the callback response. */
async function googleLogin(subject: string): Promise<Response> {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : (input as Request).url;
    if (url === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: `t-${subject}`, expires_in: 3600 });
    if (url === 'https://www.googleapis.com/oauth2/v2/userinfo') return Response.json({ id: subject, name: 'Back Again' });
    throw new Error(`Unexpected fetch in test: ${url}`);
  }) as typeof fetch;
  const api = createStartupAPI();
  const run = async (req: Request) => {
    const ctx = createExecutionContext();
    const res = await api.fetch(req, env, ctx);
    await waitOnExecutionContext(ctx);
    return res;
  };
  const start = await run(startRequest('http://example.com/users/auth/google'));
  const state = new URL(start.headers.get('Location')!).searchParams.get('state') ?? '';
  const cookie = `${stateCookieName('google')}=${flowCookieValue(start, stateCookieName('google'))}`;
  return run(
    new Request(`http://example.com/users/auth/google/callback?code=c&state=${state}`, { headers: { Cookie: cookie }, redirect: 'manual' }),
  );
}

async function userIdOfSession(res: Response): Promise<string> {
  const value = flowCookieValue(res, '__Host-session_id');
  return (await cm.decrypt(value))!.split(':')[1];
}

/** Make one method of a Durable Object namespace's stubs fail, inside the object under test. */
function withFailing<T>(instance: any, binding: 'CREDENTIAL' | 'ACCOUNT' | 'USER', method: string, run: () => Promise<T>): Promise<T> {
  const realEnv = instance.env;
  const real = realEnv[binding];
  instance.env = {
    ...realEnv,
    [binding]: {
      idFromName: (name: string) => real.idFromName(name),
      idFromString: (id: string) => real.idFromString(id),
      get: (id: DurableObjectId) =>
        new Proxy(real.get(id), {
          get(target, prop) {
            if (prop === method) {
              return async () => {
                throw new Error('storage unavailable');
              };
            }
            const value = (target as any)[prop];
            return typeof value === 'function' ? value.bind(target) : value;
          },
        }),
    },
  };
  return run().finally(() => {
    instance.env = realEnv;
  });
}

describe('a deleted user stays deleted', () => {
  it('is gone for every check, including after the object restarts', async () => {
    const u = await user('Gone');
    expect(await u.stub.exists()).toBe(true);
    await system().deleteUser(u.id.toString());

    expect(await u.stub.exists()).toBe(false);
    expect((await u.stub.validateSession(u.sessionId)).valid).toBe(false);
    expect(await credentialDO('google').get(u.subject)).toBeNull();
    // A restart: a new object built on the same storage, with nothing kept in memory.
    await runInDurableObject(u.stub, async (instance: UserDO, state) => {
      const restarted: UserDO = new (instance.constructor as any)(state, (instance as any).env);
      expect(await restarted.exists()).toBe(false);
      expect((await restarted.validateSession(u.sessionId)).valid).toBe(false);
      await expect(restarted.createSession()).rejects.toThrow('deleted');
      await expect(restarted.updateProfile({ name: 'Back' })).rejects.toThrow('deleted');
      expect(state.storage.sql.exec('SELECT 1 FROM profile').toArray()).toHaveLength(0);
    });
  });

  it('refuses every write afterwards', async () => {
    const u = await user('Gone');
    await system().deleteUser(u.id.toString());

    await expect(u.stub.storeImage('avatar', PNG.buffer as ArrayBuffer, 'image/png')).rejects.toThrow('deleted');
    await expect(u.stub.createSession()).rejects.toThrow('deleted');
    await expect(u.stub.addCredential('google', 'again')).rejects.toThrow('deleted');
    await expect(u.stub.addMembership(env.ACCOUNT.newUniqueId().toString(), 1, true)).rejects.toThrow('deleted');
    await expect(u.stub.updateProfile({ name: 'Back' })).rejects.toThrow('deleted');
    await expect(u.stub.setFeatureOverride('beta', true)).rejects.toThrow('deleted');
    expect(await u.stub.getFeatureOverrides()).toEqual([]);
    expect((await u.stub.setEntitlements('google', u.subject, { provider: 'google', checked_at: 1, source: 'cron' }, 1)).written).toBe(
      false,
    );
    // A refresh that was about to start gets no turn, and leaves no retry row behind.
    expect(await u.stub.claimEntitlementRefresh('google', u.subject)).toEqual({ claimed: false });

    expect(await u.stub.getImage('avatar')).toBeNull();
    expect(await u.stub.getEntitlements('google', u.subject)).toBeNull();
    expect(await u.stub.exists()).toBe(false);
  });

  it('an avatar upload that finishes after the deletion is not stored or served', async () => {
    const u = await user('Uploader');
    // The request was authorized while the user existed; the deletion lands before the image is stored.
    const storeImage = (await import('../src/storage/UserDO')).UserDO.prototype.storeImage;
    vi.spyOn((await import('../src/storage/UserDO')).UserDO.prototype, 'storeImage').mockImplementationOnce(async function (
      this: UserDO,
      ...args: Parameters<UserDO['storeImage']>
    ) {
      await this.delete();
      return storeImage.apply(this, args);
    });

    const res = await SELF.fetch('http://example.com/users/me/avatar', {
      method: 'PUT',
      headers: { Cookie: u.cookie, 'Content-Type': 'image/png', 'Sec-Fetch-Site': 'same-origin' },
      body: PNG,
    });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(await env.IMAGE_STORAGE.get(`user/${u.id.toString()}/avatar`)).toBeNull();
    const served = await SELF.fetch(`http://example.com/users/api/users/${u.id.toString()}/avatar`);
    expect(served.status).toBe(404);
    await served.body?.cancel();
  });

  it('an image written while the deletion ran is taken out again', async () => {
    const u = await user('Uploader');
    const key = `user/${u.id.toString()}/avatar`;
    await runInDurableObject(u.stub, async (instance: UserDO) => {
      const realEnv = (instance as any).env;
      // The upload passed the first check; the whole deletion, image clean-up included, runs before
      // the bucket has the new image.
      (instance as any).env = {
        ...realEnv,
        IMAGE_STORAGE: {
          put: async (...args: Parameters<R2Bucket['put']>) => {
            await instance.delete();
            return realEnv.IMAGE_STORAGE.put(...args);
          },
          delete: (k: string) => realEnv.IMAGE_STORAGE.delete(k),
          list: (o: R2ListOptions) => realEnv.IMAGE_STORAGE.list(o),
          get: (k: string) => realEnv.IMAGE_STORAGE.get(k),
        },
      };
      try {
        await expect(instance.storeImage('avatar', PNG.buffer as ArrayBuffer, 'image/png')).rejects.toThrow('deleted');
      } finally {
        (instance as any).env = realEnv;
      }
    });
    expect(await env.IMAGE_STORAGE.get(key)).toBeNull();
  });

  it('an entitlement refresh that finishes after the deletion writes nothing', async () => {
    const u = await user('Patron');
    await u.stub.addCredential('patreon', 'p-1');
    await system().deleteUser(u.id.toString());
    const result = await u.stub.setEntitlements(
      'patreon',
      'p-1',
      { provider: 'patreon', checked_at: Date.now(), source: 'cron' },
      Date.now(),
    );
    expect(result.written).toBe(false);
    expect(await u.stub.getEntitlements('patreon', 'p-1')).toBeNull();
  });

  it('entitlements are not stored for a login method the user does not have', async () => {
    const u = await user('Patron');
    const result = await u.stub.setEntitlements('patreon', 'never-linked', { provider: 'patreon', checked_at: 5, source: 'cron' }, 5);
    expect(result.written).toBe(false);
    expect(await u.stub.getEntitlements('patreon', 'never-linked')).toBeNull();
  });
});

describe('deleting a user finishes or says it did not', () => {
  it('stops, wipes nothing and can be retried when a login method cannot be removed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const u = await user('Half');
    await runInDurableObject(u.stub, (instance: UserDO) =>
      withFailing(instance, 'CREDENTIAL', 'deleteIfOwner', async () => {
        await expect(instance.delete()).rejects.toThrow('login method');
      }),
    );

    // Still a whole user: profile, login method, session; and writable again.
    expect(await u.stub.exists()).toBe(true);
    expect((await u.stub.getProfile()).name).toBe('Half');
    expect(await u.stub.listCredentials()).toHaveLength(1);
    expect((await u.stub.validateSession(u.sessionId)).valid).toBe(true);
    await expect(u.stub.updateProfile({ name: 'Still here' })).resolves.toMatchObject({ success: true });

    // The retry finishes the job.
    await system().deleteUser(u.id.toString());
    expect(await u.stub.exists()).toBe(false);
    expect(await credentialDO('google').get(u.subject)).toBeNull();
  });

  it('keeps the user in the admin list when the deletion failed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const u = await user('Listed');
    await runInDurableObject(u.stub, (instance: UserDO) =>
      withFailing(instance, 'CREDENTIAL', 'deleteIfOwner', async () => {
        await expect(instance.delete()).rejects.toThrow();
      }),
    );
    expect(await system().getUsersByIds([u.id.toString()])).toHaveLength(1);
  });

  it("does not delete a login method that has become another user's", async () => {
    const u = await user('Old owner');
    const other = env.USER.newUniqueId().toString();
    await credentialDO('google').put({ subject_id: u.subject, user_id: other, provider: 'google' } as any);
    await system().deleteUser(u.id.toString());
    expect((await credentialDO('google').get(u.subject))?.user_id).toBe(other);
  });
});

describe('a login method left behind by a deleted user', () => {
  it('logs in as a new user, never as the deleted id', async () => {
    const u = await user('First life');
    await system().deleteUser(u.id.toString());
    // The leftover: the record that maps the provider identity to the deleted id is back.
    await credentialDO('google').put({ subject_id: u.subject, user_id: u.id.toString(), provider: 'google' } as any);

    const res = await googleLogin(u.subject);
    expect(res.status).toBe(302);
    const newId = await userIdOfSession(res);
    expect(newId).not.toBe(u.id.toString());
    expect((await credentialDO('google').get(u.subject))?.user_id).toBe(newId);
    expect(await u.stub.exists()).toBe(false);
  });

  it('does the same for a user wiped before deletions left a marker', async () => {
    const u = await user('Wiped long ago');
    // An old deletion: storage wiped, credential left behind, and no marker.
    await runInDurableObject(u.stub, async (_instance: UserDO, state) => {
      await state.storage.deleteAll();
    });
    // The object restarts and its constructor recreates the tables and an empty profile row.
    await runInDurableObject(u.stub, async (instance: UserDO, state) => {
      (instance as any).initSchema();
      state.storage.sql.exec('INSERT OR IGNORE INTO profile (id) VALUES (1)');
    });
    expect(Object.keys(await u.stub.getProfile()).length).toBeGreaterThan(0); // why the old check passed
    expect(await u.stub.exists()).toBe(false);

    const res = await googleLogin(u.subject);
    expect(res.status).toBe(302);
    expect(await userIdOfSession(res)).not.toBe(u.id.toString());
  });

  it('still logs an existing user in as themselves', async () => {
    const u = await user('Regular');
    const res = await googleLogin(u.subject);
    expect(res.status).toBe(302);
    expect(await userIdOfSession(res)).toBe(u.id.toString());
  });
});

describe('deleting an account', () => {
  async function account() {
    const u = await user('Account admin');
    const accountId = env.ACCOUNT.newUniqueId();
    const stub = env.ACCOUNT.get(accountId);
    await stub.updateInfo({ name: 'Team', plan: 'free' });
    await system().registerAccount({ id: accountId.toString(), name: 'Team', status: 'active', plan: 'free' } as any);
    await stub.addMember(u.id.toString(), 1);
    await u.stub.addMembership(accountId.toString(), 1, true);
    return { u, accountId, stub };
  }

  it('keeps the account listed and intact when a member could not be told', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { u, accountId, stub } = await account();
    await runInDurableObject(stub, (instance: AccountDO) =>
      withFailing(instance, 'USER', 'deleteMembership', async () => {
        await expect(instance.delete()).rejects.toThrow('member');
      }),
    );
    expect(await stub.memberRole(u.id.toString())).toBe(1);
    expect(await system().getAccountsByIds([accountId.toString()])).toHaveLength(1);

    // The admin's deletion fails loudly instead of dropping the index row.
    await runInDurableObject(system(), (instance: any) =>
      withFailing(instance, 'ACCOUNT', 'delete', async () => {
        await expect(instance.deleteAccount(accountId.toString())).rejects.toThrow();
      }),
    );
    expect(await system().getAccountsByIds([accountId.toString()])).toHaveLength(1);

    // And the retry works.
    await system().deleteAccount(accountId.toString());
    expect(await system().getAccountsByIds([accountId.toString()])).toHaveLength(0);
    expect(await stub.memberRole(u.id.toString())).toBeNull();
  });

  it('an avatar stored after the deletion is refused', async () => {
    const { accountId, stub } = await account();
    await system().deleteAccount(accountId.toString());
    await expect(stub.storeImage('avatar', PNG.buffer as ArrayBuffer, 'image/png')).rejects.toThrow('deleted');
    expect(await env.IMAGE_STORAGE.get(`account/${accountId.toString()}/avatar`)).toBeNull();
  });

  it('a plan change that did not reach the account is reported, and the list keeps the old plan', async () => {
    const { accountId } = await account();
    await runInDurableObject(system(), (instance: any) =>
      withFailing(instance, 'ACCOUNT', 'updateInfo', async () => {
        await expect(instance.updateAccount(accountId.toString(), { plan: 'pro' })).rejects.toThrow();
      }),
    );
    const [row] = await system().getAccountsByIds([accountId.toString()]);
    expect(row.plan).toBe('free');
  });

  describe('a deleted account takes nothing new', () => {
    const WEEK = 7 * 86_400_000;
    const memberRows = (stub: DurableObjectStub<AccountDO>) =>
      runInDurableObject(stub, async (_i, state) => state.storage.sql.exec('SELECT COUNT(*) AS n FROM members').one().n);

    it('refuses every write afterwards, and stores nothing', async () => {
      const { u, accountId, stub } = await account();
      const invitation = await stub.createInvitation(0, u.id.toString(), WEEK, {}, { maxMembers: 5 });
      await system().deleteAccount(accountId.toString());
      const joiner = await user('Late joiner');

      const writes: [string, () => Promise<unknown>][] = [
        ['addMember', () => stub.addMember(joiner.id.toString(), 1)],
        ['createInvitation', () => stub.createInvitation(1, u.id.toString(), WEEK, {}, { maxMembers: 5 })],
        ['acceptInvitation', () => stub.acceptInvitation(invitation.token, joiner.id.toString(), 10)],
        ['revokeInvitation', () => stub.revokeInvitation(invitation.id)],
        ['updateMemberRole', () => stub.updateMemberRole(u.id.toString(), 0)],
        ['setFeatureOverride', () => stub.setFeatureOverride('anything', true)],
        ['subscribe', () => stub.subscribe('free')],
        ['cancelSubscription', () => stub.cancelSubscription()],
        ['updateInfo', () => stub.updateInfo({ name: 'Back again' })],
      ];
      for (const [name, write] of writes) await expect(write(), name).rejects.toThrow('deleted');

      expect(await memberRows(stub)).toBe(0);
      expect(await joiner.stub.getMemberships()).toEqual([]);
      expect(await stub.getInfo()).toEqual({});
      expect(await stub.getMembers()).toEqual([]);
      expect(await stub.listInvitations()).toEqual([]);
      expect((await stub.getFeatureContext()).features).toEqual([]);
    });

    it('an invitation accepted while the account is being deleted adds nobody', async () => {
      const { u, accountId, stub } = await account();
      const invitation = await stub.createInvitation(0, u.id.toString(), WEEK, {}, { maxMembers: 5 });
      const joiner = await user('Racing joiner');
      let attempted = false;

      await runInDurableObject(stub, async (instance: AccountDO) => {
        const realEnv = (instance as any).env;
        const real = realEnv.USER;
        (instance as any).env = {
          ...realEnv,
          USER: {
            idFromString: (id: string) => real.idFromString(id),
            get: (id: DurableObjectId) =>
              new Proxy(real.get(id), {
                get(target, prop) {
                  if (prop === 'deleteMembership') {
                    // The deletion is telling a member; the invitation is accepted right now.
                    return async (...args: unknown[]) => {
                      attempted = true;
                      await expect(instance.acceptInvitation(invitation.token, joiner.id.toString(), 10)).rejects.toThrow('deleted');
                      await expect(instance.addMember(joiner.id.toString(), 0)).rejects.toThrow('deleted');
                      return (target as any).deleteMembership(...args);
                    };
                  }
                  const value = (target as any)[prop];
                  return typeof value === 'function' ? value.bind(target) : value;
                },
              }),
          },
        };
        try {
          await instance.delete();
        } finally {
          (instance as any).env = realEnv;
        }
      });

      expect(attempted).toBe(true);
      expect(await joiner.stub.getMemberships()).toEqual([]);
      expect(await u.stub.getMemberships()).toEqual([]);
      expect(await stub.memberRole(joiner.id.toString())).toBeNull();
      void accountId;
    });

    it('can be deleted again: the retry after a wipe that the admin list never heard of succeeds', async () => {
      const { accountId, stub } = await account();
      // The account wiped itself, and the admin index was not updated.
      await stub.delete();
      expect(await system().getAccountsByIds([accountId.toString()])).toHaveLength(1);

      await expect(stub.delete()).resolves.toEqual({ success: true });
      await expect(system().deleteAccount(accountId.toString())).resolves.toEqual({ success: true });
      expect(await system().getAccountsByIds([accountId.toString()])).toHaveLength(0);
    });

    it('still lets a member leave, so deleting a user is never blocked by a deleted account', async () => {
      const { u, accountId, stub } = await account();
      await stub.delete();
      await expect(stub.removeMember(u.id.toString())).resolves.toEqual({ success: true });
      void accountId;
    });
  });

  describe("a deleted user's own personal account", () => {
    /** The account a first login creates: marked personal, with the user as its only member. */
    async function personalAccount(name: string) {
      const u = await user(name);
      const accountId = env.ACCOUNT.newUniqueId();
      const stub = env.ACCOUNT.get(accountId);
      await stub.updateInfo({ name: `${name}'s account`, personal: true });
      await system().registerAccount({ id: accountId.toString(), name: `${name}'s account`, status: 'active', plan: 'free' } as any);
      await stub.addMember(u.id.toString(), 1);
      await u.stub.addMembership(accountId.toString(), 1, true);
      await stub.storeImage('avatar', PNG.buffer as ArrayBuffer, 'image/png');
      return { u, accountId, stub };
    }

    it('is deleted with the user: name, picture and its row in the admin list', async () => {
      const { u, accountId, stub } = await personalAccount('<img src=x onerror=alert(1)>');
      const other = await user('Bystander');
      const invitation = await stub.createInvitation(0, u.id.toString(), 7 * 86_400_000, {}, { maxMembers: 5 });

      await system().deleteUser(u.id.toString());

      expect(await system().getAccountsByIds([accountId.toString()])).toHaveLength(0);
      expect(await stub.getInfo()).toEqual({});
      expect(await env.IMAGE_STORAGE.get(`account/${accountId.toString()}/avatar`)).toBeNull();
      await expect(stub.acceptInvitation(invitation.token, other.id.toString(), 10)).rejects.toThrow('deleted');
      await expect(stub.updateInfo({ name: 'Back' })).rejects.toThrow('deleted');
      expect(await u.stub.exists()).toBe(false);
    });

    it('is deleted for a user who logged in for real', async () => {
      const subject = unique('g');
      const userId = await userIdOfSession(await googleLogin(subject));
      const userStub = env.USER.get(env.USER.idFromString(userId));
      const [membership] = await userStub.getMemberships();
      expect((await env.ACCOUNT.get(env.ACCOUNT.idFromString(membership.account_id)).getInfo()).personal).toBe(true);

      await system().deleteUser(userId);

      expect(await system().getAccountsByIds([membership.account_id])).toHaveLength(0);
      expect(await env.ACCOUNT.get(env.ACCOUNT.idFromString(membership.account_id)).getInfo()).toEqual({});
    });

    it('is kept when somebody else is in it', async () => {
      const { u, accountId, stub } = await personalAccount('Host');
      const guest = await user('Guest');
      await stub.addMember(guest.id.toString(), 0);

      await system().deleteUser(u.id.toString());

      expect((await stub.getInfo()).name).toBe("Host's account");
      expect(await stub.memberRole(guest.id.toString())).toBe(0);
      expect(await stub.memberRole(u.id.toString())).toBeNull();
      expect(await system().getAccountsByIds([accountId.toString()])).toHaveLength(1);
      expect(await env.IMAGE_STORAGE.get(`account/${accountId.toString()}/avatar`)).not.toBeNull();
    });

    it('an account that is not personal is kept, also with no members left', async () => {
      const { u, accountId, stub } = await account();
      await system().deleteUser(u.id.toString());

      expect((await stub.getInfo()).name).toBe('Team');
      const [row] = await system().getAccountsByIds([accountId.toString()]);
      expect(row.member_count).toBe(0);
    });

    it('a guest being deleted does not take the host personal account with them', async () => {
      const { u, accountId, stub } = await personalAccount('Host');
      const guest = await user('Guest');
      await stub.addMember(guest.id.toString(), 1);
      await guest.stub.addMembership(accountId.toString(), 1, false);

      await system().deleteUser(guest.id.toString());

      expect(await stub.memberRole(u.id.toString())).toBe(1);
      expect(await system().getAccountsByIds([accountId.toString()])).toHaveLength(1);
    });

    it('stops the deletion of the user when the account could not be deleted, and a retry finishes both', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const { u, accountId, stub } = await personalAccount('Retry');
      await runInDurableObject(stub, async (instance: AccountDO) => {
        const realEnv = (instance as any).env;
        (instance as any).env = {
          ...realEnv,
          IMAGE_STORAGE: {
            ...realEnv.IMAGE_STORAGE,
            list: async () => {
              throw new Error('bucket unavailable');
            },
          },
        };
      });

      await expect(system().deleteUser(u.id.toString())).rejects.toThrow('not deleted');
      expect(await u.stub.exists()).toBe(true);
      expect(await system().getAccountsByIds([accountId.toString()])).toHaveLength(1);
      expect((await stub.getInfo()).name).toBe("Retry's account");
      // The bucket is back; the admin tries again.
      await runInDurableObject(stub, async (instance: AccountDO) => {
        (instance as any).env = { ...(instance as any).env, IMAGE_STORAGE: env.IMAGE_STORAGE };
      });

      await expect(system().deleteUser(u.id.toString())).resolves.toEqual({ success: true });
      expect(await u.stub.exists()).toBe(false);
      expect(await system().getAccountsByIds([accountId.toString()])).toHaveLength(0);
      expect(await stub.getInfo()).toEqual({});
    });

    it('a personal account that was already wiped does not block the user, and leaves the admin list', async () => {
      const { u, accountId, stub } = await personalAccount('Half');
      await stub.delete();
      await u.stub.addMembership(accountId.toString(), 1, true);
      expect(await system().getAccountsByIds([accountId.toString()])).toHaveLength(1);

      await expect(system().deleteUser(u.id.toString())).resolves.toEqual({ success: true });
      expect(await system().getAccountsByIds([accountId.toString()])).toHaveLength(0);
    });
  });
});

describe('deleting images', () => {
  it('goes through every page of a listing', async () => {
    const deleted: string[] = [];
    const pages = [
      { objects: [{ key: 'p/1' }, { key: 'p/2' }], truncated: true, cursor: 'c1' },
      { objects: [{ key: 'p/3' }], truncated: true, cursor: 'c2' },
      { objects: [{ key: 'p/4' }], truncated: false },
    ];
    const cursors: (string | undefined)[] = [];
    const bucket = {
      list: async (options: { cursor?: string }) => {
        cursors.push(options.cursor);
        return pages.shift()!;
      },
      delete: async (keys: string[]) => {
        deleted.push(...keys);
      },
    };
    await deleteR2Prefix(bucket as any, 'p/');
    expect(deleted).toEqual(['p/1', 'p/2', 'p/3', 'p/4']);
    expect(cursors).toEqual([undefined, 'c1', 'c2']);
  });
});
