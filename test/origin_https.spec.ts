import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { createStartupAPI } from '../src/createStartupAPI';
import { AccessPolicy } from '../src/policy/accessPolicy';
import { fetchOrigin, isAllowedOriginUrl, InsecureUrlError } from '../src/externalFetch';

beforeEach(() => AccessPolicy.reset());
afterAll(() => AccessPolicy.reset());
afterEach(() => vi.restoreAllMocks());

/** Records what the worker sends over the network. */
function spyNetwork() {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('origin', { status: 200 }));
}

function fetchWith(path: string, testEnv: any, config: any = {}, init: RequestInit = {}) {
  const api = createStartupAPI(config);
  const ctx = createExecutionContext();
  return api.fetch(new Request('https://app.example.org' + path, init), testEnv, ctx).then(async (res) => {
    await waitOnExecutionContext(ctx);
    return res;
  });
}

const SECRET = 'origin-secret-value';
const INSECURE = [
  'http://origin.example.net',
  'http://origin.example.net:8080/',
  'HTTP://origin.example.net',
  'http://10.0.0.5',
  'http://localhost.example.net', // not this machine
  'http://127.0.0.1.example.net',
  'ftp://origin.example.net',
  'ws://origin.example.net',
];
const ALLOWED = ['https://origin.example.net', 'http://localhost:9911', 'http://127.0.0.1:9911/', 'http://[::1]:9911'];

describe('the origin is reached over https only', () => {
  it('isAllowedOriginUrl accepts https and plain http to this machine alone', () => {
    for (const url of ALLOWED) expect(isAllowedOriginUrl(new URL(url)), url).toBe(true);
    for (const url of INSECURE) expect(isAllowedOriginUrl(new URL(url)), url).toBe(false);
  });

  it.each(INSECURE)('answers 500 and sends nothing when ORIGIN_URL is %s', async (origin) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const network = spyNetwork();
    const testEnv = { ...env, ORIGIN_URL: origin, ORIGIN: undefined, ORIGIN_SECRET: SECRET };
    for (const path of ['/', '/page', '/users/', '/users/api/me']) {
      const res = await fetchWith(path, testEnv, {}, { headers: { Cookie: 'a=1' } });
      expect(res.status, path).toBe(500);
      const body = await res.text();
      expect(body).toMatch(/class="missing">.*?Origin over https/);
      // The page names the requirement, never the configured URL.
      expect(body).not.toContain('origin.example.net');
    }
    // Neither the visitor's request nor ORIGIN_SECRET left the worker unencrypted.
    expect(network).not.toHaveBeenCalled();
  });

  it.each(ALLOWED)('forwards to %s', async (origin) => {
    const network = spyNetwork();
    const res = await fetchWith('/page', { ...env, ORIGIN_URL: origin, ORIGIN: undefined, ORIGIN_SECRET: SECRET });
    expect(res.status).toBe(200);
    const sent = network.mock.calls[0][0] as Request;
    expect(new URL(sent.url).origin).toBe(new URL(origin).origin);
    expect(sent.headers.get('X-StartupAPI-Origin-Secret')).toBe(SECRET);
  });

  it.each(INSECURE)('refuses %s from the origin option, on every kind of rule', async (origin) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const network = spyNetwork();
    const config = {
      origin: () => origin,
      accessPolicy: {
        rules: [
          { pattern: '/raw/*', requirement: { mode: 'bypass' as const } },
          {
            pattern: '/members',
            requirement: { mode: 'authenticated' as const },
            on_unauthorized: 'gate' as const,
            gate: { anonymous: { origin: '/please-log-in' } },
          },
        ],
        default: { mode: 'public' as const },
      },
    };
    const testEnv = { ...env, ORIGIN_URL: '', ORIGIN: undefined, ORIGIN_SECRET: SECRET };
    for (const path of ['/page', '/raw/file', '/members']) {
      const res = await fetchWith(path, testEnv, config);
      expect(res.status, path).toBe(500);
      expect(await res.text()).toMatch(/class="missing">.*?Origin over https/);
    }
    expect(network).not.toHaveBeenCalled();
  });

  it('an https ORIGIN_URL does not excuse an http URL from the origin option', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const network = spyNetwork();
    const res = await fetchWith(
      '/page',
      { ...env, ORIGIN_URL: 'https://fixed.example.org', ORIGIN: undefined },
      { origin: () => 'http://other.example.org' },
    );
    expect(res.status).toBe(500);
    expect(network).not.toHaveBeenCalled();
  });

  it('through a service binding the URL is only an address, so http is accepted', async () => {
    const network = spyNetwork();
    const binding = { fetch: vi.fn(async (_req: Request) => new Response('origin')) };
    const res = await fetchWith('/page', { ...env, ORIGIN: binding, ORIGIN_URL: 'http://internal.example.net' });
    expect(res.status).toBe(200);
    expect(binding.fetch).toHaveBeenCalledOnce();
    expect(network).not.toHaveBeenCalled();
  });

  it('fetchOrigin itself refuses, as the backstop', async () => {
    const network = spyNetwork();
    expect(() => fetchOrigin(new Request('http://origin.example.net/page'))).toThrow(InsecureUrlError);
    expect(network).not.toHaveBeenCalled();
  });

  it('logs the refusal without the URL', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    spyNetwork();
    await fetchWith('/page', { ...env, ORIGIN_URL: 'http://user:pass@origin.example.net' }, {});
    await fetchWith('/page', { ...env, ORIGIN_URL: '' }, { origin: () => 'http://user:pass@other.example.net' });
    const logged = JSON.stringify(error.mock.calls);
    expect(logged).toContain('[config]');
    expect(logged).not.toContain('pass');
  });
});
