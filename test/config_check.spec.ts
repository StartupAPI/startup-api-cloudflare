import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { createStartupAPI } from '../src/createStartupAPI';
import { AccessPolicy } from '../src/policy/accessPolicy';
import { checkRequiredConfiguration } from '../src/configCheck';

beforeEach(() => AccessPolicy.reset());
afterAll(() => AccessPolicy.reset());

function fetchWith(path: string, testEnv: any, config: any = {}, init: RequestInit = {}) {
  const api = createStartupAPI(config);
  const ctx = createExecutionContext();
  return api.fetch(new Request('https://app.example.org' + path, init), testEnv, ctx).then(async (res) => {
    await waitOnExecutionContext(ctx);
    return res;
  });
}

const without = (name: string) => ({ ...env, [name]: undefined });

/** Each row of the checklist: the setting it names and whether it is marked set or missing. */
function rows(body: string): { state: string; text: string }[] {
  return [...body.matchAll(/<li class="(ok|missing)">(.*?)<\/li>/g)].map((m) => ({ state: m[1], text: m[2] }));
}

/** The names of the rows marked missing, from the start of each row's `<code>`. */
function missing(body: string): string[] {
  return rows(body)
    .filter((row) => row.state === 'missing')
    .map((row) => /<code>(\w+)/.exec(row.text)![1]);
}

describe('required configuration', () => {
  it('serves the site when everything required is set', async () => {
    const res = await fetchWith('/users/', env);
    expect(res.status).not.toBe(500);
    expect(checkRequiredConfiguration(env as any, false).every((item) => item.ok)).toBe(true);
  });

  for (const name of ['SESSION_SECRET', 'USER', 'ACCOUNT', 'SYSTEM', 'CREDENTIAL', 'ASSETS', 'IMAGE_STORAGE']) {
    it(`answers 500 on every path when ${name} is missing`, async () => {
      const assets = { fetch: vi.fn(async () => new Response('asset')) };
      const testEnv = name === 'ASSETS' ? without(name) : { ...without(name), ASSETS: assets };
      for (const path of ['/', '/page', '/users/', '/users/profile.html', '/users/api/me', '/users/admin/']) {
        const res = await fetchWith(path, testEnv);
        expect(res.status, path).toBe(500);
        const body = await res.text();
        expect(body).toContain('This site is not fully configured');
        // That row and no other: a mark on the wrong row would send the developer to the wrong setting.
        expect(missing(body), path).toEqual([name]);
        expect(rows(body)).toHaveLength(8);
      }
      // The page templates and the static files are no longer served in this state.
      expect(assets.fetch).not.toHaveBeenCalled();
    });
  }

  it('answers 500 when no origin is configured', async () => {
    const res = await fetchWith('/', { ...env, ORIGIN_URL: '', ORIGIN: undefined });
    expect(res.status).toBe(500);
    expect(missing(await res.text())).toEqual(['ORIGIN_URL']);
  });

  it('accepts a service binding or the origin option as the origin', async () => {
    const binding = { fetch: vi.fn(async () => new Response('origin')) };
    expect((await fetchWith('/', { ...env, ORIGIN_URL: '', ORIGIN: binding })).status).toBe(200);
    const res = await fetchWith('/', { ...env, ORIGIN_URL: '', ORIGIN: binding }, { origin: () => 'https://origin.example.org' });
    expect(res.status).toBe(200);
  });

  it('accepts the origin option alone, with no ORIGIN_URL and no binding', async () => {
    const testEnv = { ...env, ORIGIN_URL: '', ORIGIN: undefined };
    expect(checkRequiredConfiguration(testEnv as any, true).every((item) => item.ok)).toBe(true);
    expect(checkRequiredConfiguration(testEnv as any, false).filter((item) => !item.ok)).toHaveLength(1);
    const realFetch = globalThis.fetch;
    const seen: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      seen.push(input instanceof Request ? input.url : String(input));
      return new Response('from the origin');
    }) as typeof fetch;
    try {
      const res = await fetchWith('/page', testEnv, { origin: () => 'https://origin.example.org' });
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('from the origin');
      expect(seen).toEqual(['https://origin.example.org/page']);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('does not change state or reach the origin while something is missing', async () => {
    const binding = { fetch: vi.fn(async () => new Response('origin')) };
    const res = await fetchWith(
      '/users/api/me/profile',
      { ...without('SESSION_SECRET'), ORIGIN: binding },
      {},
      { method: 'POST', body: '{}' },
    );
    expect(res.status).toBe(500);
    expect(binding.fetch).not.toHaveBeenCalled();
  });

  it('shows what is set as checked without any value', async () => {
    const secret = 'a-very-secret-session-value-0123456789';
    const testEnv = {
      ...env,
      SESSION_SECRET: secret,
      ORIGIN_URL: 'https://secret-origin.example.net',
      ORIGIN_SECRET: 'origin-secret-value',
      ADMIN_IDS: 'admin-user-id',
      GOOGLE_CLIENT_ID: 'google-client-id-value',
      IMAGE_STORAGE: undefined,
    };
    const body = await (await fetchWith('/', testEnv)).text();
    expect(missing(body)).toEqual(['IMAGE_STORAGE']);
    expect(rows(body).filter((row) => row.state === 'ok')).toHaveLength(7);
    for (const value of [secret, 'secret-origin.example.net', 'origin-secret-value', 'admin-user-id', 'google-client-id-value']) {
      expect(body).not.toContain(value);
    }
    // Only required items are listed: nothing about optional settings or login providers.
    for (const name of ['ORIGIN_SECRET', 'ADMIN_IDS', 'GOOGLE', 'TWITCH', 'PATREON', 'IMAGES ', 'USERS_PATH']) {
      expect(body).not.toContain(name);
    }
  });

  it('reads nothing from the request into the page', async () => {
    const payload = '<img src=x onerror=alert(1)>';
    const res = await fetchWith(
      '/' + encodeURIComponent(payload) + '?q=' + encodeURIComponent(payload),
      without('SESSION_SECRET'),
      {},
      {
        headers: { 'User-Agent': payload, Referer: 'https://evil.example/' + payload },
      },
    );
    const body = await res.text();
    expect(body).not.toContain('onerror');
    expect(body).not.toContain('evil.example');
  });

  it('cannot be framed, cached or run scripts', async () => {
    const res = await fetchWith('/', without('SESSION_SECRET'));
    expect(res.headers.get('X-Frame-Options')).toBe('DENY');
    expect(res.headers.get('Content-Security-Policy')).toContain("default-src 'none'");
    expect(res.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'");
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(await res.text()).not.toContain('<script');
  });

  it('logs the missing items once, by name only', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const api = createStartupAPI({});
      for (let i = 0; i < 3; i++) {
        const ctx = createExecutionContext();
        await api.fetch(
          new Request('https://app.example.org/'),
          { ...without('IMAGE_STORAGE'), SESSION_SECRET: 'super-secret-value' } as any,
          ctx,
        );
        await waitOnExecutionContext(ctx);
      }
      const lines = error.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith('[config]'));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('IMAGE_STORAGE');
      expect(lines[0]).not.toContain('super-secret-value');
    } finally {
      error.mockRestore();
    }
  });
});
