import { env } from 'cloudflare:test';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { getValidAccessToken } from '../src/entitlements/tokenManager';
import { PatreonProvider } from '../src/auth/PatreonProvider';
import { GoogleProvider } from '../src/auth/GoogleProvider';
import { TwitchProvider } from '../src/auth/TwitchProvider';
import { AtprotoProvider } from '../src/auth/AtprotoProvider';
import { generateDpopKey } from '../src/auth/atproto/crypto';

const provider = () => PatreonProvider.create(env, 'http://example.com/users/auth')!;

describe('getValidAccessToken', () => {
  it('returns the existing token without refreshing when not expired', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    try {
      const token = await getValidAccessToken(env, provider(), {
        subject_id: 's-fresh',
        user_id: env.USER.newUniqueId().toString(),
        access_token: 'current',
        refresh_token: 'rt',
        expires_at: Date.now() + 3600_000,
      });
      expect(token).toBe('current');
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('refreshes an expired token and persists the new token to CredentialDO', async () => {
    const subjectId = 's-refresh';
    const userId = env.USER.newUniqueId().toString();
    const stub = env.CREDENTIAL.get(env.CREDENTIAL.idFromName('patreon'));
    await stub.put({ subject_id: subjectId, user_id: userId, access_token: 'old', refresh_token: 'rt-old', expires_at: Date.now() - 1000 });

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ access_token: 'new-token', refresh_token: 'rt-new', expires_in: 3600 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }) as any,
    );

    try {
      const token = await getValidAccessToken(env, provider(), {
        subject_id: subjectId,
        user_id: userId,
        access_token: 'old',
        refresh_token: 'rt-old',
        expires_at: Date.now() - 1000,
      });
      expect(token).toBe('new-token');
      expect(fetchSpy).toHaveBeenCalledOnce();

      const updated = await stub.get(subjectId);
      expect(updated.access_token).toBe('new-token');
      expect(updated.refresh_token).toBe('rt-new');
      expect(updated.expires_at).toBeGreaterThan(Date.now());
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('returns null when refresh fails', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network'));
    try {
      const token = await getValidAccessToken(env, provider(), {
        subject_id: 's-fail',
        user_id: env.USER.newUniqueId().toString(),
        access_token: 'old',
        refresh_token: 'rt',
        expires_at: Date.now() - 1000,
      });
      expect(token).toBeNull();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe('token refresh safeguards', () => {
  const stub = () => env.CREDENTIAL.get(env.CREDENTIAL.idFromName('patreon'));
  const expired = () => Date.now() - 1000;
  const tokenResponse = (n: number | string) =>
    new Response(JSON.stringify({ access_token: `AT-${n}`, refresh_token: `RT-${n}`, expires_in: 3600 }), {
      headers: { 'Content-Type': 'application/json' },
    });
  const oauthError = (status: number, error: string) =>
    new Response(JSON.stringify({ error, error_description: 'SECRET-DETAIL-FROM-PROVIDER' }), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });

  async function seed(subjectId: string) {
    const userId = env.USER.newUniqueId().toString();
    const credential = { subject_id: subjectId, user_id: userId, access_token: 'AT-0', refresh_token: 'RT-0', expires_at: expired() };
    await stub().put({ ...credential, profile_data: { name: 'Pat' } });
    await stub().putEntitlements(subjectId, {
      provider: 'patreon',
      checked_at: Date.now(),
      source: 'oauth',
      patreon: {
        patron_status: 'active_patron',
        is_active_patron: true,
        entitled_tier_ids: ['gold'],
        entitled_benefit_ids: [],
        pledge_amount_cents: 500,
      },
    });
    return credential;
  }

  it('keeps the stored entitlements and profile when it stores refreshed tokens', async () => {
    const credential = await seed('keep-ent');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => tokenResponse(1));
    try {
      expect(await getValidAccessToken(env, provider(), credential)).toBe('AT-1');
      const stored = await stub().get('keep-ent');
      expect(stored.refresh_token).toBe('RT-1');
      expect(stored.entitlements).toMatchObject({ patreon: { entitled_tier_ids: ['gold'] } });
      expect(stored.profile_data).toMatchObject({ name: 'Pat' });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('refreshes once when two requests need a new token at the same time', async () => {
    const credential = await seed('race');
    let calls = 0;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      calls++;
      await new Promise((resolve) => setTimeout(resolve, 100));
      return tokenResponse(calls);
    });
    try {
      const tokens = await Promise.all([
        getValidAccessToken(env, provider(), credential),
        getValidAccessToken(env, provider(), credential),
      ]);
      expect(calls).toBe(1);
      expect(tokens).toEqual(['AT-1', 'AT-1']);
      expect((await stub().get('race')).refresh_token).toBe('RT-1');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('uses tokens another request already refreshed, without spending the refresh token again', async () => {
    const stale = await seed('stale-copy');
    await stub().updateTokens('stale-copy', { access_token: 'AT-newer', refresh_token: 'RT-newer', expires_at: Date.now() + 3600_000 });
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    try {
      expect(await getValidAccessToken(env, provider(), stale)).toBe('AT-newer');
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('discards tokens the provider refuses (invalid_grant) and stops asking, keeping the entitlements', async () => {
    const credential = await seed('revoked');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => oauthError(400, 'invalid_grant'));
    try {
      expect(await getValidAccessToken(env, provider(), credential)).toBeNull();
      const stored = await stub().get('revoked');
      expect([stored.access_token, stored.refresh_token, stored.expires_at]).toEqual([null, null, null]);
      expect(stored.entitlements).toMatchObject({ patreon: { entitled_tier_ids: ['gold'] } });

      // The next check has nothing to refresh with: no call to the provider.
      expect(await getValidAccessToken(env, provider(), stored)).toBeNull();
      expect(fetchSpy).toHaveBeenCalledOnce();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it.each([
    ['a wrong client secret (invalid_client)', () => oauthError(401, 'invalid_client')],
    ['a provider outage', () => new Response('upstream down', { status: 503 })],
    ['an error without an OAuth code', () => new Response('Bad Request', { status: 400 })],
  ])('keeps the stored tokens after %s', async (label, respond) => {
    const subjectId = `kept-${label.length}`;
    const credential = await seed(subjectId);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => respond());
    try {
      expect(await getValidAccessToken(env, provider(), credential)).toBeNull();
      expect(await stub().get(subjectId)).toMatchObject({ access_token: 'AT-0', refresh_token: 'RT-0' });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("does not log the provider's error body or any token", async () => {
    const credential = await seed('quiet-log');
    const logged: string[] = [];
    const record = (...args: unknown[]) => void logged.push(args.map(String).join(' '));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(record);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(record);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => oauthError(401, 'invalid_client'));
    try {
      await getValidAccessToken(env, provider(), credential);
      expect(logged.join('\n')).toContain('HTTP 401 invalid_client');
      expect(logged.join('\n')).not.toMatch(/SECRET-DETAIL|RT-0|AT-0/);
    } finally {
      fetchSpy.mockRestore();
      errorSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it('lets a later request refresh after an abandoned claim lapses', async () => {
    // A 1s claim, not a few ms, so a slow run can't let it lapse between the first two calls.
    expect(await stub().claimTokenRefresh('lapse', 1000)).toBe(true);
    expect(await stub().claimTokenRefresh('lapse', 1000)).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(await stub().claimTokenRefresh('lapse', 1000)).toBe(true);
    await stub().releaseTokenRefresh('lapse');
  });
});

describe('token refresh for each provider', () => {
  const REDIRECT_BASE = 'http://example.com/users/auth';
  const expired = () => Date.now() - 1000;
  const urlOf = (input: RequestInfo | URL) => (typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);

  async function seed(providerName: string, subjectId: string, extra: Record<string, unknown> = {}) {
    const credential = {
      subject_id: subjectId,
      user_id: env.USER.newUniqueId().toString(),
      access_token: 'AT-0',
      refresh_token: 'RT-0',
      expires_at: expired(),
      ...extra,
    };
    await env.CREDENTIAL.get(env.CREDENTIAL.idFromName(providerName)).put(credential);
    return credential;
  }
  const stored = (providerName: string, subjectId: string) => env.CREDENTIAL.get(env.CREDENTIAL.idFromName(providerName)).get(subjectId);

  it('Google: posts the refresh grant to its token endpoint and keeps the refresh token Google does not replace', async () => {
    const credential = await seed('google', 'g-1');
    let request: { url: string; body: URLSearchParams } | undefined;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      request = { url: urlOf(input), body: new URLSearchParams(String(init?.body)) };
      return Response.json({ access_token: 'AT-g', expires_in: 3599, scope: 'openid email', token_type: 'Bearer' });
    });
    try {
      const provider = GoogleProvider.create(env, REDIRECT_BASE, { apiAccess: true })!;
      expect(await getValidAccessToken(env, provider, credential)).toBe('AT-g');
      expect(request!.url).toBe('https://oauth2.googleapis.com/token');
      expect(Object.fromEntries(request!.body)).toMatchObject({
        grant_type: 'refresh_token',
        refresh_token: 'RT-0',
        client_id: 'google-id',
      });
      expect(request!.body.get('client_secret')).toBeTruthy();
      expect(await stored('google', 'g-1')).toMatchObject({ access_token: 'AT-g', refresh_token: 'RT-0', scope: 'openid email' });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('Twitch: posts the refresh grant to its token endpoint and stores the replaced refresh token', async () => {
    const credential = await seed('twitch', 't-1');
    let url = '';
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      url = urlOf(input);
      return Response.json({
        access_token: 'AT-t',
        refresh_token: 'RT-t',
        expires_in: 14000,
        scope: ['user:read:email'],
        token_type: 'bearer',
      });
    });
    try {
      const provider = TwitchProvider.create(env, REDIRECT_BASE, { apiAccess: true })!;
      expect(await getValidAccessToken(env, provider, credential)).toBe('AT-t');
      expect(url).toBe('https://id.twitch.tv/oauth2/token');
      expect(await stored('twitch', 't-1')).toMatchObject({ access_token: 'AT-t', refresh_token: 'RT-t', scope: 'user:read:email' });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  describe('atproto', () => {
    const DID = 'did:plc:refreshdidaaaaaaaaaaaaaa';
    const realFetch = globalThis.fetch;
    afterEach(() => {
      globalThis.fetch = realFetch;
    });

    /** The account's discovery chain plus a token endpoint that demands a DPoP nonce first. */
    function mockAtproto(token: (body: URLSearchParams, headers: Headers) => Response) {
      const tokenCalls: { body: URLSearchParams; headers: Headers }[] = [];
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = urlOf(input);
        if (url === `https://plc.directory/${DID}`) {
          return Response.json({
            id: DID,
            alsoKnownAs: ['at://refresh.test'],
            service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'https://pds.test' }],
          });
        }
        if (url === 'https://pds.test/.well-known/oauth-protected-resource')
          return Response.json({ authorization_servers: ['https://auth.test'] });
        if (url === 'https://auth.test/.well-known/oauth-authorization-server') {
          return Response.json({
            issuer: 'https://auth.test',
            authorization_endpoint: 'https://auth.test/authorize',
            token_endpoint: 'https://auth.test/token',
            pushed_authorization_request_endpoint: 'https://auth.test/par',
          });
        }
        if (url === 'https://auth.test/token') {
          const call = { body: new URLSearchParams(String(init?.body)), headers: new Headers(init?.headers) };
          tokenCalls.push(call);
          if (tokenCalls.length === 1) {
            return new Response(JSON.stringify({ error: 'use_dpop_nonce' }), { status: 400, headers: { 'DPoP-Nonce': 'nonce-r' } });
          }
          return token(call.body, call.headers);
        }
        throw new Error(`Unexpected fetch in test: ${url}`);
      }) as typeof fetch;
      return tokenCalls;
    }

    const claims = (proof: string) => JSON.parse(atob(proof.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    const provider = () => AtprotoProvider.create(env, REDIRECT_BASE, { apiAccess: true })!;

    it("refreshes at the account's own server with a DPoP proof, and keeps the key", async () => {
      const dpopKey = JSON.stringify(await generateDpopKey());
      const credential = await seed('atproto', DID, { dpop_key: dpopKey });
      const calls = mockAtproto(() =>
        Response.json({ access_token: 'AT-a', refresh_token: 'RT-a', expires_in: 1800, scope: 'atproto', token_type: 'DPoP', sub: DID }),
      );

      expect(await getValidAccessToken(env, provider(), credential)).toBe('AT-a');

      expect(calls).toHaveLength(2); // the nonce challenge, then the real request
      expect(Object.fromEntries(calls[1].body)).toMatchObject({ grant_type: 'refresh_token', refresh_token: 'RT-0' });
      expect(calls[1].body.get('client_id')).toContain('oauth-client-metadata.json');
      expect(calls[1].body.has('client_secret')).toBe(false);
      expect(claims(calls[1].headers.get('DPoP')!)).toMatchObject({ htm: 'POST', htu: 'https://auth.test/token', nonce: 'nonce-r' });

      expect(await stored('atproto', DID)).toMatchObject({ access_token: 'AT-a', refresh_token: 'RT-a', dpop_key: dpopKey });
    });

    it('refuses tokens issued for another account', async () => {
      const credential = await seed('atproto', DID, { dpop_key: JSON.stringify(await generateDpopKey()) });
      mockAtproto(() =>
        Response.json({ access_token: 'AT-evil', refresh_token: 'RT-evil', expires_in: 1800, sub: 'did:plc:someoneelseaaaaaaaaaaaaa' }),
      );

      expect(await getValidAccessToken(env, provider(), credential)).toBeNull();
      expect(await stored('atproto', DID)).toMatchObject({ access_token: 'AT-0', refresh_token: 'RT-0' });
    });

    it('discards the tokens when the server refuses the refresh token', async () => {
      const credential = await seed('atproto', DID, { dpop_key: JSON.stringify(await generateDpopKey()) });
      mockAtproto(() => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 }));

      expect(await getValidAccessToken(env, provider(), credential)).toBeNull();
      const row = await stored('atproto', DID);
      expect([row.access_token, row.refresh_token]).toEqual([null, null]);
    });

    it('does not try without the key the tokens are bound to', async () => {
      const credential = await seed('atproto', DID);
      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      expect(await getValidAccessToken(env, provider(), credential)).toBe('AT-0');
      expect(fetchSpy).not.toHaveBeenCalled();
      fetchSpy.mockRestore();
    });
  });
});
