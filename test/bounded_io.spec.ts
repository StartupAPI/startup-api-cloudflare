import { env, SELF, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { fetchExternal, InsecureUrlError } from '../src/externalFetch';
import { fetchProfile } from '../src/auth/atproto/identity';
import { searchActorsTypeahead } from '../src/auth/atproto/typeahead';
import { createStartupAPI } from '../src/createStartupAPI';
import { CookieManager } from '../src/CookieManager';
import { MAX_API_BODY_BYTES } from '../src/limitedBody';
import { hmacMd5Hex } from '../src/webhooks/md5hmac';

/** A body with no Content-Length that keeps sending 16 KB chunks until it is cancelled. */
function endless(): { body: ReadableStream<Uint8Array>; cancelled: () => boolean; sent: () => number } {
  let cancelled = false;
  let sent = 0;
  const chunk = new TextEncoder().encode('x'.repeat(16 * 1024));
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent > 64 * 1024 * 1024) return controller.close(); // a backstop so a broken cap can't hang the test
      sent += chunk.byteLength;
      controller.enqueue(chunk);
    },
    cancel() {
      cancelled = true;
    },
  });
  return { body, cancelled: () => cancelled, sent: () => sent };
}

afterEach(() => vi.restoreAllMocks());

describe('fetchExternal', () => {
  it('refuses any URL that is not https: before sending anything', async () => {
    const spy = vi.spyOn(globalThis, 'fetch');
    for (const url of ['http://pds.example/xrpc', 'ftp://example.com/', 'data:text/plain,hi', 'file:///etc/passwd']) {
      await expect(fetchExternal(url)).rejects.toBeInstanceOf(InsecureUrlError);
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it('aborts a request that takes longer than the timeout', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
        }),
    );
    await expect(fetchExternal('https://slow.example/', {}, { timeoutMs: 50 })).rejects.toThrow();
  });

  it("keeps the caller's own abort signal", async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted by caller')));
        }),
    );
    const controller = new AbortController();
    const pending = fetchExternal('https://slow.example/', { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toThrow('aborted by caller');
  });
});

describe('responses from servers we do not control are read with a cap', () => {
  it('an atproto PDS that streams an endless profile gets no further than the cap', async () => {
    const stream = endless();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(stream.body, { headers: { 'Content-Type': 'application/json' } }));
    expect(await fetchProfile('https://evil-pds.example', 'did:plc:abcaaaaaaaaaaaaaaaaaaaaa', 'alice.test')).toEqual({
      name: 'alice.test',
    });
    expect(stream.cancelled()).toBe(true);
    expect(stream.sent()).toBeLessThan(1024 * 1024);
  });

  it('a profile from a PDS discovered with an http: URL is never fetched', async () => {
    const spy = vi.spyOn(globalThis, 'fetch');
    expect(await fetchProfile('http://evil-pds.example', 'did:plc:abcaaaaaaaaaaaaaaaaaaaaa', 'alice.test')).toEqual({ name: 'alice.test' });
    expect(spy).not.toHaveBeenCalled();
  });

  it('a typeahead host that streams an endless answer is skipped', async () => {
    const stream = endless();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(stream.body));
    expect(await searchActorsTypeahead([{ host: 'https://typeahead.example', avatarHosts: [] }], 'al')).toBeNull();
    expect(stream.cancelled()).toBe(true);
  });
});

describe('request bodies are read with a cap', () => {
  it('the Patreon webhook refuses an oversized body before hashing it', async () => {
    const api = createStartupAPI({ providers: { patreon: { entitlementWebhook: true } } });
    const stream = endless();
    const ctx = createExecutionContext();
    const res = await api.fetch(
      new Request('http://example.com/users/webhooks/patreon', {
        method: 'POST',
        headers: { 'X-Patreon-Signature': hmacMd5Hex(env.PATREON_WEBHOOK_SECRET!, ''), 'X-Patreon-Event': 'members:update' },
        body: stream.body,
      }),
      env,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(413);
    expect(stream.cancelled()).toBe(true);
  });

  it('a login start form with no Content-Length is refused once it passes the cap', async () => {
    const api = createStartupAPI({ providers: { google: {} } });
    const stream = endless();
    const ctx = createExecutionContext();
    const res = await api.fetch(
      new Request('http://example.com/users/auth/google', {
        method: 'POST',
        headers: { Origin: 'http://example.com', 'Content-Type': 'application/x-www-form-urlencoded' },
        body: stream.body,
      }),
      env,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(413);
    expect(stream.cancelled()).toBe(true);
  });

  it('an authenticated JSON API refuses a body over the cap', async () => {
    const cookieManager = new CookieManager(env.SESSION_SECRET);
    const id = env.USER.newUniqueId();
    const { sessionId } = await env.USER.get(id).createSession();
    const cookie = await cookieManager.encrypt(`${sessionId}:${id.toString()}`);
    const res = await SELF.fetch('http://example.com/users/api/me/profile', {
      method: 'POST',
      headers: { Cookie: `__Host-session_id=${cookie}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'x'.repeat(MAX_API_BODY_BYTES) }),
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('larger than');
  });
});
