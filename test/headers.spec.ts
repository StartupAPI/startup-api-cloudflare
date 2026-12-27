import { env, SELF } from 'cloudflare:test';
import { describe, it, expect, vi } from 'vitest';
import { CookieManager } from '../src/CookieManager';
import { isRequestOverrideHeaderName, isStartupAPIHeaderName } from '../src/createStartupAPI';

describe('Custom Headers Tests', () => {
  const cookieManager = new CookieManager(env.SESSION_SECRET);

  it('should send X-StartupAPI-User-Id and X-StartupAPI-Account-Id headers to origin', async () => {
    const userId = env.USER.newUniqueId();
    const userStub = env.USER.get(userId);
    const userIdStr = userId.toString();

    const accountId = env.ACCOUNT.newUniqueId();
    const accountIdStr = accountId.toString();

    // Create session
    const { sessionId } = await userStub.createSession();

    // Setup membership
    await env.ACCOUNT.get(accountId).addMember(userIdStr, 1); // 1 = ADMIN
    await userStub.addMembership(accountIdStr, 1, true); // true = current

    const encryptedCookie = await cookieManager.encrypt(`${sessionId}:${userIdStr}`);

    // Mock global fetch to intercept the call to ORIGIN_URL
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('example.com/some-page')) {
        return new Response('OK', { status: 200 });
      }
      return new Response('Not Found', { status: 404 });
    });

    try {
      const res = await SELF.fetch('http://example.com/some-page', {
        headers: {
          Cookie: `__Host-session_id=${encryptedCookie}`,
        },
      });

      expect(res.status).toBe(200);

      const lastFetchCall = fetchSpy.mock.calls[fetchSpy.mock.calls.length - 1];
      expect(lastFetchCall).toBeDefined();
      const outboundRequest = lastFetchCall[0] as Request;

      expect(outboundRequest.headers.get('X-StartupAPI-User-Id')).toBe(userIdStr);
      expect(outboundRequest.headers.get('X-StartupAPI-Account-Id')).toBe(accountIdStr);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('should re-issue a persistent session cookie when the session slides (renewal)', async () => {
    const userId = env.USER.newUniqueId();
    const userStub = env.USER.get(userId);
    const userIdStr = userId.toString();

    // DO default ttl is 24h; SELF runs createStartupAPI() with the 30-day default, so 24h remaining
    // is below the 15-day (half of 30d) renewal threshold → the proxy response must refresh the cookie.
    const { sessionId } = await userStub.createSession();
    const encryptedCookie = await cookieManager.encrypt(`${sessionId}:${userIdStr}`);

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('example.com/renew-page')) return new Response('OK', { status: 200 });
      return new Response('Not Found', { status: 404 });
    });

    try {
      const res = await SELF.fetch('http://example.com/renew-page', {
        headers: { Cookie: `__Host-session_id=${encryptedCookie}` },
      });
      expect(res.status).toBe(200);

      const setCookie = res.headers.get('Set-Cookie');
      expect(setCookie).toContain(`__Host-session_id=${encryptedCookie}`);
      expect(setCookie).toContain('Max-Age=2592000'); // 30 days in seconds
      expect(setCookie).toContain('HttpOnly');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('should NOT re-issue the session cookie when the session is well within its window', async () => {
    const userId = env.USER.newUniqueId();
    const userStub = env.USER.get(userId);
    const userIdStr = userId.toString();

    // Fresh 30-day session: remaining ~= 30d, far above the 15-day threshold → no renewal cookie.
    const { sessionId } = await userStub.createSession({ provider: 'test' }, 30 * 24 * 60 * 60 * 1000);
    const encryptedCookie = await cookieManager.encrypt(`${sessionId}:${userIdStr}`);

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('example.com/fresh-page')) return new Response('OK', { status: 200 });
      return new Response('Not Found', { status: 404 });
    });

    try {
      const res = await SELF.fetch('http://example.com/fresh-page', {
        headers: { Cookie: `__Host-session_id=${encryptedCookie}` },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get('Set-Cookie')).toBeNull();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('should NOT send X-StartupAPI headers if no session is present', async () => {
    // Mock global fetch
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('example.com/no-session')) {
        return new Response('OK', { status: 200 });
      }
      return new Response('Not Found', { status: 404 });
    });

    try {
      const res = await SELF.fetch('http://example.com/no-session');

      expect(res.status).toBe(200);

      const lastFetchCall = fetchSpy.mock.calls[fetchSpy.mock.calls.length - 1];
      expect(lastFetchCall).toBeDefined();
      const outboundRequest = lastFetchCall[0] as Request;

      expect(outboundRequest.headers.has('X-StartupAPI-User-Id')).toBe(false);
      expect(outboundRequest.headers.has('X-StartupAPI-Account-Id')).toBe(false);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  const OVERRIDES = [
    'X-Original-URL',
    'X-Original-URI',
    'X-Rewrite-URL',
    'X-Override-URL',
    'X-Forwarded-Path',
    'X-Forwarded-Prefix',
    'X-Forwarded-URI',
    'X-Envoy-Original-Path',
    'X-HTTP-Method-Override',
    'X-HTTP-Method',
    'X-Method-Override',
    'X-Forwarded-Host',
    'X-Forwarded-Server',
    'X-Host',
  ];
  // Each name as sent, and as an origin that folds case and punctuation could read it.
  const spellings = (name: string) => [name, name.toLowerCase(), name.replace(/-/g, '_'), name.replace(/-/g, '.'), name.replace(/-/g, '')];

  it('should strip every path, method and host override header, in every spelling', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('OK', { status: 200 }));
    try {
      for (const name of OVERRIDES) {
        for (const spelling of spellings(name)) {
          const res = await SELF.fetch('http://example.com/public-page', { headers: { [spelling]: '/premium/report' } });
          expect(res.status).toBe(200);
          const outbound = fetchSpy.mock.calls.at(-1)![0] as Request;
          expect(outbound.url).toBe('https://example.com/public-page');
          expect(outbound.headers.has(spelling), spelling).toBe(false);
        }
      }
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('isRequestOverrideHeaderName matches the overrides and nothing else', () => {
    for (const name of OVERRIDES)
      for (const spelling of spellings(name)) expect(isRequestOverrideHeaderName(spelling), spelling).toBe(true);
    for (const name of ['X-Forwarded-For', 'X-Forwarded-Proto', 'X-Request-Id', 'Accept', 'X-Original-Thing', 'Host']) {
      expect(isRequestOverrideHeaderName(name), name).toBe(false);
    }
  });

  it('should strip client-supplied X-StartupAPI headers when no session is present', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('OK', { status: 200 }));

    try {
      const res = await SELF.fetch('http://example.com/forged-anonymous', {
        headers: {
          'X-StartupAPI-User-Id': 'forged-user',
          'X-StartupAPI-Account-Id': 'forged-account',
          'X-StartupAPI-Authenticated': 'true',
          'x-startupapi-login-provider': 'forged-provider',
          'X-StartupAPI-Entitlements': '{"forged":true}',
        },
      });
      expect(res.status).toBe(200);

      const outboundRequest = fetchSpy.mock.calls.at(-1)![0] as Request;
      expect(outboundRequest.headers.has('X-StartupAPI-User-Id')).toBe(false);
      expect(outboundRequest.headers.has('X-StartupAPI-Account-Id')).toBe(false);
      expect(outboundRequest.headers.has('X-StartupAPI-Login-Provider')).toBe(false);
      expect(outboundRequest.headers.has('X-StartupAPI-Entitlements')).toBe(false);
      // Set by the worker from the (missing) session, not taken from the client.
      expect(outboundRequest.headers.get('X-StartupAPI-Authenticated')).toBe('false');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('should strip underscore spellings, which CGI-style origins read as the same header', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('OK', { status: 200 }));

    try {
      const res = await SELF.fetch('http://example.com/forged-underscore', {
        headers: {
          X_StartupAPI_User_Id: 'forged-user',
          'x_startupapi-account_id': 'forged-account',
          X_STARTUPAPI_ENTITLEMENTS: '{"forged":true}',
          'X-Other_Header': 'kept',
        },
      });
      expect(res.status).toBe(200);

      const outbound = fetchSpy.mock.calls.at(-1)![0] as Request;
      const names = [...outbound.headers.keys()];
      expect(names.filter((n) => n.replace(/_/g, '-').startsWith('x-startupapi-') && n !== 'x-startupapi-authenticated')).toEqual([]);
      expect(outbound.headers.get('X-Other_Header')).toBe('kept');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('should strip every separator spelling an origin could fold into an X-StartupAPI header', async () => {
    // Every character RFC 9110 allows in a header name besides letters and digits, plus no separator.
    const separators = ['-', '_', '.', '!', '#', '$', '%', '&', "'", '*', '+', '^', '`', '|', '~', ''];
    const names = [
      'User-Id',
      'Account-Id',
      'Entitlements',
      'Features',
      'Origin-Secret',
      'Authenticated',
      'Login-Provider',
      'Patreon-Active',
    ];
    const forged: Record<string, string> = {};
    for (const sep of separators) {
      for (const name of names) forged[['X', 'StartupAPI', ...name.split('-')].join(sep)] = 'forged';
      forged[`x${sep}STARTUPAPI${sep}anything`] = 'forged';
    }
    forged['X-Other.Header'] = 'kept';
    forged['X-Startups-Id'] = 'kept';

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('OK', { status: 200 }));
    try {
      const res = await SELF.fetch('http://example.com/forged-separators', { headers: forged });
      expect(res.status).toBe(200);

      const outbound = fetchSpy.mock.calls.at(-1)![0] as Request;
      const forgedLeft = [...outbound.headers.entries()].filter(([, v]) => v === 'forged').map(([n]) => n);
      expect(forgedLeft).toEqual([]);
      expect(outbound.headers.get('X-Other.Header')).toBe('kept');
      expect(outbound.headers.get('X-Startups-Id')).toBe('kept');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('isStartupAPIHeaderName ignores case and every non-alphanumeric character', () => {
    for (const name of ['X-StartupAPI-User-Id', 'x_startupapi_user_id', 'X.StartupAPI.User.Id', 'XStartupAPIUserId', 'X~STARTUPAPI|x']) {
      expect(isStartupAPIHeaderName(name), name).toBe(true);
    }
    for (const name of ['X-Startup-Id', 'StartupAPI-User-Id', 'X-Forwarded-For', 'Authorization']) {
      expect(isStartupAPIHeaderName(name), name).toBe(false);
    }
  });

  it('should strip a client-supplied X-StartupAPI-Account-Id when the user has no current account', async () => {
    const userId = env.USER.newUniqueId();
    const userStub = env.USER.get(userId);
    const userIdStr = userId.toString();

    // Session but no membership, so the worker sets no X-StartupAPI-Account-Id of its own.
    const { sessionId } = await userStub.createSession();
    const encryptedCookie = await cookieManager.encrypt(`${sessionId}:${userIdStr}`);

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('OK', { status: 200 }));

    try {
      const res = await SELF.fetch('http://example.com/forged-account', {
        headers: {
          Cookie: `__Host-session_id=${encryptedCookie}`,
          'X-StartupAPI-User-Id': 'forged-user',
          'X-StartupAPI-Account-Id': 'forged-account',
        },
      });
      expect(res.status).toBe(200);

      const outboundRequest = fetchSpy.mock.calls.at(-1)![0] as Request;
      expect(outboundRequest.headers.get('X-StartupAPI-User-Id')).toBe(userIdStr);
      expect(outboundRequest.headers.has('X-StartupAPI-Account-Id')).toBe(false);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
