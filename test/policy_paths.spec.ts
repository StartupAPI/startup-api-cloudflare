import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect, beforeEach, afterAll, afterEach, vi } from 'vitest';
import { AccessPolicy, readPath, unmatchablePattern } from '../src/policy/accessPolicy';
import { createStartupAPI } from '../src/createStartupAPI';

beforeEach(() => AccessPolicy.reset());
afterAll(() => AccessPolicy.reset());
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

const policy = {
  rules: [
    { pattern: '/public/*', requirement: { mode: 'bypass' as const } },
    { pattern: '/premium/*', requirement: { mode: 'authenticated' as const }, on_unauthorized: 'forbidden' as const },
  ],
  default: { mode: 'public' as const },
};

/** Paths some origin could serve as /premium/report, with the reason each one is refused. */
const REFUSED: Array<[string, string]> = [
  ['/%2570remium/report', 'encoded_percent'],
  ['/premium%252Freport', 'encoded_percent'],
  ['/premium;jsessionid=x/report', 'semicolon'],
  ['/premium%3Bx/report', 'semicolon'],
  ['/premium%2Freport', 'encoded_slash'],
  ['/public%2F..%2Fpremium/report', 'encoded_slash'],
  ['/public/..%2fpremium/report', 'encoded_slash'],
  ['//premium/report', 'double_slash'],
  ['/premium//report', 'double_slash'],
  ['/premium%5creport', 'backslash'],
  ['/public\\..\\premium/report', 'backslash'],
  ['/public/%2e%2e/premium/report', 'encoded_period'],
  ['/premium/report%2Ehtml', 'encoded_period'],
  ['/premium/report%00', 'control_character'],
  ['/premium/report%0d%0a', 'control_character'],
  ['/premium/%E2%80%A8report', 'control_character'],
  ['/premium/%zzreport', 'malformed_escape'],
  ['/premium/report%', 'malformed_escape'],
  ['/premium/%c0%afreport', 'invalid_encoding'],
  ['/public/../premium/report', 'dot_segment'],
  ['/premium/./report', 'dot_segment'],
  // Found against the first version of this change, which decoded repeatedly and matched its own guess.
  ['/x%3F%2F..%2Fpremium/report', 'encoded_slash'],
  ['/public%2F..%2Fpremium/report.php/%25', 'encoded_percent'],
  ['/premium/x/..;/..;/public/a', 'semicolon'],
  // An origin that decodes, then re-splits on '?' or '#', reads these as /premium/report.
  ['/premium/report%3Fx', 'encoded_delimiter'],
  ['/premium/report%23x', 'encoded_delimiter'],
  ['/premium%3f/report', 'encoded_delimiter'],
  // Windows servers trim a trailing dot or space from a segment.
  ['/premium./report', 'trailing_dot_or_space'],
  ['/premium/report.', 'trailing_dot_or_space'],
  ['/premium%20/report', 'trailing_dot_or_space'],
  ['/premium/report%09', 'control_character'],
  ['/premium/report%C2%A0', 'trailing_dot_or_space'],
  // Characters that case folding or Unicode normalization turns into the ASCII of /premium.
  ['/prem%C4%B1um/report', 'ambiguous_unicode'], // dotless ı → I → i
  ['/premium/report%E2%84%AA', 'ambiguous_unicode'], // Kelvin sign K → k
  ['/%EF%BD%90remium/report', 'ambiguous_unicode'], // fullwidth ｐ
  ['/premiu%E1%B5%90/report', 'ambiguous_unicode'], // modifier letter small m
  ['/pre%C5%BFmium/report', 'ambiguous_unicode'], // long s ſ → S
  ['/premium/caf%65%CC%81', 'ambiguous_unicode'], // decomposed é
  // IIS: alternate data streams and 8.3 short names.
  ['/premium/report::$DATA', 'windows_alias'],
  ['/premium/report:$DATA', 'windows_alias'],
  ['/PREMIU~1/report', 'windows_alias'],
  // PATH_INFO after a script: the script decides what it means.
  ['/public/run.php/premium/report', 'script_path_info'],
  ['/public/app.aspx/premium/report', 'script_path_info'],
  ['/public/page.html/premium/report', 'script_path_info'],
];

describe('readPath', () => {
  it('refuses every path that servers read differently', () => {
    for (const [path, reason] of REFUSED) expect(readPath(path), path).toEqual({ ok: false, reason });
  });

  it('decodes ordinary escapes exactly once', () => {
    expect(readPath('/%70remium/report')).toEqual({ ok: true, path: '/premium/report' });
    expect(readPath('/caf%C3%A9/menu')).toEqual({ ok: true, path: '/café/menu' });
    expect(readPath('/a%20b/c%40d')).toEqual({ ok: true, path: '/a b/c@d' });
  });

  it('leaves ordinary paths alone', () => {
    for (const path of [
      '/',
      '/about',
      '/a/b.html',
      '/a/b/',
      '/.well-known/x',
      '/a/..b/c',
      '/a/b...c',
      '/café/crème',
      '/日本/東京',
      '/€/✓',
      '/~user/x',
      '/a/b.html/',
      '/index.php/x',
    ]) {
      expect(readPath(path), path).toEqual({ ok: true, path });
    }
  });

  it('lets a form through only when its flag is set, and reads it as it decodes', () => {
    expect(readPath('/a;v=1/b', { allow_semicolon: true })).toEqual({ ok: true, path: '/a;v=1/b' });
    expect(readPath('/a%2Fb', { allow_encoded_slash: true })).toEqual({ ok: true, path: '/a/b' });
    expect(readPath('/a//b', { allow_double_slash: true })).toEqual({ ok: true, path: '/a/b' });
    expect(readPath('/a%5Cb', { allow_backslash: true })).toEqual({ ok: true, path: '/a\\b' });
    expect(readPath('/a%2Eb', { allow_encoded_period: true })).toEqual({ ok: true, path: '/a.b' });
    expect(readPath('/100%25', { allow_encoded_percent: true })).toEqual({ ok: true, path: '/100%' });
  });

  it('still refuses dot segments that an allowed form decodes to', () => {
    expect(readPath('/public%2F..%2Fpremium', { allow_encoded_slash: true })).toEqual({ ok: false, reason: 'dot_segment' });
    expect(readPath('/public/%2e%2e/premium', { allow_encoded_period: true })).toEqual({ ok: false, reason: 'dot_segment' });
  });
});

describe('AccessPolicy.resolve', () => {
  it('applies the /premium/* rule to escaped and differently-cased spellings', () => {
    AccessPolicy.init(policy);
    for (const path of ['/premium/report', '/%70remium/report', '/PREMIUM/report', '/Premium/Report', '/premium']) {
      const resolved = AccessPolicy.resolve(path);
      expect(resolved.ok && resolved.rule.pattern, path).toBe('/premium/*');
    }
  });

  it('matches patterns written in any case', () => {
    AccessPolicy.init({ rules: [{ pattern: '/Premium/*', requirement: { mode: 'authenticated' } }], default: { mode: 'public' } });
    const resolved = AccessPolicy.resolve('/premium/report');
    expect(resolved.ok && resolved.rule.pattern).toBe('/Premium/*');
  });

  it('still applies bypass and the default where they belong', () => {
    AccessPolicy.init(policy);
    const bypass = AccessPolicy.resolve('/public/logo.png');
    expect(bypass.ok && bypass.rule.pattern).toBe('/public/*');
    const fallback = AccessPolicy.resolve('/about');
    expect(fallback.ok && fallback.rule.pattern).toBe('*');
  });

  it('refuses ambiguous paths instead of picking a rule', () => {
    AccessPolicy.init(policy);
    for (const [path, reason] of REFUSED) expect(AccessPolicy.resolve(path), path).toEqual({ ok: false, reason });
  });

  it('honors ambiguous_paths flags from the policy', () => {
    AccessPolicy.init({ ...policy, ambiguous_paths: { allow_encoded_slash: true, allow_semicolon: true } });
    const slash = AccessPolicy.resolve('/premium%2Freport');
    expect(slash.ok && slash.rule.pattern).toBe('/premium/*');
    expect(AccessPolicy.resolve('/about;x').ok).toBe(true);
    expect(AccessPolicy.resolve('/premium//report')).toEqual({ ok: false, reason: 'double_slash' });
  });
});

describe('aliases of a page', () => {
  const gated = {
    rules: [
      { pattern: '/', requirement: { mode: 'public' as const } },
      { pattern: '/special', requirement: { mode: 'authenticated' as const }, on_unauthorized: 'forbidden' as const },
      { pattern: '/app/*', requirement: { mode: 'authenticated' as const }, on_unauthorized: 'forbidden' as const },
    ],
    default: { mode: 'public' as const },
  };
  // Every spelling that common origins (Express, Rails, Laravel, S3, nginx try_files) serve as the page.
  const SPECIAL = [
    '/special',
    '/special/',
    '/special.html',
    '/special.htm',
    '/special/index.html',
    '/special/index.htm',
    '/SPECIAL.HTML',
    '/special.html/',
    '/%73pecial/',
    // Extensionless index (try_files $uri.html), server pages and default documents.
    '/special/index',
    '/special/index.php',
    '/special/index.aspx',
    '/special/default.aspx',
    '/special.php',
    '/special.aspx',
    '/special.jsp',
    // Front controllers (Laravel, Symfony, WordPress, CodeIgniter) route /index.php/<path> as <path>.
    '/index.php/special',
    '/INDEX.PHP/special/',
    '/index.php/special/index.html',
  ];
  const APP = [
    '/app',
    '/app/',
    '/app.html',
    '/app/index.html',
    '/app/page.html',
    '/app/page/',
    '/app/sub/index.htm',
    '/app/index',
    '/index.php/app/page',
    '/app/index.php/page',
    '/app.php',
  ];

  it('an exact rule covers every spelling of its page', () => {
    AccessPolicy.init(gated);
    for (const path of SPECIAL) {
      const resolved = AccessPolicy.resolve(path);
      expect(resolved.ok && resolved.rule.pattern, path).toBe('/special');
    }
  });

  it('a prefix rule covers every spelling of its pages', () => {
    AccessPolicy.init(gated);
    for (const path of APP) {
      const resolved = AccessPolicy.resolve(path);
      expect(resolved.ok && resolved.rule.pattern, path).toBe('/app/*');
    }
  });

  it('the homepage rule covers /index.html', () => {
    AccessPolicy.init({ ...gated, default: { mode: 'authenticated' as const } });
    for (const path of ['/', '/index.html', '/index.htm', '/index', '/index.php', '/default.aspx', '/index.php/']) {
      const resolved = AccessPolicy.resolve(path);
      expect(resolved.ok && resolved.rule.pattern, path).toBe('/');
    }
  });

  it('a pattern written as a file name covers the page too', () => {
    AccessPolicy.init({
      rules: [{ pattern: '/special.html', requirement: { mode: 'authenticated' as const } }],
      default: { mode: 'public' as const },
    });
    for (const path of SPECIAL) {
      const resolved = AccessPolicy.resolve(path);
      expect(resolved.ok && resolved.rule.pattern, path).toBe('/special.html');
    }
  });

  it('does not cover other pages', () => {
    AccessPolicy.init(gated);
    for (const path of [
      '/specials',
      '/special-offer',
      '/special/x',
      '/special.json',
      '/special.html.bak',
      '/application',
      '/.html',
      '/x/index.html',
    ]) {
      const resolved = AccessPolicy.resolve(path);
      expect(resolved.ok && resolved.rule.pattern, path).toBe('*');
    }
  });

  it('a logged-out visitor gets the gated page under no spelling', async () => {
    const origin = vi.fn(async () => new Response('secret page'));
    globalThis.fetch = origin as unknown as typeof fetch;
    const api = createStartupAPI({ accessPolicy: gated });
    for (const path of [...SPECIAL, ...APP]) {
      const ctx = createExecutionContext();
      const res = await api.fetch(new Request(`http://example.com${path}`), { ...env, ORIGIN_URL: 'https://origin.example' }, ctx);
      await waitOnExecutionContext(ctx);
      expect(res.status, path).toBe(403);
    }
    expect(origin).not.toHaveBeenCalled();
  });
});

describe('aliases only add requirements', () => {
  // A strict default with public and bypass pages listed: an alias of a listed page must not open it,
  // since the origin may serve /about.php or /index.php/about as something else.
  const strict = {
    rules: [
      { pattern: '/about', requirement: { mode: 'public' as const } },
      { pattern: '/hooks/*', requirement: { mode: 'bypass' as const } },
    ],
    default: { mode: 'authenticated' as const },
    default_on_unauthorized: 'forbidden' as const,
  };
  const ALIASES_OF_ABOUT = ['/about/', '/about.html', '/about.php', '/about/index', '/about/index.php', '/index.php/about'];

  it('an alias of a public page needs what its own spelling needs', () => {
    AccessPolicy.init(strict);
    for (const path of ALIASES_OF_ABOUT) {
      const resolved = AccessPolicy.resolve(path);
      expect(resolved.ok && resolved.rules.map((r) => r.requirement.mode), path).toEqual(['public', 'authenticated']);
    }
    const exact = AccessPolicy.resolve('/about');
    expect(exact.ok && exact.rules.map((r) => r.pattern)).toEqual(['/about']);
  });

  it('a logged-out visitor is refused at every alias of a public or bypass page, and never reaches the origin', async () => {
    const origin = vi.fn(async () => new Response('origin page'));
    globalThis.fetch = origin as unknown as typeof fetch;
    const api = createStartupAPI({ accessPolicy: strict });
    const run = async (path: string) => {
      const ctx = createExecutionContext();
      const res = await api.fetch(new Request(`http://example.com${path}`), { ...env, ORIGIN_URL: 'https://origin.example' }, ctx);
      await waitOnExecutionContext(ctx);
      return res.status;
    };
    for (const path of [...ALIASES_OF_ABOUT, '/index.php/hooks/x', '/hooks.php']) expect(await run(path), path).toBe(403);
    expect(origin).not.toHaveBeenCalled();
    expect(await run('/about')).toBe(200);
    expect(await run('/hooks/x')).toBe(200);
  });

  it('aliases: false matches each spelling only', () => {
    AccessPolicy.init({
      rules: [{ pattern: '/premium/*', requirement: { mode: 'authenticated' as const } }],
      default: { mode: 'public' as const },
      aliases: false,
    });
    const alias = AccessPolicy.resolve('/index.php/premium/x');
    expect(alias.ok && alias.rules.map((r) => r.pattern)).toEqual(['*']);
    const spelled = AccessPolicy.resolve('/premium/x');
    expect(spelled.ok && spelled.rules.map((r) => r.pattern)).toEqual(['/premium/*']);
  });
});

describe('pattern validation at startup', () => {
  const rule = (pattern: string) => ({ pattern, requirement: { mode: 'authenticated' as const } });

  it('accepts patterns a request path can match', () => {
    for (const pattern of ['/', '/app', '/app/*', '/café/*', '/a b/c@d', '/.well-known/*', '/a/..b', '/日本/*']) {
      expect(unmatchablePattern(pattern), pattern).toBeNull();
    }
    expect(() => AccessPolicy.init({ rules: [rule('/app/*'), rule('/café/*')] })).not.toThrow();
  });

  it('rejects patterns no request path can match, naming the pattern', () => {
    for (const pattern of [
      '/caf%C3%A9/*',
      '/a%2Fb',
      '/a;v=1/*',
      '/a\\b',
      '/a//b',
      '/a/../b',
      '/a/./b',
      '/a\nb',
      '/a?b',
      '/a#b',
      '/a./*',
      '/a /b',
      '/prem\u0131um/*',
      '/a::$DATA',
      '/ADMINI~1/*',
      '/run.php/x',
    ]) {
      AccessPolicy.reset();
      expect(() => AccessPolicy.init({ rules: [rule(pattern)] }), pattern).toThrow(`Access policy pattern '${pattern}' can never match`);
      expect(AccessPolicy.isInitialized(), pattern).toBe(false);
    }
  });

  it('accepts a form in a pattern when the policy allows it in requests', () => {
    AccessPolicy.init({ rules: [rule('/list;page=2')], ambiguous_paths: { allow_semicolon: true } });
    const semicolon = AccessPolicy.resolve('/list;page=2');
    expect(semicolon.ok && semicolon.rule.pattern).toBe('/list;page=2');

    AccessPolicy.reset();
    AccessPolicy.init({ rules: [rule('/sale/100%')], ambiguous_paths: { allow_encoded_percent: true } });
    const percent = AccessPolicy.resolve('/sale/100%25');
    expect(percent.ok && percent.rule.pattern).toBe('/sale/100%');

    AccessPolicy.reset();
    AccessPolicy.init({ rules: [rule('/a\\b')], ambiguous_paths: { allow_backslash: true } });
    const backslash = AccessPolicy.resolve('/a%5Cb');
    expect(backslash.ok && backslash.rule.pattern).toBe('/a\\b');
  });

  it('keeps one flag from excusing another form', () => {
    expect(() => AccessPolicy.init({ rules: [rule('/a;b')], ambiguous_paths: { allow_encoded_slash: true } })).toThrow('can never match');
  });

  it('rejects doubled slashes and dot segments whatever is allowed', () => {
    const allowAll = {
      allow_semicolon: true,
      allow_encoded_slash: true,
      allow_double_slash: true,
      allow_backslash: true,
      allow_encoded_percent: true,
      allow_encoded_period: true,
    };
    for (const pattern of ['/a//b', '/a/../b']) {
      AccessPolicy.reset();
      expect(() => AccessPolicy.init({ rules: [rule(pattern)], ambiguous_paths: allowAll }), pattern).toThrow('can never match');
    }
  });
});

describe('gated paths through the worker', () => {
  async function send(api: ReturnType<typeof createStartupAPI>, path: string): Promise<Response> {
    const ctx = createExecutionContext();
    const res = await api.fetch(new Request(`http://example.com${path}`), env, ctx);
    await waitOnExecutionContext(ctx);
    return res;
  }

  it('applies the gate to escaped and differently-cased spellings without reaching the origin', async () => {
    const origin = vi.fn(async () => new Response('secret'));
    globalThis.fetch = origin as unknown as typeof fetch;
    const api = createStartupAPI({ accessPolicy: policy });

    for (const path of ['/premium/report', '/%70remium/report', '/PREMIUM/report']) {
      expect((await send(api, path)).status, path).toBe(403);
    }
    expect(origin).not.toHaveBeenCalled();
  });

  it('answers 400 to ambiguous paths without reaching the origin, even under a bypass prefix', async () => {
    const origin = vi.fn(async () => new Response('secret'));
    globalThis.fetch = origin as unknown as typeof fetch;
    const api = createStartupAPI({ accessPolicy: policy });

    for (const path of [
      '/premium;x/report',
      '/premium%2Freport',
      '/public%2F..%2Fpremium/report',
      '/x%3F%2F..%2Fpremium/report',
      '/public%2F..%2Fpremium/report.php/%25',
      '/premium/x/..;/..;/public/a',
      '/public//logo.png',
    ]) {
      const res = await send(api, path);
      expect(res.status, path).toBe(400);
      expect(await res.text(), path).toContain('ambiguous URL path');
    }
    expect(origin).not.toHaveBeenCalled();
  });

  it('refuses nothing when there are no rules to get around', async () => {
    const origin = vi.fn(async () => new Response('page'));
    globalThis.fetch = origin as unknown as typeof fetch;
    const api = createStartupAPI();

    for (const path of ['/a%2Fb', '/a;b', '/a//b', '/100%25']) expect((await send(api, path)).status, path).toBe(200);
    expect(origin).toHaveBeenCalledTimes(4);
  });

  it('forwards an allowed form to the origin unchanged', async () => {
    const origin = vi.fn(async () => new Response('page'));
    globalThis.fetch = origin as unknown as typeof fetch;
    const api = createStartupAPI({ accessPolicy: { ...policy, ambiguous_paths: { allow_semicolon: true } } });

    expect((await send(api, '/list;page=2')).status).toBe(200);
    const forwarded = origin.mock.calls[0] as unknown as [Request];
    expect(new URL(forwarded[0].url).pathname).toBe('/list;page=2');
  });
});

describe('CSRF exemptions', () => {
  it('match only the spelling that was listed', async () => {
    const { isExemptPath } = await import('../src/handlers/csrf');
    expect(isExemptPath('/hooks/stripe', ['/hooks/stripe'])).toBe(true);
    // An exemption waives a check: it never spreads to other spellings of its path.
    for (const path of ['/hooks/stripe/', '/hooks/stripe.html', '/hooks/stripe/index.html']) {
      expect(isExemptPath(path, ['/hooks/stripe']), path).toBe(false);
    }
  });
});
