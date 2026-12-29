import { env, createExecutionContext } from 'cloudflare:test';
import { describe, it, expect } from 'vitest';
import { createStartupAPI } from '../src/createStartupAPI';
import { createProviders } from '../src/auth/providers';
import { getActiveProviders } from '../src/handlers/utils';
import { startRequest } from './helpers/authFlow';

// The test environment holds client ids and secrets for all three, so each is on unless turned off.
const CLASSIC = ['google', 'twitch', 'patreon'] as const;

describe('providers: { <name>: { enabled: false } }', () => {
  it.each(CLASSIC)('%s is on by default', async (name) => {
    const api = createStartupAPI({});
    const res = await api.fetch(startRequest(`http://example.com/users/auth/${name}`), env, createExecutionContext());
    expect(res.status).toBe(303);
    expect(getActiveProviders(env, {})).toContain(name);
  });

  it.each(CLASSIC)('%s turned off starts no login, though its credentials are in the environment', async (name) => {
    const providers = { [name]: { enabled: false } };
    const api = createStartupAPI({ providers });
    const res = await api.fetch(startRequest(`http://example.com/users/auth/${name}`), env, createExecutionContext());
    expect(res.status).not.toBe(303);
    expect(res.headers.get('location')).toBeNull();
    expect(res.headers.get('set-cookie')).toBeNull();
  });

  it.each(CLASSIC)('%s turned off answers no callback', async (name) => {
    const api = createStartupAPI({ providers: { [name]: { enabled: false } } });
    const res = await api.fetch(
      new Request(`http://example.com/users/auth/${name}/callback?code=abc&state=xyz`),
      env,
      createExecutionContext(),
    );
    expect(res.status).toBe(404);
  });

  it.each(CLASSIC)('%s turned off is not listed, not created, and has no button on the login page', async (name) => {
    const providers = { [name]: { enabled: false } };
    expect(getActiveProviders(env, providers)).not.toContain(name);
    expect(createProviders(env, 'http://example.com/users/auth', providers).map((p) => p.name)).not.toContain(name);
    const api = createStartupAPI({ providers });
    const page = await (await api.fetch(new Request('http://example.com/users/'), env, createExecutionContext())).text();
    expect(page).not.toContain(`/users/auth/${name}"`);
    // The others are untouched.
    for (const other of CLASSIC.filter((p) => p !== name)) {
      expect(getActiveProviders(env, providers)).toContain(other);
      expect(page).toContain(`/users/auth/${other}"`);
    }
  });

  it('enabled: true changes nothing, and does not turn on a provider without credentials', async () => {
    expect(getActiveProviders(env, { google: { enabled: true } })).toContain('google');
    const bare = { ...env, GOOGLE_CLIENT_ID: '', GOOGLE_CLIENT_SECRET: '' };
    expect(getActiveProviders(bare, { google: { enabled: true } })).not.toContain('google');
    expect(createProviders(bare, 'http://example.com/users/auth', { google: { enabled: true } }).map((p) => p.name)).not.toContain(
      'google',
    );
  });

  it('the list of active providers and the providers created always agree', async () => {
    for (const name of CLASSIC) {
      const providers = { [name]: { enabled: false } };
      const created = createProviders(env, 'http://example.com/users/auth', providers).map((p) => p.name);
      expect(getActiveProviders(env, providers).sort()).toEqual(created.sort());
    }
  });
});
