import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { createStartupAPI } from '../src/createStartupAPI';
import { CookieManager } from '../src/CookieManager';
import { sameOriginReturnUrl } from '../src/returnUrl';
import { isValidDid, normalizeHandle } from '../src/auth/atproto/identity';
import { cookieValue, startRequest, stateCookieName } from './helpers/authFlow';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

async function send(request: Request): Promise<Response> {
  const api = createStartupAPI();
  const ctx = createExecutionContext();
  const res = await api.fetch(request, env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

async function s256(verifier: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  return btoa(String.fromCharCode(...digest))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

const PROVIDERS = {
  google: {
    token: 'https://oauth2.googleapis.com/token',
    profileUrl: 'https://www.googleapis.com/oauth2/v2/userinfo',
    profile: (id: string) => ({ id, email: `${id}@example.com`, name: id, verified_email: true }),
  },
  twitch: {
    token: 'https://id.twitch.tv/oauth2/token',
    profileUrl: 'https://api.twitch.tv/helix/users',
    profile: (id: string) => ({ data: [{ id, email: `${id}@example.com`, display_name: id }] }),
  },
} as const;

/** Mock the provider's token and profile endpoints; returns the token request bodies it received. */
function mockProvider(provider: keyof typeof PROVIDERS, subject: string): URLSearchParams[] {
  const tokenBodies: URLSearchParams[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : (input as Request).url;
    if (url === PROVIDERS[provider].token) {
      tokenBodies.push(new URLSearchParams(String(init?.body)));
      return Response.json({ access_token: 'access', expires_in: 3600 });
    }
    if (url === PROVIDERS[provider].profileUrl) return Response.json(PROVIDERS[provider].profile(subject));
    throw new Error(`Unexpected fetch in test: ${url}`);
  }) as typeof fetch;
  return tokenBodies;
}

async function start(provider: string) {
  const res = await send(startRequest(`http://example.com/users/auth/${provider}`));
  expect(res.status).toBe(303);
  const location = new URL(res.headers.get('Location')!);
  const cookie = cookieValue(res, stateCookieName(provider));
  const saved = JSON.parse((await new CookieManager('dev-secret', 'oauth-state').decrypt(cookie))!);
  return { location, cookie, saved };
}

const callback = (provider: string, params: string, cookie: string) =>
  new Request(`http://example.com/users/auth/${provider}/callback?${params}`, {
    headers: { Cookie: `${stateCookieName(provider)}=${cookie}` },
    redirect: 'manual',
  });

describe.each(['google', 'twitch'] as const)('PKCE: %s', (provider) => {
  it('sends an S256 challenge, and keeps the verifier in the encrypted cookie only', async () => {
    const { location, saved } = await start(provider);
    expect(location.searchParams.get('code_challenge_method')).toBe('S256');
    const challenge = location.searchParams.get('code_challenge')!;
    expect(challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(saved.verifier).toMatch(/^[A-Za-z0-9_-]{43,128}$/);
    expect(await s256(saved.verifier)).toBe(challenge);
    expect(location.toString()).not.toContain(saved.verifier);
  });

  it('uses a new verifier for every flow', async () => {
    const a = await start(provider);
    const b = await start(provider);
    expect(a.saved.verifier).not.toBe(b.saved.verifier);
  });

  it('redeems the code with the verifier of the flow this browser started', async () => {
    const tokenBodies = mockProvider(provider, `pkce-${provider}`);
    const { location, cookie, saved } = await start(provider);
    const res = await send(callback(provider, `code=good&state=${location.searchParams.get('state')}`, cookie));
    expect(res.status).toBe(302);
    expect(tokenBodies).toHaveLength(1);
    expect(tokenBodies[0].get('code_verifier')).toBe(saved.verifier);
  });

  it('refuses a state cookie that carries no verifier, without redeeming the code', async () => {
    const tokenBodies = mockProvider(provider, `no-verifier-${provider}`);
    // A flow state as written before PKCE: right key, right state, no verifier.
    const cookie = await new CookieManager('dev-secret', 'oauth-state').encrypt(
      JSON.stringify({ provider, state: 'known-state', returnUrl: null, issuedAt: Date.now(), startedBy: null }),
    );
    const res = await send(callback(provider, 'code=planted&state=known-state', cookie));
    expect(res.status).toBe(400);
    expect(tokenBodies).toEqual([]);
    expect(res.headers.getSetCookie().some((c) => c.startsWith('__Host-session_id=') && !c.includes('Max-Age=0'))).toBe(false);
  });
});

describe('PKCE: patreon', () => {
  it('sends no challenge: Patreon does not offer PKCE', async () => {
    const { location, saved } = await start('patreon');
    expect(location.searchParams.has('code_challenge')).toBe(false);
    expect(saved.verifier).toBeUndefined();
  });
});

describe('return_url', () => {
  const ORIGIN = 'https://app.example';

  it.each([
    ['/dashboard', 'https://app.example/dashboard'],
    ['/a?b=c#d', 'https://app.example/a?b=c#d'],
    ['https://app.example/x', 'https://app.example/x'],
    ['dashboard', 'https://app.example/dashboard'],
  ])('accepts %s', (input, expected) => {
    expect(sameOriginReturnUrl(input, ORIGIN)).toBe(expected);
  });

  it.each([
    '//evil.example',
    '//evil.example/path',
    '/\\evil.example',
    '\\\\evil.example',
    '/\t/evil.example',
    '//[bad',
    '//evil.example:99999',
    '//evil.example:x',
    '///evil.example',
    'https://evil.example',
    'https://app.example.evil.example/',
    'https://app.example@evil.example/',
    'http://app.example/',
    'https://app.example:8443/',
    'javascript:alert(1)',
    'data:text/html,x',
    '',
  ])('refuses %j', (input) => {
    expect(sameOriginReturnUrl(input, ORIGIN)).toBeNull();
  });

  it('refuses everything when the origin itself is not a URL', () => {
    expect(sameOriginReturnUrl('/x', 'not a url')).toBeNull();
  });

  it('compares with the origin of AUTH_ORIGIN, whatever follows it', () => {
    expect(sameOriginReturnUrl('/x', 'https://app.example/')).toBe('https://app.example/x');
  });

  it.each(['//[bad', '//evil.example:99999', '/\\evil.example', '//evil.example'])('logout does not redirect to %j', async (target) => {
    const res = await send(
      new Request(`http://example.com/users/logout?return_url=${encodeURIComponent(target)}`, {
        method: 'POST',
        headers: { 'Sec-Fetch-Site': 'same-origin' },
        redirect: 'manual',
      }),
    );
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('/');
  });

  it.each(['//[bad', '//evil.example:99999', '/\\evil.example'])('login does not redirect to %j', async (target) => {
    mockProvider('google', `return-${target.length}-${target.charCodeAt(2)}`);
    const startRes = await send(startRequest('http://example.com/users/auth/google', { return_url: target }));
    const cookie = cookieValue(startRes, stateCookieName('google'));
    const state = new URL(startRes.headers.get('Location')!).searchParams.get('state');
    const res = await send(callback('google', `code=good&state=${state}`, cookie));
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('/');
  });
});

describe('atproto identifiers', () => {
  it.each(['alice.test', '@Alice.Example.COM', 'a-b.c-d.example', 'xn--nxasmq6b.example'])('accepts the handle %s', (handle) => {
    expect(normalizeHandle(handle)).toBe(handle.replace(/^@/, '').toLowerCase());
  });

  it.each([
    'alice',
    'alice.',
    '.alice.test',
    'alice..test',
    'alice.test/path',
    'alice.test?x=1',
    'alice.test#x',
    'alice.test:8080',
    'user@alice.test',
    'user:pass@alice.test',
    '127.0.0.1',
    '169.254.169.254',
    '[::1]',
    'localhost',
    '-alice.test',
    'alice-.test',
    'alice.test\\@evil.test',
    'alice.test%2Fpath',
    'alice.test evil.test',
    'ａlice.test',
    `${'a'.repeat(64)}.test`,
    `${'a.'.repeat(130)}test`,
    '',
  ])('refuses the handle %j', (handle) => {
    expect(normalizeHandle(handle)).toBeNull();
  });

  it.each([42, null, undefined, {}, ['alice.test']])('refuses a handle that is not a string: %j', (handle) => {
    expect(normalizeHandle(handle)).toBeNull();
  });

  it.each(['did:plc:ewvi7nxzyoun6zhxrhs64oiz', 'did:web:example.com', 'did:web:example.com:users:alice'])('accepts the DID %s', (did) => {
    expect(isValidDid(did)).toBe(true);
  });

  it.each([
    'did:plc:short',
    'did:plc:ewvi7nxzyoun6zhxrhs64oiz/../x',
    'did:plc:EWVI7NXZYOUN6ZHXRHS64OIZ',
    'did:plc:ewvi7nxzyoun6zhxrhs64oi1',
    'did:web:example.com%3A8080',
    'did:web:example.com%2Fpath',
    'did:web:127.0.0.1',
    'did:web:localhost',
    'did:web:user@example.com',
    'did:web:example.com:..:x',
    'did:web:example.com:a%2Fb',
    'did:web:example.com:',
    'did:web:',
    'did:key:z6Mk',
    'did:',
    42,
    null,
  ])('refuses the DID %j', (did) => {
    expect(isValidDid(did)).toBe(false);
  });
});
