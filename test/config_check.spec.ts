import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { createStartupAPI } from '../src/createStartupAPI';
import { AccessPolicy } from '../src/policy/accessPolicy';
import { checkRequiredConfiguration, DOCS_URL, PROJECT_URL } from '../src/configCheck';
// The documentation the page links into, as text.
import README from '../README.md?raw';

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
        expect(rows(body)).toHaveLength(9);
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
    expect(rows(body).filter((row) => row.state === 'ok')).toHaveLength(8);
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

  /** A heading's anchor as GitHub makes it: lower case, punctuation dropped, spaces to hyphens. */
  const anchors = new Set(
    [...(README as string).matchAll(/^#{1,6} +(.+)$/gm)].map((m) =>
      m[1]
        .trim()
        .toLowerCase()
        .replace(/[^\w\- ]/g, '')
        .replace(/ /g, '-'),
    ),
  );

  it('links every item to the part of the documentation that says how to set it', async () => {
    const body = await (await fetchWith('/', without('SESSION_SECRET'))).text();
    const links = rows(body).map((row) => /<a href="([^"]+)"/.exec(row.text)?.[1]);
    expect(links).toHaveLength(9);
    for (const item of checkRequiredConfiguration(env as any, false)) {
      expect(links, item.label).toContain(DOCS_URL + item.docs);
      // The README has that heading: a link must not outlive the section it points to.
      expect(anchors.has(item.docs), `README heading for #${item.docs}`).toBe(true);
    }
    // A missing item says how to set it; one that is set only offers to read about it.
    // The link says where it leads: a missing item's says how to set it, one that is set names its docs.
    expect(rows(body).find((row) => row.state === 'missing')!.text).toContain('>How to set it: Session secret</a>');
    expect(rows(body).find((row) => row.state === 'ok')!.text).toContain('>Docs: Origin</a>');
    expect(rows(body).filter((row) => row.text.includes('>Docs: Storage bindings</a>'))).toHaveLength(4);
    // What the developer has to provide comes before the bindings a generated configuration has.
    expect(rows(body).map((row) => /<code>(\w+)/.exec(row.text)![1])).toEqual([
      'ORIGIN_URL',
      'an', // the https row: "an https:// origin URL"
      'SESSION_SECRET',
      'IMAGE_STORAGE',
      'ASSETS',
      'USER',
      'ACCOUNT',
      'SYSTEM',
      'CREDENTIAL',
    ]);
  });

  it('every link on the page goes to the documentation, to a heading that exists', async () => {
    const body = await (await fetchWith('/', without('SESSION_SECRET'))).text();
    const hrefs = [...body.matchAll(/href="([^"]*)"/g)].map((m) => m[1]);
    expect(hrefs.length).toBeGreaterThan(9);
    // The footer links to the project itself; everything else to a part of its documentation.
    // The footer's logo is drawn in the page itself: nothing is loaded for it.
    expect(body).toMatch(
      new RegExp(`<footer><a href="${PROJECT_URL}" rel="noopener noreferrer"><svg class="logo"[^>]*>.*?</svg>Startup API</a></footer>`),
    );
    for (const href of hrefs.filter((h) => h !== PROJECT_URL)) {
      expect(href.startsWith(DOCS_URL), href).toBe(true);
      const anchor = href.slice(DOCS_URL.length);
      // `readme` is GitHub's own anchor for the README on a repository page.
      expect(anchor === 'readme' || anchors.has(anchor), `README heading for #${anchor}`).toBe(true);
    }
    // Nothing else is loaded or linked: no image, script, form or other address.
    expect(body).not.toMatch(/<(img|script|form|iframe|link)\b/);
    expect(body).not.toMatch(/src=|url\(/);
  });

  it('says what Startup API is and how far the setup has come', async () => {
    const body = await (await fetchWith('/', { ...without('SESSION_SECRET'), IMAGE_STORAGE: undefined })).text();
    expect(body).toMatch(/<h1><svg class="bolt"[^>]*>.*?<\/svg>Welcome to Startup API<\/h1>/);
    expect(body).toContain('7 of 9 required settings are done.');
    expect(body).toContain('<h2>What you get</h2>');
  });
});
