import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect, beforeEach, afterAll, afterEach, vi } from 'vitest';
import { AccessPolicy, policyPath } from '../src/policy/accessPolicy';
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

/** Spellings of /premium/report that some origin might serve as that resource. */
const PREMIUM_VARIANTS = [
  '/premium/report',
  '/%70remium/report',
  '/%2570remium/report',
  '/PREMIUM/report',
  '/Premium/Report',
  '//premium/report',
  '/premium//report',
  '/premium;jsessionid=x/report',
  '/premium%2Freport',
  '/premium%5creport',
  '/public/..%2Fpremium/report',
  '/public%2F..%2Fpremium/report',
  '/public/%2e%2e/premium/report',
];

describe('policyPath', () => {
  it('reduces encoded, doubled, parameterized and differently-cased paths to one form', () => {
    for (const variant of PREMIUM_VARIANTS) expect(policyPath(variant), variant).toBe('/premium/report');
  });

  it('keeps ordinary paths, the homepage, prefix patterns and non-ASCII characters intact', () => {
    expect(policyPath('/')).toBe('/');
    expect(policyPath('/app/*')).toBe('/app/*');
    expect(policyPath('/caf%C3%A9/menu')).toBe('/café/menu');
    expect(policyPath('/café/menu')).toBe('/café/menu');
    expect(policyPath('/a/b.html')).toBe('/a/b.html');
  });
});

describe('AccessPolicy.evaluate', () => {
  it('applies the /premium/* rule to every variant, including ones that start like a bypass path', () => {
    AccessPolicy.init(policy);
    for (const variant of PREMIUM_VARIANTS) {
      expect(AccessPolicy.evaluate(variant).pattern, variant).toBe('/premium/*');
    }
  });

  it('still applies bypass and the default where they belong', () => {
    AccessPolicy.init(policy);
    expect(AccessPolicy.evaluate('/public/logo.png').pattern).toBe('/public/*');
    expect(AccessPolicy.evaluate('/about').pattern).toBe('*');
  });
});

describe('gated paths through the worker', () => {
  it('refuses encoded and doubled-slash variants of a gated path without reaching the origin', async () => {
    const origin = vi.fn(async () => new Response('secret'));
    globalThis.fetch = origin as unknown as typeof fetch;
    const api = createStartupAPI({ accessPolicy: policy });

    for (const variant of ['/%70remium/report', '/premium;x/report', '/PREMIUM/report', '/public%2F..%2Fpremium/report']) {
      const ctx = createExecutionContext();
      const res = await api.fetch(new Request(`http://example.com${variant}`), env, ctx);
      await waitOnExecutionContext(ctx);
      expect(res.status, variant).toBe(403);
    }
    expect(origin).not.toHaveBeenCalled();
  });
});
