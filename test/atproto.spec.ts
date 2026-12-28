import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { createStartupAPI } from '../src/createStartupAPI';
import { CookieManager } from '../src/CookieManager';
import { ATPROTO_FLOW_COOKIE, cookieValue, startRequest } from './helpers/authFlow';

// atproto is a public OAuth client (no secret); including its config key enables it.
const atprotoConfig = { providers: { atproto: {} } } as const;

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

/**
 * Mock the full atproto discovery + OAuth chain. `parCalls` records every PAR/token request so tests can
 * assert DPoP/PKCE behavior. The PAR endpoint deliberately demands a DPoP nonce on the first hit to
 * exercise the `use_dpop_nonce` retry.
 */
function installAtprotoMocks(
  opts: {
    onPar?: (init: RequestInit) => void;
    onToken?: (init: RequestInit) => void;
    onSession?: (init: RequestInit) => void;
    /** false → getSession responds without email fields, emulating a token lacking `account:email`. */
    sessionEmail?: boolean;
    /** Non-2xx status for the getSession endpoint, to exercise the best-effort path. */
    sessionStatus?: number;
  } = {},
) {
  let parHits = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : (input as Request).url;
    const headers = new Headers(init?.headers);

    if (url === 'https://alice.test/.well-known/atproto-did') {
      return new Response('did:plc:alicedidaaaaaaaaaaaaaaaa', { status: 200 });
    }
    if (url === 'https://plc.directory/did:plc:alicedidaaaaaaaaaaaaaaaa') {
      return Response.json({
        id: 'did:plc:alicedidaaaaaaaaaaaaaaaa',
        alsoKnownAs: ['at://alice.test'],
        service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'https://pds.test' }],
      });
    }
    if (url === 'https://pds.test/.well-known/oauth-protected-resource') {
      return Response.json({ authorization_servers: ['https://auth.test'] });
    }
    if (url === 'https://auth.test/.well-known/oauth-authorization-server') {
      return Response.json({
        issuer: 'https://auth.test',
        authorization_endpoint: 'https://auth.test/authorize',
        token_endpoint: 'https://auth.test/token',
        pushed_authorization_request_endpoint: 'https://auth.test/par',
      });
    }
    if (url === 'https://auth.test/par') {
      opts.onPar?.({ ...init, headers });
      parHits++;
      // First call: demand a DPoP nonce. Second call: succeed.
      if (parHits === 1) {
        return new Response(JSON.stringify({ error: 'use_dpop_nonce' }), { status: 400, headers: { 'DPoP-Nonce': 'nonce-1' } });
      }
      return new Response(JSON.stringify({ request_uri: 'urn:ietf:params:oauth:request_uri:abc', expires_in: 60 }), {
        status: 201,
        headers: { 'DPoP-Nonce': 'nonce-2' },
      });
    }
    if (url === 'https://auth.test/token') {
      opts.onToken?.({ ...init, headers });
      return Response.json({
        access_token: 'atproto-access-token',
        token_type: 'DPoP',
        refresh_token: 'atproto-refresh-token',
        expires_in: 3600,
        scope: 'atproto',
        sub: 'did:plc:alicedidaaaaaaaaaaaaaaaa',
      });
    }
    if (url === 'https://pds.test/xrpc/com.atproto.server.getSession') {
      opts.onSession?.({ ...init, headers });
      if (opts.sessionStatus) return new Response('session unavailable', { status: opts.sessionStatus });
      // The real PDS omits the email fields when the token lacks the `account:email` permission.
      return Response.json({
        did: 'did:plc:alicedidaaaaaaaaaaaaaaaa',
        handle: 'alice.test',
        ...(opts.sessionEmail === false ? {} : { email: 'alice@example.com', emailConfirmed: true }),
      });
    }
    if (url.startsWith('https://pds.test/xrpc/com.atproto.repo.getRecord')) {
      return Response.json({ value: { displayName: 'Alice in AT' } });
    }
    throw new Error(`Unexpected fetch in test: ${url}`);
  }) as typeof fetch;
}

/** The handle form's POST: the start URL's query sent as the form's fields. */
function toStart(url: string, cookie?: string): Request {
  const parsed = new URL(url);
  return startRequest(parsed.origin + parsed.pathname, Object.fromEntries(parsed.searchParams), cookie);
}

/** Submit the handle form (a POST) through a configured instance and return the response. */
async function post(config: Parameters<typeof createStartupAPI>[0], url: string): Promise<Response> {
  const api = createStartupAPI(config);
  const ctx = createExecutionContext();
  const res = await api.fetch(toStart(url), env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

/** Fetch a URL through a configured instance and return the response. */
async function get(config: Parameters<typeof createStartupAPI>[0], url: string): Promise<Response> {
  const api = createStartupAPI(config);
  const ctx = createExecutionContext();
  const res = await api.fetch(new Request(url), env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

/** base64url(SHA-256(token)) — the expected `ath` claim of a DPoP proof bound to `token` (RFC 9449 §4.2). */
async function athOf(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

/** Decode the payload of an (unverified) JWT/DPoP proof. */
function jwtPayload(jwt: string): Record<string, any> {
  return JSON.parse(atob(jwt.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
}

/** Run the full start → callback dance for alice.test against mocked endpoints; returns the callback response. */
async function completeLogin(api: ReturnType<typeof createStartupAPI>): Promise<Response> {
  const cm = new CookieManager('dev-secret');
  const startCtx = createExecutionContext();
  const startRes = await api.fetch(toStart('http://example.com/users/auth/atproto?handle=alice.test'), env, startCtx);
  await waitOnExecutionContext(startCtx);
  const flowCookie = cookieValue(startRes, ATPROTO_FLOW_COOKIE);
  const flow = JSON.parse((await cm.forPurpose('atproto-flow').decrypt(flowCookie))!);

  const cbCtx = createExecutionContext();
  const cbRes = await api.fetch(
    new Request(`http://example.com/users/auth/atproto/callback?code=authcode&state=${flow.state}&iss=https://auth.test`, {
      headers: { Cookie: `${ATPROTO_FLOW_COOKIE}=${flowCookie}` },
      redirect: 'manual',
    }),
    env,
    cbCtx,
  );
  await waitOnExecutionContext(cbCtx);
  return cbRes;
}

describe('atproto provider', () => {
  describe('client-metadata document', () => {
    it('is served at the conventional domain root by default, which is also the client_id', async () => {
      const res = await get(atprotoConfig, 'http://example.com/oauth-client-metadata.json');

      expect(res.status).toBe(200);
      const meta = (await res.json()) as Record<string, any>;
      expect(meta.client_id).toBe('http://example.com/oauth-client-metadata.json');
      expect(meta.client_uri).toBe('http://example.com');
      expect(meta.redirect_uris).toEqual(['http://example.com/users/auth/atproto/callback']);
      expect(meta.token_endpoint_auth_method).toBe('none');
      expect(meta.dpop_bound_access_tokens).toBe(true);
      expect(meta.scope).toContain('atproto');

      // Only one URL can be the client id (the document must be fetched from it), so no alias is kept
      // under the auth path in root mode.
      const old = await get(atprotoConfig, 'http://example.com/users/auth/atproto/client-metadata.json');
      expect(old.status).toBe(404);
    });

    it('is not served at the root when atproto is disabled', async () => {
      // Without the provider, the root path falls through to the regular (asset/origin) handling.
      const res = await get({}, 'http://example.com/oauth-client-metadata.json');
      expect(res.status).not.toBe(200);
    });

    it('stays under USERS_PATH with useRootOAuthClientMetadata: false', async () => {
      const config = { providers: { atproto: { useRootOAuthClientMetadata: false } } };
      const res = await get(config, 'http://example.com/users/auth/atproto/client-metadata.json');

      expect(res.status).toBe(200);
      const meta = (await res.json()) as Record<string, any>;
      expect(meta.client_id).toBe('http://example.com/users/auth/atproto/client-metadata.json');
      expect(meta.redirect_uris).toEqual(['http://example.com/users/auth/atproto/callback']);

      const root = await get(config, 'http://example.com/oauth-client-metadata.json');
      expect(root.status).not.toBe(200);
    });

    it('uses a self-hosted document as client_id and serves a reference copy under USERS_PATH', async () => {
      const config = {
        providers: { atproto: { useRootOAuthClientMetadata: false, customOAuthClientMetadataURL: '/oauth-client-metadata.json' } },
      };
      // StartupAPI does not claim the root path — the app owner serves their own file there.
      const root = await get(config, 'http://example.com/oauth-client-metadata.json');
      expect(root.status).not.toBe(200);

      // The reference copy advertises the owner's URL as client_id so it can be mirrored verbatim.
      const ref = await get(config, 'http://example.com/users/auth/atproto/client-metadata.json');
      expect(ref.status).toBe(200);
      const meta = (await ref.json()) as Record<string, any>;
      expect(meta.client_id).toBe('http://example.com/oauth-client-metadata.json');
      expect(meta.redirect_uris).toEqual(['http://example.com/users/auth/atproto/callback']);

      // The custom client_id is what the authorization server is told (PAR + authorize redirect).
      let parBody: URLSearchParams | undefined;
      installAtprotoMocks({ onPar: (init) => (parBody = new URLSearchParams((init.body as string) ?? '')) });
      const res = await post(config, 'http://example.com/users/auth/atproto?handle=alice.test');
      expect(res.status).toBe(303);
      expect(new URL(res.headers.get('Location')!).searchParams.get('client_id')).toBe('http://example.com/oauth-client-metadata.json');
      expect(parBody!.get('client_id')).toBe('http://example.com/oauth-client-metadata.json');
    });

    it('accepts an absolute https:// self-hosted document URL', async () => {
      const config = {
        providers: {
          atproto: {
            useRootOAuthClientMetadata: false,
            customOAuthClientMetadataURL: 'https://www.example.com/oauth-client-metadata.json',
          },
        },
      };
      const ref = await get(config, 'http://example.com/users/auth/atproto/client-metadata.json');
      const meta = (await ref.json()) as Record<string, any>;
      expect(meta.client_id).toBe('https://www.example.com/oauth-client-metadata.json');
      expect(meta.client_uri).toBe('https://www.example.com');
    });

    it('rejects customOAuthClientMetadataURL unless useRootOAuthClientMetadata is false', () => {
      expect(() => createStartupAPI({ providers: { atproto: { customOAuthClientMetadataURL: '/oauth-client-metadata.json' } } })).toThrow(
        /useRootOAuthClientMetadata: false/,
      );
      expect(() =>
        createStartupAPI({ providers: { atproto: { useRootOAuthClientMetadata: true, customOAuthClientMetadataURL: '/x.json' } } }),
      ).toThrow(/useRootOAuthClientMetadata: false/);
    });

    it('rejects a customOAuthClientMetadataURL that is neither root-relative nor https://', () => {
      for (const bad of ['oauth-client-metadata.json', '//cdn.example.com/x.json', 'http://example.com/x.json']) {
        expect(() =>
          createStartupAPI({ providers: { atproto: { useRootOAuthClientMetadata: false, customOAuthClientMetadataURL: bad } } }),
        ).toThrow(/root-relative path/);
      }
    });
  });

  it('shows a handle-entry form when no identifier is provided', async () => {
    const api = createStartupAPI(atprotoConfig);
    const ctx = createExecutionContext();
    const res = await api.fetch(new Request('http://example.com/users/auth/atproto'), env, ctx);
    await waitOnExecutionContext(ctx);

    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('text/html');
    // Auth page hardening: not framable, not cached (it can reflect the user's handle).
    expect(res.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'");
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    // Must NOT set form-action: submitting this form 302-redirects to the user's own auth server
    // (any PDS), and form-action is enforced across the redirect chain — restricting it breaks login.
    expect(res.headers.get('Content-Security-Policy')).not.toContain('form-action');
    const html = await res.text();
    expect(html).toContain('name="handle"');
    // The field validates natively (works without JS) and is described by its hint.
    const { HANDLE_OR_DID_PATTERN } = await import('../src/auth/AtprotoProvider');
    const pattern = new RegExp(`^(?:${HANDLE_OR_DID_PATTERN})$`, 'v');
    expect(['alice.test', '@alice.bsky.social', 'did:plc:abc123'].every((v) => pattern.test(v))).toBe(true);
    expect(['alice', 'alice.', 'did:plc:'].some((v) => pattern.test(v))).toBe(false);
    expect(html).toContain('pattern="');
    expect(html).toContain('aria-describedby="handle-hint"');
    expect(html).not.toContain('aria-invalid');
  });

  it('serves the error page non-framable and non-cacheable', async () => {
    const { renderAuthError } = await import('../src/auth/errorPage');
    const res = renderAuthError('Could not resolve handle "x"', 500, '/users/');
    expect(res.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'");
    expect(res.headers.get('Cache-Control')).toBe('no-store');
  });

  it('resolves identity, performs PAR with DPoP + PKCE (with nonce retry), and redirects', async () => {
    let parInit: RequestInit | undefined;
    let parDpopProofs = 0;
    installAtprotoMocks({
      onPar: (init) => {
        parInit = init;
        if (new Headers(init.headers).get('DPoP')) parDpopProofs++;
      },
    });

    const api = createStartupAPI(atprotoConfig);
    const ctx = createExecutionContext();
    const res = await api.fetch(toStart('http://example.com/users/auth/atproto?handle=alice.test&return_url=/dashboard'), env, ctx);
    await waitOnExecutionContext(ctx);

    expect(res.status).toBe(303);
    const location = new URL(res.headers.get('Location')!);
    expect(location.origin + location.pathname).toBe('https://auth.test/authorize');
    expect(location.searchParams.get('request_uri')).toBe('urn:ietf:params:oauth:request_uri:abc');
    expect(location.searchParams.get('client_id')).toBe('http://example.com/oauth-client-metadata.json');

    // PAR carried a DPoP proof on each attempt and the PKCE challenge.
    expect(parDpopProofs).toBe(2);
    const parBody = new URLSearchParams((parInit!.body as string) ?? '');
    expect(parBody.get('code_challenge_method')).toBe('S256');
    expect(parBody.get('code_challenge')).toBeTruthy();
    expect(parBody.get('login_hint')).toBe('alice.test');

    // The flow state cookie was set and round-trips through CookieManager.
    const flowValue = cookieValue(res, ATPROTO_FLOW_COOKIE);
    expect(flowValue).not.toBe('');
    const flow = JSON.parse((await new CookieManager('dev-secret', 'atproto-flow').decrypt(flowValue))!);
    expect(flow.did).toBe('did:plc:alicedidaaaaaaaaaaaaaaaa');
    expect(flow.tokenEndpoint).toBe('https://auth.test/token');
    expect(flow.returnUrl).toBe('/dashboard');
    expect(flow.dpopNonce).toBe('nonce-2');
  });

  it('completes the callback: DPoP token exchange, profile, session, and credential', async () => {
    let tokenDpop: string | null = null;
    let tokenBody: URLSearchParams | undefined;
    let sessionAuth: string | null = null;
    let sessionDpop: string | null = null;
    installAtprotoMocks({
      onToken: (init) => {
        tokenDpop = new Headers(init.headers).get('DPoP');
        tokenBody = new URLSearchParams((init.body as string) ?? '');
      },
      onSession: (init) => {
        const headers = new Headers(init.headers);
        sessionAuth = headers.get('Authorization');
        sessionDpop = headers.get('DPoP');
      },
    });

    const api = createStartupAPI(atprotoConfig);
    const cm = new CookieManager('dev-secret');

    // 1. Start the flow to obtain a valid (encrypted) flow-state cookie + its state value.
    const startCtx = createExecutionContext();
    const startRes = await api.fetch(toStart('http://example.com/users/auth/atproto?handle=alice.test'), env, startCtx);
    await waitOnExecutionContext(startCtx);
    const flowCookie = cookieValue(startRes, ATPROTO_FLOW_COOKIE);
    const flow = JSON.parse((await cm.forPurpose('atproto-flow').decrypt(flowCookie))!);

    // 2. Hit the callback with the matching state + issuer and the flow cookie.
    const cbCtx = createExecutionContext();
    const cbRes = await api.fetch(
      new Request(`http://example.com/users/auth/atproto/callback?code=authcode&state=${flow.state}&iss=https://auth.test`, {
        headers: { Cookie: `${ATPROTO_FLOW_COOKIE}=${flowCookie}` },
        redirect: 'manual',
      }),
      env,
      cbCtx,
    );
    await waitOnExecutionContext(cbCtx);

    expect(cbRes.status).toBe(302);
    expect(cbRes.headers.get('Location')).toBe('/');

    // Token exchange was DPoP-bound and PKCE-verified.
    expect(tokenDpop).toBeTruthy();
    expect(tokenBody!.get('grant_type')).toBe('authorization_code');
    expect(tokenBody!.get('code_verifier')).toBe(flow.verifier);

    // getSession presented the DPoP-bound access token: Authorization header plus a proof whose `ath`
    // claim binds it to this very token (RFC 9449 §4.2).
    expect(sessionAuth).toBe('DPoP atproto-access-token');
    const sessionProof = jwtPayload(sessionDpop!);
    expect(sessionProof.htm).toBe('GET');
    expect(sessionProof.htu).toBe('https://pds.test/xrpc/com.atproto.server.getSession');
    expect(sessionProof.ath).toBe(await athOf('atproto-access-token'));

    // Session cookie set; transient flow cookie cleared.
    const cookies = cbRes.headers.getSetCookie();
    expect(cookies.some((c) => c.startsWith('__Host-session_id='))).toBe(true);
    expect(cookies.some((c) => c.startsWith(`${ATPROTO_FLOW_COOKIE}=`) && c.includes('Max-Age=0'))).toBe(true);

    // Credential persisted under the atproto provider, keyed by DID.
    const credentialStub = env.CREDENTIAL.get(env.CREDENTIAL.idFromName('atproto'));
    const cred = await credentialStub.get('did:plc:alicedidaaaaaaaaaaaaaaaa');
    expect(cred).not.toBeNull();
    // Without apiAccess the tokens were only needed to read the profile: nothing is stored.
    expect(cred.access_token).toBeNull();
    expect(cred.refresh_token).toBeNull();
    expect(cred.dpop_key).toBeNull();
    expect(cred.profile_data.name).toBe('Alice in AT');
    // The handle is stored alongside the DID so the credentials UI can show "handle (did)".
    expect(cred.profile_data.handle).toBe('alice.test');
    // The `account:email` grant: the PDS returned the email via getSession and it is stored like for
    // the classic OAuth providers.
    expect(cred.profile_data.email).toBe('alice@example.com');
    // The PDS said `emailConfirmed: true`, but a PDS can be run by the account's owner: never verified.
    expect(cred.profile_data.verified_email).toBe(false);
  });

  it('with apiAccess, keeps the tokens and the DPoP key they are bound to', async () => {
    installAtprotoMocks();
    const cbRes = await completeLogin(createStartupAPI({ providers: { atproto: { apiAccess: true } } }));
    expect(cbRes.status).toBe(302);

    const cred = await env.CREDENTIAL.get(env.CREDENTIAL.idFromName('atproto')).get('did:plc:alicedidaaaaaaaaaaaaaaaa');
    expect(cred.access_token).toBe('atproto-access-token');
    const jwk = JSON.parse(cred.dpop_key);
    expect(jwk).toMatchObject({ kty: 'EC', crv: 'P-256' });
    expect(jwk.d).toBeDefined(); // the private part, needed to sign DPoP proofs later
  });

  it("logs in when the authorization server sends a scope that isn't a string, and stores none", async () => {
    installAtprotoMocks();
    const inner = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : (input as Request).url;
      if (url === 'https://auth.test/token') {
        return Response.json({
          access_token: 'atproto-access-token',
          token_type: 'DPoP',
          expires_in: 3600,
          scope: new Array(20_000).fill(0), // ~40 KB: under the response cap, far over 256 entries
          sub: 'did:plc:alicedidaaaaaaaaaaaaaaaa',
        });
      }
      return inner(input, init);
    }) as typeof fetch;

    const cbRes = await completeLogin(createStartupAPI({ providers: { atproto: { apiAccess: true } } }));

    expect(cbRes.status).toBe(302);
    const cred = await env.CREDENTIAL.get(env.CREDENTIAL.idFromName('atproto')).get('did:plc:alicedidaaaaaaaaaaaaaaaa');
    expect(cred.scope ?? null).toBeNull();
  });

  // Valid JSON that never says how long it is, so only reading it reveals the size: `json` with a
  // padding field of `bytes` spaces added.
  const unsizedJson = (json: Record<string, unknown>, bytes: number) =>
    new ReadableStream({
      start(controller) {
        const encoder = new TextEncoder();
        controller.enqueue(encoder.encode(JSON.stringify(json).slice(0, -1) + ',"padding":"'));
        const chunk = encoder.encode(' '.repeat(16 * 1024));
        for (let sent = 0; sent < bytes; sent += chunk.byteLength) controller.enqueue(chunk);
        controller.enqueue(encoder.encode('"}'));
        controller.close();
      },
    });
  const tokenJson = { access_token: 'atproto-access-token', token_type: 'DPoP', expires_in: 3600, sub: 'did:plc:alicedidaaaaaaaaaaaaaaaa' };

  for (const [label, body] of [
    ['with a Content-Length', () => JSON.stringify({ ...tokenJson, padding: ' '.repeat(100 * 1024) })],
    ['without a Content-Length', () => unsizedJson(tokenJson, 200 * 1024)],
  ] as const) {
    it(`refuses an oversized token response ${label}, without logging in`, async () => {
      await env.CREDENTIAL.get(env.CREDENTIAL.idFromName('atproto')).delete('did:plc:alicedidaaaaaaaaaaaaaaaa');
      installAtprotoMocks();
      const inner = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : (input as Request).url;
        if (url === 'https://auth.test/token') return new Response(body(), { headers: { 'Content-Type': 'application/json' } });
        return inner(input, init);
      }) as typeof fetch;

      const cbRes = await completeLogin(createStartupAPI({ providers: { atproto: { apiAccess: true } } }));

      expect(cbRes.status).not.toBe(302);
      expect(cbRes.headers.getSetCookie().some((c) => c.startsWith('__Host-session_id=') && !c.includes('Max-Age=0'))).toBe(false);
      expect(await env.CREDENTIAL.get(env.CREDENTIAL.idFromName('atproto')).get('did:plc:alicedidaaaaaaaaaaaaaaaa')).toBeNull();
    });
  }

  it('refuses an oversized pushed authorization response', async () => {
    installAtprotoMocks();
    const inner = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : (input as Request).url;
      if (url === 'https://auth.test/par')
        return new Response(unsizedJson({ request_uri: 'urn:ietf:params:oauth:request_uri:big', expires_in: 60 }, 200 * 1024), {
          status: 201,
        });
      return inner(input, init);
    }) as typeof fetch;

    const ctx = createExecutionContext();
    const res = await createStartupAPI(atprotoConfig).fetch(toStart('http://example.com/users/auth/atproto?handle=alice.test'), env, ctx);
    await waitOnExecutionContext(ctx);
    expect(res.status).not.toBe(302);
    expect(res.headers.getSetCookie().some((c) => c.includes(ATPROTO_FLOW_COOKIE))).toBe(false);
  });

  it('logs in without an email when the PDS omits it (no account:email grant)', async () => {
    installAtprotoMocks({ sessionEmail: false });
    const cbRes = await completeLogin(createStartupAPI(atprotoConfig));

    expect(cbRes.status).toBe(302);
    const credentialStub = env.CREDENTIAL.get(env.CREDENTIAL.idFromName('atproto'));
    const cred = await credentialStub.get('did:plc:alicedidaaaaaaaaaaaaaaaa');
    expect(cred).not.toBeNull();
    expect(cred.profile_data.email).toBeUndefined();
    expect(cred.profile_data.verified_email).toBeUndefined();
  });

  it('still logs in when getSession fails entirely', async () => {
    installAtprotoMocks({ sessionStatus: 500 });
    const cbRes = await completeLogin(createStartupAPI(atprotoConfig));

    expect(cbRes.status).toBe(302);
    const credentialStub = env.CREDENTIAL.get(env.CREDENTIAL.idFromName('atproto'));
    const cred = await credentialStub.get('did:plc:alicedidaaaaaaaaaaaaaaaa');
    expect(cred).not.toBeNull();
    expect(cred.profile_data.email).toBeUndefined();
    // The public profile fetch is independent of the session call and still succeeded.
    expect(cred.profile_data.name).toBe('Alice in AT');
  });

  it('binds DPoP proofs to an access token via ath only when one is given', async () => {
    const { createDpopProof, generateDpopKey } = await import('../src/auth/atproto/crypto');
    const key = await generateDpopKey();

    // Authorization-server proofs (PAR, token) carry no ath — unchanged behavior.
    const plain = jwtPayload(await createDpopProof(key, 'POST', 'https://auth.test/par'));
    expect(plain.ath).toBeUndefined();

    // Resource-server proofs hash the presented access token into ath.
    const bound = jwtPayload(await createDpopProof(key, 'GET', 'https://pds.test/xrpc/com.atproto.server.getSession', undefined, 'tok'));
    expect(bound.ath).toBe(await athOf('tok'));
    expect(bound.htu).toBe('https://pds.test/xrpc/com.atproto.server.getSession');
  });

  it('rejects a callback whose state does not match the flow cookie', async () => {
    installAtprotoMocks();
    const api = createStartupAPI(atprotoConfig);

    const startCtx = createExecutionContext();
    const startRes = await api.fetch(toStart('http://example.com/users/auth/atproto?handle=alice.test'), env, startCtx);
    await waitOnExecutionContext(startCtx);
    const flowCookie = cookieValue(startRes, ATPROTO_FLOW_COOKIE);

    const cbCtx = createExecutionContext();
    const cbRes = await api.fetch(
      new Request('http://example.com/users/auth/atproto/callback?code=authcode&state=WRONG&iss=https://auth.test', {
        headers: { Cookie: `${ATPROTO_FLOW_COOKIE}=${flowCookie}` },
      }),
      env,
      cbCtx,
    );
    await waitOnExecutionContext(cbCtx);

    expect(cbRes.status).toBe(500);
    expect(await cbRes.text()).toContain('State mismatch');
  });

  it('re-renders the handle form (pre-filled) with an inline error when resolution fails', async () => {
    // Every identity lookup fails → resolveHandleToDid throws "Could not resolve handle ...".
    globalThis.fetch = (async () => new Response('not found', { status: 404 })) as typeof fetch;

    const api = createStartupAPI(atprotoConfig);
    const ctx = createExecutionContext();
    const res = await api.fetch(toStart('http://example.com/users/auth/atproto?handle=ghost.invalid'), env, ctx);
    await waitOnExecutionContext(ctx);

    expect(res.status).toBe(400);
    expect(res.headers.get('Content-Type')).toContain('text/html');
    const html = await res.text();
    expect(html).toContain('name="handle"'); // the entry form is shown again
    expect(html).toContain('value="ghost.invalid"'); // with the handle pre-filled to retry
    expect(html).toContain('role="alert"'); // and an error banner
    expect(html).toContain('Could not resolve handle &quot;ghost.invalid&quot; to a DID');
  });

  it('HTML-escapes an untrusted handle when re-rendering the error form', async () => {
    globalThis.fetch = (async () => new Response('not found', { status: 404 })) as typeof fetch;

    const api = createStartupAPI(atprotoConfig);
    const ctx = createExecutionContext();
    const malicious = encodeURIComponent('"><script>alert(1)</script>');
    const res = await api.fetch(toStart(`http://example.com/users/auth/atproto?handle=${malicious}`), env, ctx);
    await waitOnExecutionContext(ctx);

    const html = await res.text();
    expect(html).not.toContain('<script>alert(1)</script>'); // no markup breaks out
    expect(html).toContain('&lt;script&gt;'); // it is encoded instead
  });

  it('enables atproto by presence of its config key, and opts out via enabled: false', async () => {
    const { getActiveProviders } = await import('../src/handlers/utils');
    // Present (even empty) → enabled.
    expect(getActiveProviders(env, { atproto: {} })).toContain('atproto');
    // Absent → disabled.
    expect(getActiveProviders(env)).not.toContain('atproto');
    // Explicit opt-out → disabled.
    expect(getActiveProviders(env, { atproto: { enabled: false } })).not.toContain('atproto');
  });

  it('enables atproto via the ATPROTO_ENABLED env flag, with factory enabled:false still winning', async () => {
    const { getActiveProviders } = await import('../src/handlers/utils');
    // Env flag on, no factory config → enabled.
    for (const truthy of ['true', '1', 'YES', 'on']) {
      expect(getActiveProviders({ ...env, ATPROTO_ENABLED: truthy })).toContain('atproto');
    }
    // Non-truthy / unset env values → disabled.
    for (const falsy of ['false', '0', '', 'nope']) {
      expect(getActiveProviders({ ...env, ATPROTO_ENABLED: falsy })).not.toContain('atproto');
    }
    // Explicit factory opt-out overrides a truthy env flag.
    expect(getActiveProviders({ ...env, ATPROTO_ENABLED: 'true' }, { atproto: { enabled: false } })).not.toContain('atproto');
  });

  // Runs last: its callback test logs alice in, and the main callback test expects a first login.
  describe('verifying the account returned by the authorization server', () => {
    /**
     * Layer extra routes over installAtprotoMocks and optionally replace the token response. The flow
     * always starts for alice.test, whose authorization server is https://auth.test.
     */
    function withRoutes(routes: Record<string, () => Response>, token?: Record<string, unknown>) {
      installAtprotoMocks();
      const inner = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : (input as Request).url;
        if (token && url === 'https://auth.test/token') return Response.json(token);
        for (const [prefix, respond] of Object.entries(routes)) {
          if (url === prefix || url.startsWith(prefix + '?')) return respond();
        }
        return inner(input, init);
      }) as typeof fetch;
    }

    /** A DID document whose PDS is `pds`, whose PDS names `issuer` as its authorization server. */
    function identityRoutes(did: string, pds: string, issuer: string, handle: string): Record<string, () => Response> {
      return {
        [`https://plc.directory/${did}`]: () =>
          Response.json({
            id: did,
            alsoKnownAs: [`at://${handle}`],
            service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: pds }],
          }),
        [`${pds}/.well-known/oauth-protected-resource`]: () => Response.json({ authorization_servers: [issuer] }),
        [`${issuer}/.well-known/oauth-authorization-server`]: () =>
          Response.json({
            issuer,
            authorization_endpoint: `${issuer}/authorize`,
            token_endpoint: `${issuer}/token`,
            pushed_authorization_request_endpoint: `${issuer}/par`,
          }),
        [`${pds}/xrpc/com.atproto.repo.getRecord`]: () => Response.json({ value: { displayName: `Profile from ${pds}` } }),
        [`${pds}/xrpc/com.atproto.server.getSession`]: () => Response.json({ did, handle }),
        // The handle resolves back to the DID, so it is the account's.
        [`https://${handle}/.well-known/atproto-did`]: () => new Response(did),
      };
    }

    const token = (sub?: string) => ({
      access_token: 'atproto-access-token',
      token_type: 'DPoP',
      expires_in: 3600,
      scope: 'atproto',
      ...(sub ? { sub } : {}),
    });

    /** Start the flow for alice.test, then hit the callback with `query` appended to code + state. */
    async function callback(query = '&iss=https://auth.test'): Promise<Response> {
      const api = createStartupAPI(atprotoConfig);
      const cm = new CookieManager('dev-secret');
      const startCtx = createExecutionContext();
      const startRes = await api.fetch(toStart('http://example.com/users/auth/atproto?handle=alice.test'), env, startCtx);
      await waitOnExecutionContext(startCtx);
      const flowCookie = cookieValue(startRes, ATPROTO_FLOW_COOKIE);
      const flow = JSON.parse((await cm.forPurpose('atproto-flow').decrypt(flowCookie))!);

      const cbCtx = createExecutionContext();
      const res = await api.fetch(
        new Request(`http://example.com/users/auth/atproto/callback?code=authcode&state=${flow.state}${query}`, {
          headers: { Cookie: `${ATPROTO_FLOW_COOKIE}=${flowCookie}` },
          redirect: 'manual',
        }),
        env,
        cbCtx,
      );
      await waitOnExecutionContext(cbCtx);
      return res;
    }

    const setsSession = (res: Response) =>
      res.headers.getSetCookie().some((c) => c.startsWith('__Host-session_id=') && !c.includes('Max-Age=0'));

    it("rejects a token whose sub is another account's DID that this authorization server is not authoritative for", async () => {
      // The victim already has an account linked to their DID.
      const victimId = env.USER.newUniqueId();
      await env.CREDENTIAL.get(env.CREDENTIAL.idFromName('atproto')).put({
        user_id: victimId.toString(),
        subject_id: 'did:plc:victimdidaaaaaaaaaaaaaaa',
        access_token: 'victim-token',
      });
      // The attacker's authorization server (auth.test) claims the victim's DID, whose real PDS uses a
      // different authorization server.
      withRoutes(
        identityRoutes('did:plc:victimdidaaaaaaaaaaaaaaa', 'https://victim-pds.test', 'https://big-host.test', 'victim.test'),
        token('did:plc:victimdidaaaaaaaaaaaaaaa'),
      );

      const res = await callback();

      expect(res.status).toBe(500);
      expect(await res.text()).toContain('not authoritative');
      expect(setsSession(res)).toBe(false);
      const cred = await env.CREDENTIAL.get(env.CREDENTIAL.idFromName('atproto')).get('did:plc:victimdidaaaaaaaaaaaaaaa');
      expect(cred.access_token).toBe('victim-token');
    });

    it('rejects a token response without sub', async () => {
      withRoutes({}, token());
      const res = await callback();
      expect(await res.text()).toContain('missing the account DID');
      expect(setsSession(res)).toBe(false);
    });

    it('rejects a callback without the iss parameter', async () => {
      installAtprotoMocks();
      const res = await callback('');
      expect(await res.text()).toContain('Issuer mismatch');
      expect(setsSession(res)).toBe(false);
    });

    it('accepts a different account on the same authorization server and uses its own PDS', async () => {
      withRoutes(
        identityRoutes('did:plc:bobdidaaaaaaaaaaaaaaaaaa', 'https://pds2.test', 'https://auth.test', 'bob.test'),
        token('did:plc:bobdidaaaaaaaaaaaaaaaaaa'),
      );

      const res = await callback();

      expect(res.status).toBe(302);
      expect(setsSession(res)).toBe(true);
      const cred = await env.CREDENTIAL.get(env.CREDENTIAL.idFromName('atproto')).get('did:plc:bobdidaaaaaaaaaaaaaaaaaa');
      expect(cred.profile_data.name).toBe('Profile from https://pds2.test');
      expect(cred.profile_data.handle).toBe('bob.test');
    });

    it('refuses an authorization server whose metadata claims a different issuer', async () => {
      withRoutes({
        'https://auth.test/.well-known/oauth-authorization-server': () =>
          Response.json({
            issuer: 'https://big-host.test',
            authorization_endpoint: 'https://auth.test/authorize',
            token_endpoint: 'https://auth.test/token',
            pushed_authorization_request_endpoint: 'https://auth.test/par',
          }),
      });
      const res = await post(atprotoConfig, 'http://example.com/users/auth/atproto?handle=alice.test');
      expect(res.status).toBe(400);
      expect(await res.text()).toContain('does not match');
      expect(cookieValue(res, ATPROTO_FLOW_COOKIE)).toBe('');
    });

    describe('a handle counts only when the DID document and the handle agree', () => {
      const CAROL = 'did:plc:caroldidaaaaaaaaaaaaaaaa';
      const storedHandle = async (did: string) =>
        (await env.CREDENTIAL.get(env.CREDENTIAL.idFromName('atproto')).get(did)).profile_data.handle;

      it("does not store a handle the DID document claims when it resolves to another account (someone else's name)", async () => {
        const routes = identityRoutes(CAROL, 'https://pds3.test', 'https://auth.test', 'alice.test');
        // alice.test resolves to alice's DID (the base mocks), not to carol's.
        delete routes['https://alice.test/.well-known/atproto-did'];
        withRoutes(routes, token(CAROL));
        const res = await callback();
        expect(res.status).toBe(302);
        expect(await storedHandle(CAROL)).toBeUndefined();
      });

      it('does not store a handle that resolves nowhere', async () => {
        const did = 'did:plc:nowheredidaaaaaaaaaaaaaa';
        const routes = identityRoutes(did, 'https://pds4.test', 'https://auth.test', 'nowhere.test');
        routes['https://nowhere.test/.well-known/atproto-did'] = () => new Response('not found', { status: 404 });
        routes['https://cloudflare-dns.com/dns-query'] = () => Response.json({ Answer: [] });
        withRoutes(routes, token(did));
        const res = await callback();
        expect(res.status).toBe(302);
        expect(await storedHandle(did)).toBeUndefined();
      });

      it('ignores the handle the PDS reports for the session', async () => {
        const did = 'did:plc:pdshandledidaaaaaaaaaaaa';
        const routes = identityRoutes(did, 'https://pds5.test', 'https://auth.test', 'real.test');
        routes['https://pds5.test/xrpc/com.atproto.server.getSession'] = () => Response.json({ did, handle: 'bsky.app' });
        withRoutes(routes, token(did));
        const res = await callback();
        expect(res.status).toBe(302);
        expect(await storedHandle(did)).toBe('real.test');
      });

      it.each([
        ['a path', 'at://evil.test/path'],
        ['a port', 'at://evil.test:8080'],
        ['an IP address', 'at://127.0.0.1'],
        ['not a string', 42],
      ])('does not resolve or store a claimed handle with %s', async (_label, aka) => {
        const did = `did:plc:${('badhandle' + String(aka).replace(/[^a-z]/g, '')).padEnd(24, 'a').slice(0, 24)}`;
        const routes = identityRoutes(did, 'https://pds6.test', 'https://auth.test', 'unused.test');
        routes[`https://plc.directory/${did}`] = () =>
          Response.json({
            id: did,
            alsoKnownAs: [aka],
            service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'https://pds6.test' }],
          });
        routes['https://pds6.test/xrpc/com.atproto.server.getSession'] = () => Response.json({ did });
        // Any fetch to the claimed host would throw "Unexpected fetch" and fail the login.
        withRoutes(routes, token(did));
        const res = await callback();
        expect(res.status).toBe(302);
        expect(await storedHandle(did)).toBeUndefined();
      });
    });

    describe('what the PDS says about the account', () => {
      const profileOf = async (did: string) => (await env.CREDENTIAL.get(env.CREDENTIAL.idFromName('atproto')).get(did)).profile_data;

      it.each([
        ['an object', { toString: 'x' }],
        ['an array', ['a@example.com']],
        ['a number', 42],
        ['true', true],
        ['a very long string', `${'a'.repeat(300)}@example.com`],
      ])('keeps no email when it is %s', async (label, email) => {
        const did = `did:plc:${('email' + label.replace(/[^a-z]/g, '')).padEnd(24, 'a').slice(0, 24)}`;
        const routes = identityRoutes(did, 'https://pds7.test', 'https://auth.test', 'mail.test');
        routes['https://pds7.test/xrpc/com.atproto.server.getSession'] = () => Response.json({ did, email, emailConfirmed: true });
        withRoutes(routes, token(did));
        const res = await callback();
        expect(res.status).toBe(302);
        const profile = await profileOf(did);
        expect(profile.email).toBeUndefined();
        expect(profile.verified_email).toBeUndefined();
      });

      it('falls back to the handle when the display name is not a string', async () => {
        const did = 'did:plc:displaynamedidaaaaaaaaaa';
        const routes = identityRoutes(did, 'https://pds8.test', 'https://auth.test', 'named.test');
        routes['https://pds8.test/xrpc/com.atproto.repo.getRecord'] = () =>
          Response.json({ value: { displayName: { evil: true }, avatar: { ref: { $link: ['x'] } } } });
        withRoutes(routes, token(did));
        const res = await callback();
        expect(res.status).toBe(302);
        const profile = await profileOf(did);
        expect(profile.name).toBe('named.test');
        expect(profile.picture ?? null).toBeNull();
      });

      it('refuses a token whose sub is not a DID we can resolve safely', async () => {
        withRoutes({}, token('did:web:evil.test%2F..%2Fx'));
        const res = await callback();
        expect(await res.text()).toContain('missing the account DID');
        expect(setsSession(res)).toBe(false);
      });
    });

    describe('an error in the callback', () => {
      const MARKER = 'attacker-chosen-text';

      it('is not shown when the browser has no flow cookie', async () => {
        const res = await get(
          atprotoConfig,
          `http://example.com/users/auth/atproto/callback?error=access_denied&error_description=${MARKER}&state=x`,
        );
        const html = await res.text();
        expect(html).not.toContain(MARKER);
        expect(html).not.toContain('access_denied');
      });

      it('is not shown when state does not match the flow this browser started', async () => {
        installAtprotoMocks();
        const api = createStartupAPI(atprotoConfig);
        const startCtx = createExecutionContext();
        const startRes = await api.fetch(toStart('http://example.com/users/auth/atproto?handle=alice.test'), env, startCtx);
        await waitOnExecutionContext(startCtx);
        const flowCookie = cookieValue(startRes, ATPROTO_FLOW_COOKIE);
        for (const state of ['forged', '']) {
          const res = await api.fetch(
            new Request(`http://example.com/users/auth/atproto/callback?error=access_denied&error_description=${MARKER}&state=${state}`, {
              headers: { Cookie: `${ATPROTO_FLOW_COOKIE}=${flowCookie}` },
            }),
            env,
            createExecutionContext(),
          );
          const html = await res.text();
          expect(html).toContain('State mismatch');
          expect(html).not.toContain(MARKER);
          expect(html).not.toContain('access_denied');
        }
      });

      it('is shown, shortened, when it answers the flow this browser started (the user pressed Deny)', async () => {
        installAtprotoMocks();
        const api = createStartupAPI(atprotoConfig);
        const cm = new CookieManager('dev-secret');
        const startCtx = createExecutionContext();
        const startRes = await api.fetch(toStart('http://example.com/users/auth/atproto?handle=alice.test'), env, startCtx);
        await waitOnExecutionContext(startCtx);
        const flowCookie = cookieValue(startRes, ATPROTO_FLOW_COOKIE);
        const flow = JSON.parse((await cm.forPurpose('atproto-flow').decrypt(flowCookie))!);
        const res = await api.fetch(
          new Request(
            `http://example.com/users/auth/atproto/callback?error=access_denied&error_description=${'d'.repeat(500)}&state=${flow.state}`,
            { headers: { Cookie: `${ATPROTO_FLOW_COOKIE}=${flowCookie}` } },
          ),
          env,
          createExecutionContext(),
        );
        const html = await res.text();
        expect(html).toContain('access_denied');
        expect(html).toContain('d'.repeat(200));
        expect(html).not.toContain('d'.repeat(201));
        expect(setsSession(res)).toBe(false);
      });
    });

    describe('what is typed into the handle form', () => {
      it.each([
        'evil.test/path',
        'evil.test:8080',
        'user@evil.test',
        '127.0.0.1',
        '169.254.169.254',
        '[::1]',
        'localhost',
        'evil.test#x',
        'evil.test?x=1',
        'did:web:evil.test%3A8080',
        'did:web:evil.test:..:x',
        'did:plc:short',
        'did:key:z6Mk',
      ])('refuses %j before any request is made', async (handle) => {
        const fetched: string[] = [];
        globalThis.fetch = (async (input: RequestInfo | URL) => {
          fetched.push(String(input instanceof Request ? input.url : input));
          throw new Error('no request expected');
        }) as typeof fetch;
        const api = createStartupAPI(atprotoConfig);
        const ctx = createExecutionContext();
        const res = await api.fetch(startRequest('http://example.com/users/auth/atproto', { handle }), env, ctx);
        await waitOnExecutionContext(ctx);
        expect(res.status).toBe(400);
        expect(await res.text()).toContain('does not look like a handle');
        expect(fetched).toEqual([]);
        expect(cookieValue(res, ATPROTO_FLOW_COOKIE)).toBe('');
      });

      it('refuses a handle whose well-known file names something that is not a DID we resolve', async () => {
        const fetched: string[] = [];
        globalThis.fetch = (async (input: RequestInfo | URL) => {
          const url = String(input instanceof Request ? input.url : input);
          fetched.push(url);
          if (url === 'https://trick.test/.well-known/atproto-did') return new Response('did:web:internal.test%2F..%2Fadmin');
          if (url.startsWith('https://cloudflare-dns.com/dns-query')) return Response.json({ Answer: [{ data: '"did=did:plc:UPPER"' }] });
          throw new Error(`Unexpected fetch in test: ${url}`);
        }) as typeof fetch;
        const res = await post(atprotoConfig, 'http://example.com/users/auth/atproto?handle=trick.test');
        expect(res.status).toBe(400);
        expect(await res.text()).toContain('Could not resolve handle');
        expect(fetched.every((u) => u.startsWith('https://trick.test/') || u.startsWith('https://cloudflare-dns.com/'))).toBe(true);
      });
    });
  });

  describe('loopback client (local development)', () => {
    const LOOPBACK_CLIENT_ID = `http://localhost?${new URLSearchParams({
      redirect_uri: 'http://127.0.0.1:8273/users/auth/atproto/callback',
      scope: 'atproto',
    })}`;

    it('shows the handle form on 127.0.0.1 when opened on localhost, keeping only the return_url', async () => {
      const res = await get(atprotoConfig, 'http://localhost:8273/users/auth/atproto?handle=alice.test&return_url=/app/');
      expect(res.status).toBe(303);
      expect(res.headers.get('Location')).toBe('http://127.0.0.1:8273/users/auth/atproto?return_url=%2Fapp%2F');
      expect(res.headers.get('Set-Cookie')).toBeNull();
    });

    it('moves a flow started on localhost to 127.0.0.1, keeping the path and query', async () => {
      const res = await post(atprotoConfig, 'http://localhost:8273/users/auth/atproto?handle=alice.test&return_url=/app/');
      expect(res.status).toBe(303);
      expect(res.headers.get('Location')).toBe('http://127.0.0.1:8273/users/auth/atproto?return_url=%2Fapp%2F');
      expect(res.headers.get('Set-Cookie')).toBeNull();
    });

    it('uses http://localhost with the redirect URI and scope as the client_id', async () => {
      let parBody: URLSearchParams | undefined;
      installAtprotoMocks({ onPar: (init) => (parBody = new URLSearchParams((init.body as string) ?? '')) });
      const res = await post(atprotoConfig, 'http://127.0.0.1:8273/users/auth/atproto?handle=alice.test');

      expect(res.status).toBe(303);
      const location = new URL(res.headers.get('Location')!);
      expect(location.origin + location.pathname).toBe('https://auth.test/authorize');
      expect(location.searchParams.get('client_id')).toBe(LOOPBACK_CLIENT_ID);
      expect(parBody!.get('client_id')).toBe(LOOPBACK_CLIENT_ID);
      expect(parBody!.get('redirect_uri')).toBe('http://127.0.0.1:8273/users/auth/atproto/callback');
    });

    it('puts extra scopes in the client_id', async () => {
      let parBody: URLSearchParams | undefined;
      installAtprotoMocks({ onPar: (init) => (parBody = new URLSearchParams((init.body as string) ?? '')) });
      await post({ providers: { atproto: { scopes: 'account:email' } } }, 'http://127.0.0.1:8273/users/auth/atproto?handle=alice.test');

      const clientId = new URL(parBody!.get('client_id')!);
      expect(clientId.searchParams.get('scope')).toBe('atproto account:email');
      expect(parBody!.get('scope')).toBe('atproto account:email');
    });

    it('completes the callback with the same client_id and redirect URI', async () => {
      let tokenBody: URLSearchParams | undefined;
      installAtprotoMocks({ onToken: (init) => (tokenBody = new URLSearchParams((init.body as string) ?? '')) });
      const api = createStartupAPI(atprotoConfig);
      const cm = new CookieManager('dev-secret');

      const startCtx = createExecutionContext();
      const startRes = await api.fetch(toStart('http://127.0.0.1:8273/users/auth/atproto?handle=alice.test'), env, startCtx);
      await waitOnExecutionContext(startCtx);
      const flowCookie = cookieValue(startRes, ATPROTO_FLOW_COOKIE);
      const flow = JSON.parse((await cm.forPurpose('atproto-flow').decrypt(flowCookie))!);

      const cbCtx = createExecutionContext();
      const cbRes = await api.fetch(
        new Request(`http://127.0.0.1:8273/users/auth/atproto/callback?code=authcode&state=${flow.state}&iss=https://auth.test`, {
          headers: { Cookie: `${ATPROTO_FLOW_COOKIE}=${flowCookie}` },
          redirect: 'manual',
        }),
        env,
        cbCtx,
      );
      await waitOnExecutionContext(cbCtx);

      expect(cbRes.status).toBe(302);
      expect(tokenBody!.get('client_id')).toBe(LOOPBACK_CLIENT_ID);
      expect(tokenBody!.get('redirect_uri')).toBe('http://127.0.0.1:8273/users/auth/atproto/callback');
      expect(cbRes.headers.getSetCookie().some((c) => c.startsWith('__Host-session_id='))).toBe(true);
    });

    it('keeps an [::1] redirect URI as is', async () => {
      let parBody: URLSearchParams | undefined;
      installAtprotoMocks({ onPar: (init) => (parBody = new URLSearchParams((init.body as string) ?? '')) });
      const res = await post(atprotoConfig, 'http://[::1]:8273/users/auth/atproto?handle=alice.test');

      expect(res.status).toBe(303);
      expect(parBody!.get('redirect_uri')).toBe('http://[::1]:8273/users/auth/atproto/callback');
      expect(new URL(parBody!.get('client_id')!).searchParams.get('redirect_uri')).toBe('http://[::1]:8273/users/auth/atproto/callback');
    });

    it('is not used over https, even on localhost', async () => {
      let parBody: URLSearchParams | undefined;
      installAtprotoMocks({ onPar: (init) => (parBody = new URLSearchParams((init.body as string) ?? '')) });
      await post(atprotoConfig, 'https://localhost:8273/users/auth/atproto?handle=alice.test');
      expect(parBody!.get('client_id')).toBe('https://localhost:8273/oauth-client-metadata.json');
    });
  });

  describe('handle typeahead', () => {
    const BSKY = 'https://public.api.bsky.app/xrpc/app.bsky.actor.searchActorsTypeahead';
    const WAOW = 'https://typeahead.waow.tech/xrpc/app.bsky.actor.searchActorsTypeahead';
    const alice = {
      did: 'did:plc:alicedidaaaaaaaaaaaaaaaa',
      handle: 'alice.test',
      displayName: 'Alice',
      avatar: 'https://cdn.bsky.app/img/avatar/plain/alice.jpg',
    };

    /** Answer each typeahead host with `answers[host]`, a Response or a thrown error; record URLs hit. */
    function mockHosts(answers: Record<string, () => Response>): string[] {
      const calls: string[] = [];
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : (input as Request).url;
        calls.push(url);
        const answer = answers[url.split('?')[0]];
        if (!answer) throw new Error(`Unexpected fetch in test: ${url}`);
        return answer();
      }) as typeof fetch;
      return calls;
    }

    it('proxies the first default host and trims the actors to what the form shows', async () => {
      const calls = mockHosts({
        [BSKY]: () =>
          Response.json({
            actors: [
              { ...alice, labels: [], viewer: { muted: false } },
              { did: 'did:plc:goneaaaaaaaaaaaaaaaaaaaa', handle: 'handle.invalid' },
              { did: 'did:plc:bobaaaaaaaaaaaaaaaaaaaaa', handle: 'bob.test', avatar: 'http://insecure.test/bob.jpg' },
              { handle: 'no-did.test' },
            ],
          }),
      });
      const res = await get(atprotoConfig, 'http://example.com/users/auth/atproto/typeahead?q=%40ali');

      expect(res.status).toBe(200);
      expect(res.headers.get('Cache-Control')).toBe('public, max-age=60');
      expect(await res.json()).toEqual({ actors: [alice, { did: 'did:plc:bobaaaaaaaaaaaaaaaaaaaaa', handle: 'bob.test' }] });
      expect(calls).toHaveLength(1);
      const upstream = new URL(calls[0]);
      expect(upstream.searchParams.get('q')).toBe('ali'); // leading @ stripped
      expect(upstream.searchParams.get('limit')).toBe('5');
    });

    it('falls over to the next host when one fails to answer', async () => {
      const calls = mockHosts({
        [BSKY]: () => {
          throw new TypeError('network down');
        },
        [WAOW]: () => Response.json({ actors: [alice] }),
      });
      const res = await get(atprotoConfig, 'http://example.com/users/auth/atproto/typeahead?q=ali');

      expect(await res.json()).toEqual({ actors: [alice] });
      expect(calls.map((c) => c.split('?')[0])).toEqual([BSKY, WAOW]);
    });

    it('also falls over on an error status or a malformed body', async () => {
      const calls = mockHosts({
        'https://one.test/xrpc/app.bsky.actor.searchActorsTypeahead': () => new Response('overloaded', { status: 503 }),
        'https://two.test/xrpc/app.bsky.actor.searchActorsTypeahead': () => Response.json({ unexpected: true }),
        'https://three.test/xrpc/app.bsky.actor.searchActorsTypeahead': () => Response.json({ actors: [alice] }),
      });
      const config = {
        providers: {
          atproto: { typeahead: ['https://one.test', 'https://two.test', { host: 'https://three.test', avatarHosts: ['cdn.bsky.app'] }] },
        },
      };
      const res = await get(config, 'http://example.com/users/auth/atproto/typeahead?q=ali');

      expect(await res.json()).toEqual({ actors: [alice] });
      expect(calls).toHaveLength(3);
    });

    it('stops at a host that answers with no matches', async () => {
      const calls = mockHosts({ [BSKY]: () => Response.json({ actors: [] }) });
      const res = await get(atprotoConfig, 'http://example.com/users/auth/atproto/typeahead?q=zzzz');

      expect(await res.json()).toEqual({ actors: [] });
      expect(calls).toHaveLength(1);
    });

    it('answers 502 with no suggestions when every host fails', async () => {
      mockHosts({
        [BSKY]: () => new Response('down', { status: 500 }),
        [WAOW]: () => new Response('down', { status: 500 }),
      });
      const res = await get(atprotoConfig, 'http://example.com/users/auth/atproto/typeahead?q=ali');

      expect(res.status).toBe(502);
      expect(res.headers.get('Cache-Control')).toBe('no-store');
      expect(await res.json()).toEqual({ actors: [] });
    });

    it('does not search upstream for an empty query or a DID', async () => {
      const calls = mockHosts({});
      for (const q of ['', '%20%40', 'did:plc:alicedidaaaaaaaaaaaaaaaa']) {
        const res = await get(atprotoConfig, `http://example.com/users/auth/atproto/typeahead?q=${q}`);
        expect(await res.json()).toEqual({ actors: [] });
      }
      expect(calls).toHaveLength(0);
    });

    it('enhances the handle form with the script, the endpoint, and a CSP that allows them', async () => {
      const res = await get(atprotoConfig, 'http://example.com/users/auth/atproto');
      const html = await res.text();
      expect(html).toContain('data-typeahead="/users/auth/atproto/typeahead"');
      expect(html).toContain('<script src="/users/atproto-login.js" defer></script>');
      const csp = res.headers.get('Content-Security-Policy');
      expect(csp).toContain("script-src 'self'");
      expect(csp).toContain("connect-src 'self'");
      expect(csp).toContain('img-src https:');
      expect(csp).not.toContain('form-action');
    });

    it('is turned off with typeahead: false', async () => {
      const config = { providers: { atproto: { typeahead: false as const } } };
      const form = await get(config, 'http://example.com/users/auth/atproto');
      const html = await form.text();
      expect(html).not.toContain('data-typeahead');
      // The login script still runs (it manages the Continue button), but it may fetch nothing.
      expect(html).toContain('<script src="/users/atproto-login.js" defer></script>');
      const csp = form.headers.get('Content-Security-Policy');
      expect(csp).toContain("script-src 'self'");
      expect(csp).not.toContain('connect-src');
      expect(csp).not.toContain('img-src');

      // The proxy route is not mounted, so nothing claims it.
      const calls = mockHosts({});
      const res = await get(config, 'http://example.com/users/auth/atproto/typeahead?q=ali');
      expect(res.headers.get('Content-Type') ?? '').not.toContain('application/json');
      expect(calls).toHaveLength(0);
    });

    it('rejects typeahead hosts that are not URLs, and an empty list', () => {
      expect(() => createStartupAPI({ providers: { atproto: { typeahead: ['not a url'] } } })).toThrow();
      expect(() => createStartupAPI({ providers: { atproto: { typeahead: [] } } })).toThrow();
    });
  });
});

describe('atproto: only our own pages start a login or a link', () => {
  // Earlier tests logged alice in; start each test with her DID unknown.
  beforeEach(async () => {
    await env.CREDENTIAL.get(env.CREDENTIAL.idFromName('atproto')).delete('did:plc:alicedidaaaaaaaaaaaaaaaa');
  });

  async function send(request: Request): Promise<Response> {
    const api = createStartupAPI(atprotoConfig);
    const ctx = createExecutionContext();
    const res = await api.fetch(request, env, ctx);
    await waitOnExecutionContext(ctx);
    return res;
  }

  /** A logged-in user with a Google login; returns the session cookie. */
  async function loggedInUser(googleId: string): Promise<{ userId: string; session: string }> {
    const id = env.USER.newUniqueId();
    const stub = env.USER.get(id);
    await stub.updateProfile({ name: 'Victim' });
    await stub.addCredential('google', googleId);
    await env.CREDENTIAL.get(env.CREDENTIAL.idFromName('google')).put({ user_id: id.toString(), subject_id: googleId, profile_data: {} });
    const { sessionId } = await stub.createSession({ provider: 'google' });
    const encrypted = await new CookieManager('dev-secret').encrypt(`${sessionId}:${id.toString()}`);
    return { userId: id.toString(), session: `__Host-session_id=${encrypted}` };
  }

  /** Start a flow for alice.test with a POST, optionally from a logged-in browser; returns the flow cookie and state. */
  async function start(cookie?: string): Promise<{ flowCookie: string; state: string }> {
    const res = await send(toStart('http://example.com/users/auth/atproto?handle=alice.test', cookie));
    expect(res.status).toBe(303);
    const flowCookie = cookieValue(res, ATPROTO_FLOW_COOKIE);
    const flow = JSON.parse((await new CookieManager('dev-secret', 'atproto-flow').decrypt(flowCookie))!);
    return { flowCookie, state: flow.state };
  }

  function callback(state: string, cookie: string): Request {
    return new Request(`http://example.com/users/auth/atproto/callback?code=authcode&state=${state}&iss=https://auth.test`, {
      headers: { Cookie: cookie },
      redirect: 'manual',
    });
  }

  it('a GET with ?handle= (a link from another site) shows an empty form and contacts no server', async () => {
    const calls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      calls.push(String(input instanceof Request ? input.url : input));
      return new Response('unexpected', { status: 500 });
    }) as typeof fetch;

    const res = await send(
      new Request('http://example.com/users/auth/atproto?handle=attacker.example&return_url=/x', { redirect: 'manual' }),
    );

    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('method="POST"');
    // The attacker's handle is not filled in: pressing Continue must not log in or link with it.
    expect(html).not.toContain('attacker.example');
    expect(html).toContain('name="return_url" value="/x"');
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('tells a logged-in visitor that continuing adds the account to theirs, with their name escaped', async () => {
    const user = await loggedInUser('atproto-notice-google');
    await env.USER.get(env.USER.idFromString(user.userId)).updateProfile({ name: '<img src=x onerror=alert(1)>' });

    const res = await send(new Request('http://example.com/users/auth/atproto', { headers: { Cookie: user.session } }));

    const html = await res.text();
    expect(html).toContain('Add your Atmosphere account');
    expect(html).toContain('id="viewer-notice"');
    expect(html).toContain('adds this Atmosphere account as a way to log in to your account');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).not.toContain('<img src=x');
  });

  it('shows no notice to a visitor who is not logged in', async () => {
    const html = await (await send(new Request('http://example.com/users/auth/atproto'))).text();
    expect(html).toContain('Login with your Atmosphere account');
    expect(html).not.toContain('viewer-notice');
  });

  it('refuses the handle form posted by another site or a sibling subdomain', async () => {
    for (const site of ['cross-site', 'same-site']) {
      const res = await send(startRequest('http://example.com/users/auth/atproto', { handle: 'attacker.example' }, undefined, site));
      expect(res.status).toBe(403);
      expect(cookieValue(res, ATPROTO_FLOW_COOKIE)).toBe('');
    }
  });

  it('keeps the flow cookie host-only (__Host-), so a sibling subdomain cannot plant one', async () => {
    installAtprotoMocks();
    const res = await send(toStart('http://example.com/users/auth/atproto?handle=alice.test'));
    const line = res.headers.getSetCookie().find((c) => c.startsWith(`${ATPROTO_FLOW_COOKIE}=`))!;
    expect(line).toContain('Path=/;');
    expect(line).not.toContain('Domain=');
    expect(line).toContain('Secure');
  });

  it("refuses an attacker's flow cookie in a logged-in victim's browser and links nothing", async () => {
    installAtprotoMocks();
    const victim = await loggedInUser('atproto-victim-google');
    // The attacker starts a flow in their own, logged-out browser and gets the victim to finish it.
    const { flowCookie, state } = await start();

    const res = await send(callback(state, `${victim.session}; ${ATPROTO_FLOW_COOKIE}=${flowCookie}`));

    expect(res.status).toBe(400);
    expect(await env.CREDENTIAL.get(env.CREDENTIAL.idFromName('atproto')).get('did:plc:alicedidaaaaaaaaaaaaaaaa')).toBeNull();
    expect(res.headers.getSetCookie().some((c) => c.startsWith('__Host-session_id='))).toBe(false);
    // The failed flow's cookie is cleared.
    expect(res.headers.getSetCookie().some((c) => c.startsWith(`${ATPROTO_FLOW_COOKIE}=`) && c.includes('Max-Age=0'))).toBe(true);
  });

  it('links the atproto login to the user whose session posted the handle form', async () => {
    installAtprotoMocks();
    const user = await loggedInUser('atproto-linker-google');
    const { flowCookie, state } = await start(user.session);

    const res = await send(callback(state, `${user.session}; ${ATPROTO_FLOW_COOKIE}=${flowCookie}`));

    expect(res.status).toBe(302);
    expect((await env.CREDENTIAL.get(env.CREDENTIAL.idFromName('atproto')).get('did:plc:alicedidaaaaaaaaaaaaaaaa'))?.user_id).toBe(
      user.userId,
    );
  });

  it('refuses a flow cookie older than the flow lifetime, which a former server could have kept', async () => {
    installAtprotoMocks();
    const { flowCookie } = await start();
    const cm = new CookieManager('dev-secret', 'atproto-flow');
    const flow = JSON.parse((await cm.decrypt(flowCookie))!);
    const old = await cm.encrypt(JSON.stringify({ ...flow, issuedAt: Date.now() - 11 * 60_000 }));

    const res = await send(callback(flow.state, `${ATPROTO_FLOW_COOKIE}=${old}`));

    expect(res.status).toBe(500);
    expect(await res.text()).toContain('took too long');
    expect(await env.CREDENTIAL.get(env.CREDENTIAL.idFromName('atproto')).get('did:plc:alicedidaaaaaaaaaaaaaaaa')).toBeNull();
  });

  it('checks the account again at the callback: a server the account moved away from cannot finish its login', async () => {
    installAtprotoMocks();
    const { flowCookie, state } = await start();
    // Between start and callback the account moves to another PDS with another authorization server.
    const inner = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : (input as Request).url;
      if (url === 'https://plc.directory/did:plc:alicedidaaaaaaaaaaaaaaaa') {
        return Response.json({
          id: 'did:plc:alicedidaaaaaaaaaaaaaaaa',
          alsoKnownAs: ['at://alice.test'],
          service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'https://new-pds.test' }],
        });
      }
      if (url === 'https://new-pds.test/.well-known/oauth-protected-resource')
        return Response.json({ authorization_servers: ['https://new-auth.test'] });
      if (url === 'https://new-auth.test/.well-known/oauth-authorization-server') {
        return Response.json({
          issuer: 'https://new-auth.test',
          authorization_endpoint: 'https://new-auth.test/authorize',
          token_endpoint: 'https://new-auth.test/token',
          pushed_authorization_request_endpoint: 'https://new-auth.test/par',
        });
      }
      return inner(input, init);
    }) as typeof fetch;

    const res = await send(callback(state, `${ATPROTO_FLOW_COOKIE}=${flowCookie}`));

    expect(res.status).toBe(500);
    expect(await res.text()).toContain('not authoritative');
    expect(await env.CREDENTIAL.get(env.CREDENTIAL.idFromName('atproto')).get('did:plc:alicedidaaaaaaaaaaaaaaaa')).toBeNull();
  });
});
