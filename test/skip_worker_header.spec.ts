import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { createStartupAPI } from '../src/createStartupAPI';
import { AccessPolicy } from '../src/policy/accessPolicy';

beforeEach(() => AccessPolicy.reset());
afterAll(() => AccessPolicy.reset());

const policy = {
  rules: [{ pattern: '/premium/*', requirement: { mode: 'authenticated' as const }, on_unauthorized: 'forbidden' as const }],
  default: { mode: 'public' as const },
};

async function send(path: string, headers: Record<string, string>) {
  const assets = vi.fn(async () => new Response('asset', { status: 200 }));
  const api = createStartupAPI({ accessPolicy: policy });
  const ctx = createExecutionContext();
  const res = await api.fetch(new Request(`http://example.com${path}`, { headers }), { ...env, ASSETS: { fetch: assets } } as any, ctx);
  await waitOnExecutionContext(ctx);
  return { res, assets };
}

describe('x-skip-worker request header', () => {
  it('does not let a client skip the worker and its access policy', async () => {
    const { res, assets } = await send('/premium/report', { 'x-skip-worker': 'true' });
    expect(res.status).toBe(403);
    expect(assets).not.toHaveBeenCalled();
  });

  it('does not let a client fetch the admin page shell without being an admin', async () => {
    const { res, assets } = await send('/users/admin/', { 'x-skip-worker': '1' });
    expect(res.status).toBe(403);
    expect(assets).not.toHaveBeenCalled();
  });
});
