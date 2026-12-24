import { env, SELF, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { CookieManager } from '../src/CookieManager';
import { createStartupAPI } from '../src/createStartupAPI';
import { AccessPolicy } from '../src/policy/accessPolicy';

const cm = new CookieManager('dev-secret');

async function sessionCookie(id: DurableObjectId) {
  await env.USER.get(id).updateProfile({ name: 'Someone' });
  const { sessionId } = await env.USER.get(id).createSession();
  return `session_id=${await cm.encrypt(`${sessionId}:${id.toString()}`)}`;
}

const get = (path: string, cookie?: string) =>
  SELF.fetch(`http://example.com${path}`, { headers: cookie ? { Cookie: cookie } : {}, redirect: 'manual' });

async function fetchWith(path: string, envOverrides: Record<string, unknown>, config = {}) {
  const api = createStartupAPI(config);
  const ctx = createExecutionContext();
  const res = await api.fetch(new Request(`http://example.com${path}`, { redirect: 'manual' }), { ...env, ...envOverrides } as any, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

const decode = (value: string) =>
  value
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');

/**
 * Each login button as [provider, where it goes with its return_url]. The OAuth providers are forms that
 * POST the return_url (a login starts only with a POST); atproto links to its handle form.
 */
const hrefs = (html: string) =>
  Array.from(
    html.matchAll(
      /<form method="POST" action="([^"]+)"><input type="hidden" name="return_url" value="([^"]*)" \/><button type="submit" class="auth-btn (\w+)">|class="auth-btn (\w+)" href="([^"]+)"/g,
    ),
    (m) => (m[3] ? [m[3], `${decode(m[1])}?return_url=${encodeURIComponent(decode(m[2]))}`] : [m[4], decode(m[5])]),
  );

describe('/users/ when logged out', () => {
  it('is a login page with every configured provider, returning to the home page by default', async () => {
    const res = await get('/users/');
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('text/html');
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(res.headers.get('Content-Security-Policy')).toContain("default-src 'none'");
    const home = encodeURIComponent('http://example.com/');
    expect(hrefs(await res.text())).toEqual([
      ['google', `/users/auth/google?return_url=${home}`],
      ['twitch', `/users/auth/twitch?return_url=${home}`],
      ['patreon', `/users/auth/patreon?return_url=${home}`],
    ]);
  });

  it('passes a same-origin return_url to every provider, and drops one for another site', async () => {
    const local = hrefs(await (await get('/users/?return_url=%2Fdashboard%3Fx%3D1')).text());
    expect(local.every(([, href]) => href.endsWith(`?return_url=${encodeURIComponent('http://example.com/dashboard?x=1')}`))).toBe(true);

    const external = hrefs(await (await get('/users/?return_url=https%3A%2F%2Fevil.test%2F')).text());
    expect(external.every(([, href]) => href.endsWith(`?return_url=${encodeURIComponent('http://example.com/')}`))).toBe(true);
  });

  it('escapes a hostile return_url', async () => {
    const html = await (await get(`/users/?return_url=${encodeURIComponent('/x"><script>alert(1)</script>')}`)).text();
    expect(html).not.toContain('<script>alert(1)');
  });

  it('includes atproto when it is enabled', async () => {
    const res = await fetchWith('/users/', {}, { providers: { atproto: { enabled: true } } });
    expect(hrefs(await res.text()).map(([p]) => p)).toContain('atproto');
  });

  it('explains what to set up when no login method is configured', async () => {
    const res = await fetchWith('/users/', {
      GOOGLE_CLIENT_ID: '',
      TWITCH_CLIENT_ID: '',
      PATREON_CLIENT_ID: '',
      ATPROTO_ENABLED: '',
    });
    const html = await res.text();
    expect(html).toContain('<h1>Setup needed</h1>');
    expect(html).toContain('GOOGLE_CLIENT_ID');
    expect(hrefs(html)).toEqual([]);
  });
});

describe('/users/ when logged in', () => {
  it('goes to the profile', async () => {
    const res = await get('/users/', await sessionCookie(env.USER.newUniqueId()));
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('/users/profile.html');
  });

  it('goes to the admin dashboard for admins', async () => {
    const res = await get('/users/', await sessionCookie(env.USER.idFromName('admin')));
    expect(res.headers.get('Location')).toBe('/users/admin/');
  });

  it('goes on to a same-origin return_url', async () => {
    const cookie = await sessionCookie(env.USER.newUniqueId());
    expect((await get('/users/?return_url=%2Fdashboard', cookie)).headers.get('Location')).toBe('http://example.com/dashboard');
    expect((await get('/users/?return_url=https%3A%2F%2Fevil.test%2F', cookie)).headers.get('Location')).toBe('/users/profile.html');
  });
});

describe('routing', () => {
  it('redirects /users to /users/, keeping the query', async () => {
    const res = await get('/users?return_url=%2Fx');
    expect(res.status).toBe(301);
    expect(res.headers.get('Location')).toBe('http://example.com/users/?return_url=%2Fx');
  });

  it('serves the same page at /users/index.html', async () => {
    expect(hrefs(await (await get('/users/index.html')).text()).length).toBe(3);
  });

  it('only answers GET and HEAD', async () => {
    const res = await SELF.fetch('http://example.com/users/', { method: 'POST' });
    expect(res.status).toBe(405);
  });
});

describe('access policy login redirects', () => {
  beforeEach(() => AccessPolicy.reset());
  afterAll(() => AccessPolicy.reset());

  it('send people to the /users/ login page (a login starts only from its buttons)', async () => {
    const policy = {
      rules: [{ pattern: '/premium/*', requirement: { mode: 'authenticated' as const } }],
      default: { mode: 'public' as const },
    };
    const res = await fetchWith('/premium/report?x=1', {}, { accessPolicy: policy });
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe(`/users/?return_url=${encodeURIComponent('/premium/report?x=1')}`);
  });
});
