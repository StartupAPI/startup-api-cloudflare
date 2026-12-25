import { env, SELF, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { CookieManager } from '../src/CookieManager';
import { createStartupAPI } from '../src/createStartupAPI';
import { AccessPolicy } from '../src/policy/accessPolicy';

describe('Custom Headers Tests', () => {
  const cookieManager = new CookieManager(env.SESSION_SECRET);

  it('should send X-StartupAPI-Account-Id, and no X-StartupAPI-User-Id, to origin by default', async () => {
    const userId = env.USER.newUniqueId();
    const userStub = env.USER.get(userId);
    const userIdStr = userId.toString();

    const accountId = env.ACCOUNT.newUniqueId();
    const accountIdStr = accountId.toString();

    // Create session
    const { sessionId } = await userStub.createSession();

    // Setup membership
    await userStub.addMembership(accountIdStr, 1, true); // 1 = ADMIN, true = current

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
          Cookie: `session_id=${encryptedCookie}`,
        },
      });

      expect(res.status).toBe(200);

      const lastFetchCall = fetchSpy.mock.calls[fetchSpy.mock.calls.length - 1];
      expect(lastFetchCall).toBeDefined();
      const outboundRequest = lastFetchCall[0] as Request;

      expect(outboundRequest.headers.has('X-StartupAPI-User-Id')).toBe(false);
      expect(outboundRequest.headers.get('X-StartupAPI-Account-Id')).toBe(accountIdStr);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  describe('identityDelivery.userId', () => {
    afterEach(() => AccessPolicy.reset());

    async function forward(config: Parameters<typeof createStartupAPI>[0], headers: Record<string, string>) {
      AccessPolicy.reset();
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('OK', { status: 200 }));
      try {
        const ctx = createExecutionContext();
        const res = await createStartupAPI(config).fetch(new Request('http://example.com/opt-in-page', { headers }), env, ctx);
        await waitOnExecutionContext(ctx);
        expect(res.status).toBe(200);
        return fetchSpy.mock.calls.at(-1)![0] as Request;
      } finally {
        fetchSpy.mockRestore();
      }
    }

    async function session() {
      const userId = env.USER.newUniqueId();
      const userStub = env.USER.get(userId);
      const accountIdStr = env.ACCOUNT.newUniqueId().toString();
      await userStub.addMembership(accountIdStr, 1, true);
      const { sessionId } = await userStub.createSession();
      return {
        userIdStr: userId.toString(),
        accountIdStr,
        cookie: `session_id=${await cookieManager.encrypt(`${sessionId}:${userId.toString()}`)}`,
      };
    }

    it('sends X-StartupAPI-User-Id when the app opts in', async () => {
      const { userIdStr, accountIdStr, cookie } = await session();
      const out = await forward({ identityDelivery: { userId: true } }, { Cookie: cookie });
      expect(out.headers.get('X-StartupAPI-User-Id')).toBe(userIdStr);
      expect(out.headers.get('X-StartupAPI-Account-Id')).toBe(accountIdStr);
    });

    it('replaces a client-supplied X-StartupAPI-User-Id with the real one when opted in', async () => {
      const { userIdStr, cookie } = await session();
      const out = await forward({ identityDelivery: { userId: true } }, { Cookie: cookie, 'X-StartupAPI-User-Id': 'forged-user' });
      expect(out.headers.get('X-StartupAPI-User-Id')).toBe(userIdStr);
    });

    it('removes a client-supplied X-StartupAPI-User-Id from a logged-in request when not opted in', async () => {
      const { accountIdStr, cookie } = await session();
      for (const config of [{}, { identityDelivery: {} }, { identityDelivery: { userId: false } }]) {
        const out = await forward(config, { Cookie: cookie, 'X-StartupAPI-User-Id': 'forged-user', X_StartupAPI_User_Id: 'forged-user' });
        expect([...out.headers.keys()].filter((n) => n.replace(/_/g, '-') === 'x-startupapi-user-id')).toEqual([]);
        expect(out.headers.get('X-StartupAPI-Account-Id')).toBe(accountIdStr);
      }
    });

    it('rejects an unknown identityDelivery option at startup', () => {
      expect(() => createStartupAPI({ identityDelivery: { userid: true } } as any)).toThrow();
    });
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
        headers: { Cookie: `session_id=${encryptedCookie}` },
      });
      expect(res.status).toBe(200);

      const setCookie = res.headers.get('Set-Cookie');
      expect(setCookie).toContain(`session_id=${encryptedCookie}`);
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
        headers: { Cookie: `session_id=${encryptedCookie}` },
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
          Cookie: `session_id=${encryptedCookie}`,
          'X-StartupAPI-User-Id': 'forged-user',
          'X-StartupAPI-Account-Id': 'forged-account',
        },
      });
      expect(res.status).toBe(200);

      const outboundRequest = fetchSpy.mock.calls.at(-1)![0] as Request;
      expect(outboundRequest.headers.has('X-StartupAPI-User-Id')).toBe(false);
      expect(outboundRequest.headers.has('X-StartupAPI-Account-Id')).toBe(false);
      expect(outboundRequest.headers.get('X-StartupAPI-Authenticated')).toBe('true');
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
