import { env, SELF, runInDurableObject } from 'cloudflare:test';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { CookieManager } from '../src/CookieManager';
import { TokenCipher } from '../src/crypto/tokenCipher';
import type { CredentialDO } from '../src/storage/CredentialDO';
import { run as runReencryptScript } from '../scripts/reencrypt-stored-data.mjs';

// wrangler.test.jsonc: SESSION_SECRET is the current key, SESSION_SECRET_PREVIOUS the one before a rotation.
const CURRENT = 'dev-secret';
const PREVIOUS = 'previous-dev-secret-before-rotation';
const TOKEN = 'test-maintenance-token-0123456789abcdef';

afterEach(() => vi.restoreAllMocks());

const credentialStub = (provider: string) => env.CREDENTIAL.get(env.CREDENTIAL.idFromName(provider));
const aad = (subject: string, column: string) => `credential:${subject}:${column}`;

/** Write a credential row exactly as given, bypassing CredentialDO's own encryption. */
async function insertRaw(provider: string, subject: string, values: { access_token?: string | null; refresh_token?: string | null }) {
  await runInDurableObject(credentialStub(provider), async (_i: CredentialDO, state) => {
    state.storage.sql.exec(
      'INSERT OR REPLACE INTO credentials (subject_id, user_id, access_token, refresh_token) VALUES (?, ?, ?, ?)',
      subject,
      'u',
      values.access_token ?? null,
      values.refresh_token ?? null,
    );
  });
}

async function raw(provider: string, subject: string): Promise<any> {
  return runInDurableObject(
    credentialStub(provider),
    async (_i: CredentialDO, state) =>
      state.storage.sql.exec('SELECT access_token, refresh_token FROM credentials WHERE subject_id = ?', subject).next().value,
  );
}

const underPrevious = (value: string, subject: string, column: string) =>
  new TokenCipher({ SESSION_SECRET: PREVIOUS }).encrypt(value, aad(subject, column));
const underUnknownKey = (value: string, subject: string, column: string) =>
  new TokenCipher({ SESSION_SECRET: 'a-key-that-no-one-has-anymore-0000' }).encrypt(value, aad(subject, column));

describe('cookies during a SESSION_SECRET rotation', () => {
  it('accepts cookies encrypted with the previous secret and says so', async () => {
    const old = await new CookieManager(PREVIOUS).encrypt('sid:doid');
    const cm = CookieManager.fromEnv({ SESSION_SECRET: CURRENT, SESSION_SECRET_PREVIOUS: PREVIOUS });
    expect(await cm.decryptWithKeyInfo(old)).toEqual({ value: 'sid:doid', current: false });
    expect(await cm.decryptWithKeyInfo(await cm.encrypt('x'))).toEqual({ value: 'x', current: true });
    expect(await new CookieManager(CURRENT).decrypt(old)).toBeNull();
  });

  it('re-issues a session cookie under the current secret on the next page view', async () => {
    const id = env.USER.newUniqueId();
    await env.USER.get(id).updateProfile({ name: 'Rotating' });
    const { sessionId } = await env.USER.get(id).createSession({ provider: 'test' }, 30 * 24 * 60 * 60 * 1000);
    const oldCookie = await new CookieManager(PREVIOUS).encrypt(`${sessionId}:${id.toString()}`);
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('OK'));

    const res = await SELF.fetch('http://example.com/some-page', { headers: { Cookie: `session_id=${oldCookie}` } });
    const reissued = res.headers.getSetCookie().find((c) => c.startsWith('session_id='))!;
    const value = reissued.split(';')[0].slice('session_id='.length);
    expect(value).not.toBe(oldCookie);
    expect(await new CookieManager(CURRENT).decryptWithKeyInfo(value)).toEqual({ value: `${sessionId}:${id.toString()}`, current: true });
  });
});

describe('cookie clean-up during a SESSION_SECRET rotation', () => {
  it('keeps cookies under the previous secret, and still clears ones no configured secret can read', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('OK'));
    const cleared = async (cookie: string) => {
      const res = await SELF.fetch('http://example.com/some-page', { headers: { Cookie: cookie } });
      return res.headers.getSetCookie().filter((c) => c.includes('Max-Age=0'));
    };

    const previous = await new CookieManager(PREVIOUS).encrypt('sid:doid');
    expect(await cleared(`backup_session_id=${previous}`)).toEqual([]);

    const unknown = await new CookieManager('a-key-that-no-one-has-anymore-0000').encrypt('sid:doid');
    expect((await cleared(`backup_session_id=${unknown}`)).some((c) => c.startsWith('backup_session_id='))).toBe(true);
  });

  it('does not accept the pre-0.13.13 shared key of either secret', async () => {
    for (const secret of [CURRENT, PREVIOUS]) {
      const raw = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret));
      const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt']);
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode('sid:doid')));
      const combined = new Uint8Array(12 + ct.length);
      combined.set(iv);
      combined.set(ct, 12);
      const cookie = btoa(String.fromCharCode(...combined))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
      expect(await CookieManager.fromEnv(env).decrypt(cookie)).toBeNull();
    }
  });
});

describe('TokenCipher.inspect', () => {
  it('tells current, previous, plaintext, undecryptable and empty values apart', async () => {
    const cipher = new TokenCipher({ SESSION_SECRET: CURRENT, SESSION_SECRET_PREVIOUS: PREVIOUS });
    expect((await cipher.inspect(await cipher.encrypt('a', 'x'), 'x')).state).toBe('current');
    expect(await cipher.inspect(await new TokenCipher({ SESSION_SECRET: PREVIOUS }).encrypt('b', 'x'), 'x')).toEqual({
      state: 'previous',
      value: 'b',
    });
    expect(await cipher.inspect('plain', 'x')).toEqual({ state: 'plaintext', value: 'plain' });
    expect((await cipher.inspect(await underUnknownKey('c', 's', 'access_token'), aad('s', 'access_token'))).state).toBe('undecryptable');
    expect((await cipher.inspect(null, 'x')).state).toBe('empty');
  });

  it('encrypts with TOKEN_ENCRYPTION_KEY when set, and still reads values under its previous value', async () => {
    const before = await new TokenCipher({ SESSION_SECRET: CURRENT, TOKEN_ENCRYPTION_KEY: 'old-token-key-0123456789abcdef0123' }).encrypt(
      't',
      'x',
    );
    const rotated = new TokenCipher({
      SESSION_SECRET: CURRENT,
      TOKEN_ENCRYPTION_KEY: 'new-token-key-0123456789abcdef0123',
      TOKEN_ENCRYPTION_KEY_PREVIOUS: 'old-token-key-0123456789abcdef0123',
    });
    expect(await rotated.inspect(before, 'x')).toEqual({ state: 'previous', value: 't' });
    expect((await rotated.inspect(await rotated.encrypt('t', 'x'), 'x')).state).toBe('current');
  });
});

describe('CredentialDO.reencrypt', () => {
  it('moves old-key and plaintext values to the current key, leaves current ones, and counts what it cannot read', async () => {
    const stub = credentialStub('patreon');
    await insertRaw('patreon', 'rot-prev', {
      access_token: await underPrevious('AT-prev', 'rot-prev', 'access_token'),
      refresh_token: await underPrevious('RT-prev', 'rot-prev', 'refresh_token'),
    });
    await insertRaw('patreon', 'rot-plain', { access_token: 'AT-plain' });
    await insertRaw('patreon', 'rot-lost', { access_token: await underUnknownKey('AT-lost', 'rot-lost', 'access_token') });

    const dry = await stub.reencrypt({ dryRun: true });
    expect(dry.reencrypted).toBeGreaterThanOrEqual(2);
    expect((await raw('patreon', 'rot-plain')).access_token).toBe('AT-plain'); // dry run changed nothing

    const result = await stub.reencrypt({});
    expect(result.undecryptable).toBeGreaterThanOrEqual(1);
    expect(result.cleared).toBe(0);

    const current = new TokenCipher({ SESSION_SECRET: CURRENT });
    const prev = await raw('patreon', 'rot-prev');
    expect(await current.inspect(prev.access_token, aad('rot-prev', 'access_token'))).toEqual({ state: 'current', value: 'AT-prev' });
    expect(await current.inspect(prev.refresh_token, aad('rot-prev', 'refresh_token'))).toEqual({ state: 'current', value: 'RT-prev' });
    expect((await current.inspect((await raw('patreon', 'rot-plain')).access_token, aad('rot-plain', 'access_token'))).state).toBe(
      'current',
    );

    // A second pass has nothing left to move; clearUndecryptable drops what no key can read.
    const again = await stub.reencrypt({ clearUndecryptable: true });
    expect(again.reencrypted + again.encrypted).toBe(0);
    expect(again.cleared).toBeGreaterThanOrEqual(1);
    expect((await raw('patreon', 'rot-lost')).access_token).toBeNull();
  });

  it('works in batches with a cursor', async () => {
    const stub = credentialStub('twitch');
    for (const s of ['b-1', 'b-2', 'b-3']) await insertRaw('twitch', s, { access_token: `AT-${s}` });
    const first = await stub.reencrypt({ limit: 2 });
    expect(first.scanned).toBe(2);
    expect(first.cursor).not.toBeNull();
    const rest = await stub.reencrypt({ limit: 1000, after: first.cursor! });
    expect(rest.cursor).toBeNull();
  });
});

describe('maintenance API', () => {
  const api = (path: string, init: RequestInit = {}) => SELF.fetch(`http://example.com/users/admin/api/maintenance/${path}`, init);
  const bearer = { Authorization: `Bearer ${TOKEN}` };

  it('refuses requests without the maintenance token or an admin session', async () => {
    expect((await api('keys')).status).toBe(403);
    expect((await api('keys', { headers: { Authorization: 'Bearer wrong-token-wrong-token-wrong-token!!' } })).status).toBe(403);
    expect((await api('reencrypt', { method: 'POST', body: '{}' })).status).toBe(403);
  });

  it('reports which keys are configured, never their values', async () => {
    const res = await api('keys', { headers: bearer });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(CURRENT);
    expect(text).not.toContain(PREVIOUS);
    expect(JSON.parse(text)).toMatchObject({
      session_secret_previous: true,
      token_encryption_key: false,
      tokens_encrypted_with: 'SESSION_SECRET',
    });
  });

  it('accepts an admin session too', async () => {
    const admin = env.USER.idFromName('admin');
    const { sessionId } = await env.USER.get(admin).createSession();
    const cookie = `session_id=${await new CookieManager(CURRENT).encrypt(`${sessionId}:${admin.toString()}`)}`;
    expect((await api('keys', { headers: { Cookie: cookie } })).status).toBe(200);
  });

  it('rejects a malformed cursor', async () => {
    const res = await api('reencrypt', { method: 'POST', headers: bearer, body: JSON.stringify({ cursor: 'not-a-cursor' }) });
    expect(res.status).toBe(400);
  });

  it('the script walks every provider to the end and re-encrypts old values', async () => {
    await insertRaw('google', 'script-1', { refresh_token: await underPrevious('RT-script', 'script-1', 'refresh_token') });
    const lines: string[] = [];
    const totals = await runReencryptScript(
      { url: 'http://example.com', token: TOKEN, usersPath: '/users/', batch: 50, dryRun: false, clearUndecryptable: false },
      { fetch: (input: RequestInfo | URL, init?: RequestInit) => SELF.fetch(input as any, init), log: (l: string) => lines.push(l) },
    );
    expect(totals.reencrypted).toBeGreaterThanOrEqual(1);
    expect(lines.at(-1)).toMatch(/credentials checked/);
    const value = (await raw('google', 'script-1')).refresh_token;
    expect(await new TokenCipher({ SESSION_SECRET: CURRENT }).inspect(value, aad('script-1', 'refresh_token'))).toEqual({
      state: 'current',
      value: 'RT-script',
    });
  });
});
