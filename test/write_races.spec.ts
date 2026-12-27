import { env, runInDurableObject } from 'cloudflare:test';
import { describe, it, expect } from 'vitest';
import { refreshEntitlements } from '../src/entitlements/service';
import type { UserDO } from '../src/storage/UserDO';

const credentialDO = (provider: string) => env.CREDENTIAL.get(env.CREDENTIAL.idFromName(provider));

async function userWithLogins(logins: [provider: string, subject: string][]) {
  const id = env.USER.newUniqueId();
  const stub = env.USER.get(id);
  await stub.updateProfile({ name: 'Racer' });
  for (const [provider, subject] of logins) {
    await stub.addCredential(provider, subject);
    await credentialDO(provider).put({ subject_id: subject, user_id: id.toString(), provider, access_token: 'token-' + subject } as any);
  }
  return { id, stub };
}

const unique = (prefix: string) => `${prefix}-${crypto.randomUUID().slice(0, 8)}`;

describe('entitlement writes keep only the newest answer', () => {
  const patreon = (status: string) => ({
    patron_status: status,
    is_active_patron: status === 'active_patron',
    entitled_tier_ids: [],
    entitled_benefit_ids: [],
    pledge_amount_cents: null,
  });
  const answer = (checkedAt: number, status: string) => ({
    provider: 'patreon',
    checked_at: checkedAt,
    source: 'oauth',
    patreon: patreon(status),
  });

  it('UserDO.setEntitlements does not replace a newer answer with an older one', async () => {
    const subject = unique('order');
    const { stub } = await userWithLogins([['patreon', subject]]);
    expect((await stub.setEntitlements('patreon', subject, answer(2000, 'former_patron'), 2000)).written).toBe(true);
    expect((await stub.setEntitlements('patreon', subject, answer(1000, 'active_patron'), 1000)).written).toBe(false);
    const stored = await stub.getEntitlements('patreon', subject);
    expect(stored?.checked_at).toBe(2000);
    expect(stored?.data.patreon.patron_status).toBe('former_patron');
    // A later answer still replaces it, and so does one from the same moment.
    expect((await stub.setEntitlements('patreon', subject, answer(2000, 'declined_patron'), 2000)).written).toBe(true);
    expect((await stub.setEntitlements('patreon', subject, answer(3000, 'active_patron'), 3000)).written).toBe(true);
    expect((await stub.getEntitlements('patreon', subject))?.data.patreon.patron_status).toBe('active_patron');
  });

  it('CredentialDO.putEntitlements does not either', async () => {
    const subject = unique('order');
    await userWithLogins([['patreon', subject]]);
    const cred = credentialDO('patreon');
    expect((await cred.putEntitlements(subject, answer(2000, 'former_patron'))).written).toBe(true);
    expect((await cred.putEntitlements(subject, answer(1000, 'active_patron'))).written).toBe(false);
    const stored = await cred.get(subject);
    expect(stored?.entitlements?.patreon?.patron_status).toBe('former_patron');
    expect((await cred.putEntitlements(subject, answer(3000, 'active_patron'))).written).toBe(true);
  });

  it('a slow refresh that asked before a pledge was cancelled cannot undo the webhook that came after', async () => {
    const subject = unique('slow');
    const { id, stub } = await userWithLogins([['patreon', subject]]);
    const credential = { subject_id: subject, user_id: id.toString(), access_token: 'token' };

    // The slow refresh asks Patreon while the pledge is active; its answer arrives late.
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => (releaseSlow = resolve));
    const slowProvider = {
      name: 'patreon',
      supportsEntitlements: () => true,
      fetchEntitlements: async () => {
        await slowGate;
        return { patreon: patreon('active_patron') };
      },
    };
    const webhookProvider = {
      name: 'patreon',
      supportsEntitlements: () => true,
      fetchEntitlements: async () => ({ patreon: patreon('former_patron') }),
    };

    const slow = refreshEntitlements(env as any, slowProvider as any, credential, 'oauth');
    await new Promise((resolve) => setTimeout(resolve, 5)); // the patron cancels; the webhook asks later
    const fromWebhook = await refreshEntitlements(env as any, webhookProvider as any, credential, 'webhook');
    expect(fromWebhook?.patreon?.patron_status).toBe('former_patron');

    releaseSlow();
    const fromSlow = await slow;

    // Both stores still hold the webhook's answer, and the slow refresh reports it too.
    expect((await stub.getEntitlements('patreon', subject))?.data.patreon.patron_status).toBe('former_patron');
    expect((await credentialDO('patreon').get(subject))?.entitlements?.patreon?.patron_status).toBe('former_patron');
    expect(fromSlow?.patreon?.patron_status).toBe('former_patron');
    expect(fromSlow?.patreon?.is_active_patron).toBe(false);
  });
});

describe('removing login methods at the same time', () => {
  it('never removes the last one', async () => {
    const a = unique('a');
    const b = unique('b');
    const { id, stub } = await userWithLogins([
      ['google', a],
      ['twitch', b],
    ]);

    const results = await Promise.allSettled([stub.deleteCredential('google', a), stub.deleteCredential('twitch', b)]);

    const refused = results.filter((r) => r.status === 'rejected');
    expect(refused).toHaveLength(1);
    expect(String((refused[0] as PromiseRejectedResult).reason)).toContain('Cannot delete the last credential');

    const left = await stub.listCredentials();
    expect(left).toHaveLength(1);
    // The one that is left still logs this user in.
    const stored = await credentialDO(left[0].provider).get(left[0].subject_id);
    expect(stored?.user_id).toBe(id.toString());
  });

  it('with three, two removals at once both succeed and one stays', async () => {
    const [a, b, c] = [unique('a'), unique('b'), unique('c')];
    const { stub } = await userWithLogins([
      ['google', a],
      ['twitch', b],
      ['patreon', c],
    ]);
    const results = await Promise.allSettled([stub.deleteCredential('google', a), stub.deleteCredential('twitch', b)]);
    expect(results.every((r) => r.status === 'fulfilled')).toBe(true);
    expect((await stub.listCredentials()).map((x: any) => x.provider)).toEqual(['patreon']);
  });

  it('keeps the login method listed when its removal fails part-way', async () => {
    const a = unique('a');
    const b = unique('b');
    const { stub } = await userWithLogins([
      ['google', a],
      ['twitch', b],
    ]);
    const { sessionId } = await stub.createSession({ provider: 'google', subject_id: a });

    await runInDurableObject(stub, async (instance: UserDO) => {
      const realEnv = (instance as any).env;
      (instance as any).env = {
        ...realEnv,
        CREDENTIAL: {
          idFromName: (name: string) => realEnv.CREDENTIAL.idFromName(name),
          get: () => ({
            delete: async () => {
              throw new Error('storage unavailable');
            },
          }),
        },
      };
      try {
        await expect(instance.deleteCredential('google', a)).rejects.toThrow('storage unavailable');
      } finally {
        (instance as any).env = realEnv;
      }
    });

    // Still linked (it still works at login), still listed, and its session was not ended.
    expect((await stub.listCredentials()).map((x: any) => x.provider).sort()).toEqual(['google', 'twitch']);
    expect((await credentialDO('google').get(a))?.user_id).toBeDefined();
    expect((await stub.validateSession(sessionId)).valid).toBe(true);
  });
});
