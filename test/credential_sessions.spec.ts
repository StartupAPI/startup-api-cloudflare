import { env, SELF } from 'cloudflare:test';
import { describe, it, expect } from 'vitest';
import { CookieManager } from '../src/CookieManager';

const cm = new CookieManager('dev-secret');

/** A user with the given logins; returns its stub, id and a session per login. */
async function userWith(logins: Array<[string, string]>) {
  const id = env.USER.newUniqueId();
  const stub = env.USER.get(id);
  await stub.updateProfile({ name: 'Owner' });
  for (const [provider, subject] of logins) {
    await env.CREDENTIAL.get(env.CREDENTIAL.idFromName(provider)).put({ user_id: id.toString(), subject_id: subject, profile_data: {} });
    await stub.addCredential(provider, subject);
  }
  return { id, stub };
}

async function session(stub: DurableObjectStub<any>, id: DurableObjectId, meta: Record<string, unknown>) {
  const { sessionId } = await stub.createSession(meta);
  return { sessionId, cookie: `__Host-session_id=${await cm.encrypt(`${sessionId}:${id.toString()}`)}` };
}

async function remove(cookie: string, provider: string, subject_id: string) {
  return SELF.fetch('http://example.com/users/api/me/credentials', {
    method: 'DELETE',
    headers: { Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider, subject_id }),
  });
}

describe('removing a login method', () => {
  it('ends the sessions that login created, and only those', async () => {
    const { id, stub } = await userWith([
      ['google', 'g-keep'],
      ['twitch', 't-remove'],
    ]);
    const google = await session(stub, id, { provider: 'google', subject_id: 'g-keep' });
    const twitch = await session(stub, id, { provider: 'twitch', subject_id: 't-remove' });

    expect((await remove(google.cookie, 'twitch', 't-remove')).status).toBe(200);

    expect((await stub.validateSession(twitch.sessionId)).valid).toBe(false);
    expect((await stub.validateSession(google.sessionId)).valid).toBe(true);
  });

  it("with two logins of one provider, ends only the removed one's sessions", async () => {
    const { id, stub } = await userWith([
      ['atproto', 'did:plc:mineaaaaaaaaaaaaaaaaaaaa'],
      ['atproto', 'did:web:added.example'],
    ]);
    const mine = await session(stub, id, { provider: 'atproto', subject_id: 'did:plc:mineaaaaaaaaaaaaaaaaaaaa' });
    const added = await session(stub, id, { provider: 'atproto', subject_id: 'did:web:added.example' });

    expect((await remove(mine.cookie, 'atproto', 'did:web:added.example')).status).toBe(200);

    expect((await stub.validateSession(added.sessionId)).valid).toBe(false);
    expect((await stub.validateSession(mine.sessionId)).valid).toBe(true);
  });

  it('ends sessions from before sessions recorded their login, when they came from that provider', async () => {
    const { id, stub } = await userWith([
      ['google', 'g-old'],
      ['twitch', 't-old'],
    ]);
    const google = await session(stub, id, { provider: 'google', subject_id: 'g-old' });
    const oldTwitch = await session(stub, id, { provider: 'twitch' });

    expect((await remove(google.cookie, 'twitch', 't-old')).status).toBe(200);
    expect((await stub.validateSession(oldTwitch.sessionId)).valid).toBe(false);
  });

  it('records the login a session was created with, so the profile can tell which one is current', async () => {
    const { id, stub } = await userWith([
      ['atproto', 'did:plc:firstaaaaaaaaaaaaaaaaaaa'],
      ['atproto', 'did:plc:secondaaaaaaaaaaaaaaaaaa'],
    ]);
    const second = await session(stub, id, { provider: 'atproto', subject_id: 'did:plc:secondaaaaaaaaaaaaaaaaaa' });

    expect((await stub.validateSession(second.sessionId)).credential).toEqual({
      provider: 'atproto',
      subject_id: 'did:plc:secondaaaaaaaaaaaaaaaaaa',
    });

    // The profile page locks only the current login, so the other one of the same provider can be removed.
    const html = await (await SELF.fetch('http://example.com/users/profile', { headers: { Cookie: second.cookie } })).text();
    const buttons = [...html.matchAll(/<button class="remove-btn"[^>]*data-subject-id="([^"]+)"[^>]*>/g)].map((m) => [
      m[1],
      m[0].includes('disabled'),
    ]);
    expect(buttons).toEqual(
      expect.arrayContaining([
        ['did:plc:secondaaaaaaaaaaaaaaaaaa', true],
        ['did:plc:firstaaaaaaaaaaaaaaaaaaa', false],
      ]),
    );
  });

  it('ends a session that recorded its login id as a number', async () => {
    const { id, stub } = await userWith([
      ['google', 'g-keep'],
      ['twitch', '12345'],
    ]);
    const google = await session(stub, id, { provider: 'google', subject_id: 'g-keep' });
    const twitch = await session(stub, id, { provider: 'twitch', subject_id: 12345 });
    expect((await stub.validateSession(twitch.sessionId)).credential).toMatchObject({ provider: 'twitch', subject_id: '12345' });

    expect((await remove(google.cookie, 'twitch', '12345')).status).toBe(200);
    expect((await stub.validateSession(twitch.sessionId)).valid).toBe(false);
    expect((await stub.validateSession(google.sessionId)).valid).toBe(true);
  });
});
