import { env, createExecutionContext, waitOnExecutionContext, runInDurableObject } from 'cloudflare:test';
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { createStartupAPI } from '../src/createStartupAPI';
import { CookieManager } from '../src/CookieManager';
import { fetchExternal, InsecureUrlError, MAX_REDIRECTS, RedirectNotFollowedError, TooManyRedirectsError } from '../src/externalFetch';
import { fetchAvatar } from '../src/images/avatar';
import { resetTypeaheadWarnings, resolveTypeaheadHosts, searchActorsTypeahead } from '../src/auth/atproto/typeahead';
import { StartupAPIConfigSchema } from '../src/schemas/config';
import { images } from './fixtures/images';
import { cookieValue, startRequest, stateCookieName } from './helpers/authFlow';

const realFetch = globalThis.fetch;
beforeEach(() => resetTypeaheadWarnings());
afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

interface Seen {
  url: string;
  method: string;
  body: unknown;
  redirect: unknown;
  headers: Headers;
}

/** Answer each URL with what `routes` says; record every request made. */
function mockFetch(routes: Record<string, () => Response>): Seen[] {
  const seen: Seen[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    seen.push({ url, method: init?.method ?? 'GET', body: init?.body, redirect: init?.redirect, headers: new Headers(init?.headers) });
    const route = routes[url];
    if (!route) throw new Error(`Unexpected fetch in test: ${url}`);
    return route();
  }) as typeof fetch;
  return seen;
}

const redirect =
  (location: string, status = 302) =>
  () =>
    new Response(null, { status, headers: { Location: location } });
const ok =
  (body = 'ok') =>
  () =>
    new Response(body);

describe('fetchExternal follows redirects itself', () => {
  it('never lets the runtime follow one', async () => {
    const seen = mockFetch({ 'https://a.test/': redirect('https://b.test/x'), 'https://b.test/x': ok('done') });
    const res = await fetchExternal('https://a.test/');
    expect(await res.text()).toBe('done');
    expect(seen.map((s) => s.url)).toEqual(['https://a.test/', 'https://b.test/x']);
    expect(seen.every((s) => s.redirect === 'manual')).toBe(true);
  });

  it.each([
    'http://b.test/x',
    'http://169.254.169.254/latest/meta-data',
    'ftp://b.test/x',
    'data:text/plain,x',
    'file:///etc/passwd',
    'javascript:alert(1)',
  ])('refuses a redirect to %s and does not request it', async (target) => {
    const seen = mockFetch({ 'https://a.test/': redirect(target) });
    await expect(fetchExternal('https://a.test/')).rejects.toBeInstanceOf(InsecureUrlError);
    expect(seen).toHaveLength(1);
  });

  it('refuses an http: hop in the middle of a chain', async () => {
    const seen = mockFetch({
      'https://a.test/': redirect('https://b.test/'),
      'https://b.test/': redirect('http://c.test/'),
    });
    await expect(fetchExternal('https://a.test/')).rejects.toBeInstanceOf(InsecureUrlError);
    expect(seen.map((s) => s.url)).toEqual(['https://a.test/', 'https://b.test/']);
  });

  it(`follows ${MAX_REDIRECTS} redirects and refuses the next`, async () => {
    const chain = (length: number) => {
      const routes: Record<string, () => Response> = {};
      for (let i = 0; i < length; i++) routes[`https://a.test/${i}`] = redirect(`https://a.test/${i + 1}`);
      routes[`https://a.test/${length}`] = ok('end');
      return routes;
    };
    mockFetch(chain(MAX_REDIRECTS));
    expect(await (await fetchExternal('https://a.test/0')).text()).toBe('end');
    const seen = mockFetch(chain(MAX_REDIRECTS + 1));
    await expect(fetchExternal('https://a.test/0')).rejects.toBeInstanceOf(TooManyRedirectsError);
    expect(seen).toHaveLength(MAX_REDIRECTS + 1);
  });

  it('stops a redirect loop', async () => {
    const seen = mockFetch({ 'https://a.test/': redirect('https://b.test/'), 'https://b.test/': redirect('https://a.test/') });
    await expect(fetchExternal('https://a.test/')).rejects.toBeInstanceOf(TooManyRedirectsError);
    expect(seen).toHaveLength(MAX_REDIRECTS + 1);
  });

  it('resolves a relative Location against the current hop', async () => {
    const seen = mockFetch({ 'https://a.test/dir/page': redirect('../other?x=1'), 'https://a.test/other?x=1': ok() });
    await fetchExternal('https://a.test/dir/page');
    expect(seen[1].url).toBe('https://a.test/other?x=1');
  });

  it('a scheme-relative Location keeps https', async () => {
    const seen = mockFetch({ 'https://a.test/': redirect('//b.test/x'), 'https://b.test/x': ok() });
    await fetchExternal('https://a.test/');
    expect(seen[1].url).toBe('https://b.test/x');
  });

  it('does not hand a token to another server', async () => {
    const seen = mockFetch({
      'https://a.test/': redirect('https://a.test/same'),
      'https://a.test/same': redirect('https://evil.test/collect'),
      'https://evil.test/collect': ok(),
    });
    await fetchExternal('https://a.test/', {
      headers: { Authorization: 'Bearer secret', DPoP: 'proof', Cookie: 'c=1', Accept: 'application/json' },
    });
    expect(seen[1].headers.get('Authorization')).toBe('Bearer secret');
    expect(seen[2].headers.get('Authorization')).toBeNull();
    expect(seen[2].headers.get('DPoP')).toBeNull();
    expect(seen[2].headers.get('Cookie')).toBeNull();
    expect(seen[2].headers.get('Accept')).toBe('application/json');
  });

  describe('a request that sends something is never redirected', () => {
    const targets = ['https://a.test/next', 'https://evil.test/collect', '/next', 'http://a.test/next'];
    const cases = [301, 302, 303, 307, 308].flatMap((status) => targets.map((to) => [status, to] as const));

    it.each(cases)('a POST answered with %s to %s is refused, and its body goes nowhere else', async (status, to) => {
      const seen = mockFetch({
        'https://a.test/': redirect(to, status),
        'https://a.test/next': ok(),
        'https://evil.test/collect': ok(),
      });
      await expect(
        fetchExternal('https://a.test/', {
          method: 'POST',
          body: 'client_secret=s&refresh_token=r',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        }),
      ).rejects.toBeInstanceOf(RedirectNotFollowedError);
      // One request, to the address the caller gave: not a second POST, and not a GET either.
      expect(seen).toHaveLength(1);
      expect(seen[0].url).toBe('https://a.test/');
    });

    it.each(['PUT', 'PATCH', 'DELETE', 'post'])('the same for %s, with or without a body', async (method) => {
      const seen = mockFetch({ 'https://a.test/': redirect('https://a.test/next', 307), 'https://a.test/next': ok() });
      await expect(fetchExternal('https://a.test/', { method })).rejects.toBeInstanceOf(RedirectNotFollowedError);
      expect(seen).toHaveLength(1);
    });

    it('the error names the method and the server, never the address it pointed to or the body', async () => {
      mockFetch({ 'https://a.test/token?x=1': redirect('https://evil.test/collect?leak=1', 308) });
      const error = await fetchExternal('https://a.test/token?x=1', { method: 'POST', body: 'client_secret=s' }).catch((e) => e);
      expect(error.message).toBe('Refusing to follow a redirect of a POST request from https://a.test');
    });

    it('a GET or HEAD is still followed', async () => {
      for (const method of ['GET', 'HEAD']) {
        const seen = mockFetch({ 'https://a.test/': redirect('https://b.test/', 307), 'https://b.test/': ok() });
        await fetchExternal('https://a.test/', { method });
        expect(seen[1].method).toBe(method);
      }
    });

    it("with redirect: 'manual', a POST gets the redirect back as its answer", async () => {
      const seen = mockFetch({ 'https://a.test/': redirect('https://b.test/', 307) });
      const res = await fetchExternal('https://a.test/', { method: 'POST', body: 'a=1', redirect: 'manual' });
      expect(res.status).toBe(307);
      expect(seen).toHaveLength(1);
    });
  });

  it("with redirect: 'manual', returns the redirect and follows nothing", async () => {
    const seen = mockFetch({ 'https://a.test/': redirect('http://b.test/') });
    const res = await fetchExternal('https://a.test/', { redirect: 'manual' });
    expect(res.status).toBe(302);
    expect(seen).toHaveLength(1);
  });

  it("with redirect: 'error', a redirect throws", async () => {
    mockFetch({ 'https://a.test/': redirect('https://b.test/') });
    await expect(fetchExternal('https://a.test/', { redirect: 'error' })).rejects.toThrow('Unexpected redirect');
  });

  it('returns a 3xx without a Location, and a 304, as they are', async () => {
    mockFetch({
      'https://a.test/': () => new Response(null, { status: 302 }),
      'https://b.test/': () => new Response(null, { status: 304 }),
    });
    expect((await fetchExternal('https://a.test/')).status).toBe(302);
    expect((await fetchExternal('https://b.test/')).status).toBe(304);
  });

  it('a provider picture that redirects to http: is not downloaded', async () => {
    const seen = mockFetch({ 'https://pics.test/me': redirect('http://10.0.0.1/admin') });
    await expect(fetchAvatar('https://pics.test/me')).rejects.toBeInstanceOf(InsecureUrlError);
    expect(seen).toHaveLength(1);
  });
});

describe('typeahead avatars load only from the aggregator’s own hosts', () => {
  const BSKY = 'https://public.api.bsky.app/xrpc/app.bsky.actor.searchActorsTypeahead';
  const answer = (avatar: unknown) => () => Response.json({ actors: [{ did: 'did:plc:a', handle: 'alice.test', avatar }] });
  const search = async (hosts: Parameters<typeof resolveTypeaheadHosts>[0], avatar: unknown, url = BSKY) => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).split('?')[0] === url) return answer(avatar)();
      throw new Error(`Unexpected fetch in test: ${String(input)}`);
    }) as typeof fetch;
    return (await searchActorsTypeahead(resolveTypeaheadHosts(hosts), 'ali'))![0];
  };

  it('keeps an avatar on the default aggregator’s CDN', async () => {
    const actor = await search(['https://public.api.bsky.app'], 'https://cdn.bsky.app/img/avatar/plain/a.jpg');
    expect(actor.avatar).toBe('https://cdn.bsky.app/img/avatar/plain/a.jpg');
  });

  it('drops an avatar on any other host, keeps the suggestion, and logs a warning that names the host', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const actor = await search(['https://public.api.bsky.app'], 'https://tracker.evil.test/pixel.png?who=visitor');
    expect(actor).toEqual({ did: 'did:plc:a', handle: 'alice.test' });
    expect(warn).toHaveBeenCalledTimes(1);
    const message = String(warn.mock.calls[0][0]);
    expect(message).toContain('tracker.evil.test');
    expect(message).toContain('https://public.api.bsky.app');
    expect(message).toContain('avatarHosts');
    // Not the whole URL: its path and query are whatever the aggregator sent.
    expect(message).not.toContain('pixel.png');
  });

  it('warns once per aggregator and host, not on every keystroke', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (let i = 0; i < 5; i++) await search(['https://public.api.bsky.app'], `https://other.test/${i}.png`);
    expect(warn).toHaveBeenCalledTimes(1);
    await search(['https://public.api.bsky.app'], 'https://another.test/x.png');
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it.each([
    'http://cdn.bsky.app/a.jpg',
    'https://cdn.bsky.app.evil.test/a.jpg',
    'https://evil.test/cdn.bsky.app/a.jpg',
    'https://cdn.bsky.app@evil.test/a.jpg',
    'https://user:pass@cdn.bsky.app/a.jpg',
    'https://cdn.bsky.app:8443/a.jpg',
    'https://xcdn.bsky.app/a.jpg',
    '//cdn.bsky.app/a.jpg',
    'javascript:alert(1)',
    'data:image/png;base64,AAAA',
    `https://cdn.bsky.app/${'a'.repeat(3000)}`,
  ])('drops %s', async (avatar) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect((await search(['https://public.api.bsky.app'], avatar)).avatar).toBeUndefined();
  });

  it.each([42, null, { href: 'https://cdn.bsky.app/a.jpg' }, ['https://cdn.bsky.app/a.jpg']])(
    'drops an avatar that is not a string: %j',
    async (avatar) => {
      expect((await search(['https://public.api.bsky.app'], avatar)).avatar).toBeUndefined();
    },
  );

  it('an aggregator given as a bare URL that is not a default shows no avatars until its hosts are listed', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const url = 'https://search.mine.test/xrpc/app.bsky.actor.searchActorsTypeahead';
    expect((await search(['https://search.mine.test'], 'https://cdn.bsky.app/a.jpg', url)).avatar).toBeUndefined();
    expect(String(warn.mock.calls[0][0])).toContain('none configured');
    const listed = await search([{ host: 'https://search.mine.test', avatarHosts: ['img.mine.test'] }], 'https://img.mine.test/a.jpg', url);
    expect(listed.avatar).toBe('https://img.mine.test/a.jpg');
  });

  it('the owner can override a default aggregator’s list, or empty it', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const own = [{ host: 'https://public.api.bsky.app', avatarHosts: ['images.example.org'] }];
    expect((await search(own, 'https://images.example.org/a.jpg')).avatar).toBe('https://images.example.org/a.jpg');
    expect((await search(own, 'https://cdn.bsky.app/a.jpg')).avatar).toBeUndefined();
    expect((await search([{ host: 'https://public.api.bsky.app', avatarHosts: [] }], 'https://cdn.bsky.app/a.jpg')).avatar).toBeUndefined();
  });

  it('one aggregator’s hosts are not another’s', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const hosts = [
      { host: 'https://one.test', avatarHosts: ['img.one.test'] },
      { host: 'https://public.api.bsky.app', avatarHosts: ['cdn.bsky.app'] },
    ];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).startsWith('https://one.test/')) return answer('https://cdn.bsky.app/a.jpg')();
      throw new Error('second host must not be needed');
    }) as typeof fetch;
    expect((await searchActorsTypeahead(resolveTypeaheadHosts(hosts), 'ali'))![0].avatar).toBeUndefined();
  });

  it.each([
    'https://cdn.bsky.app',
    'cdn.bsky.app/path',
    '*.bsky.app',
    'cdn.bsky.app:443',
    'localhost',
    '10.0.0.1',
    "cdn.bsky.app; script-src 'unsafe-inline'",
    '',
  ])('the configuration refuses %j as an avatar host', (avatarHost) => {
    const parsed = StartupAPIConfigSchema.safeParse({
      providers: { atproto: { typeahead: [{ host: 'https://public.api.bsky.app', avatarHosts: [avatarHost] }] } },
    });
    expect(parsed.success).toBe(false);
  });

  it('the configuration refuses unknown keys in an aggregator entry', () => {
    const parsed = StartupAPIConfigSchema.safeParse({
      providers: { atproto: { typeahead: [{ host: 'https://public.api.bsky.app', avatarHosts: [], imgSrc: 'https:' }] } },
    });
    expect(parsed.success).toBe(false);
  });

  async function formCsp(typeahead?: unknown): Promise<string> {
    const api = createStartupAPI({ providers: { atproto: typeahead === undefined ? {} : { typeahead } } } as Parameters<
      typeof createStartupAPI
    >[0]);
    const ctx = createExecutionContext();
    const res = await api.fetch(new Request('http://example.com/users/auth/atproto'), env, ctx);
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(200);
    return res.headers.get('Content-Security-Policy')!;
  }
  const imgSrc = (csp: string) =>
    csp
      .split(';')
      .map((d) => d.trim())
      .find((d) => d.startsWith('img-src'));

  it('the form lets images load from those hosts and no others', async () => {
    expect(imgSrc(await formCsp())).toBe('img-src https://cdn.bsky.app');
    expect(
      imgSrc(await formCsp([{ host: 'https://one.test', avatarHosts: ['img.one.test', 'cdn.bsky.app'] }, 'https://public.api.bsky.app'])),
    ).toBe('img-src https://cdn.bsky.app https://img.one.test');
    expect(imgSrc(await formCsp(['https://search.mine.test']))).toBe("img-src 'none'");
    expect(imgSrc(await formCsp(false))).toBeUndefined();
    for (const csp of [await formCsp(), await formCsp(['https://search.mine.test'])]) expect(csp).not.toMatch(/img-src[^;]*https:(\s|;|$)/);
  });
});

describe('no picture URL is kept', () => {
  async function run(req: Request, api = createStartupAPI()): Promise<Response> {
    const ctx = createExecutionContext();
    const res = await api.fetch(req, env, ctx);
    await waitOnExecutionContext(ctx);
    return res;
  }

  /** Complete a Google login whose profile picture is served by `picture`. Returns the new user's id. */
  async function loginWithPicture(subject: string, picture: () => Response): Promise<string> {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: `access-${subject}`, expires_in: 3600 });
      if (url === 'https://www.googleapis.com/oauth2/v2/userinfo') {
        return Response.json({ id: subject, email: `${subject}@example.com`, name: subject, picture: 'https://pics.attacker.test/me?u=1' });
      }
      if (url === 'https://pics.attacker.test/me?u=1') return picture();
      throw new Error(`Unexpected fetch in test: ${url}`);
    }) as typeof fetch;
    const start = await run(startRequest('http://example.com/users/auth/google'));
    const state = new URL(start.headers.get('Location')!).searchParams.get('state') ?? '';
    const stateCookie = cookieValue(start, stateCookieName('google'));
    const cb = await run(
      new Request(`http://example.com/users/auth/google/callback?code=c&state=${state}`, {
        headers: { Cookie: `${stateCookieName('google')}=${stateCookie}` },
        redirect: 'manual',
      }),
    );
    expect(cb.status).toBe(302);
    globalThis.fetch = realFetch;
    return (await env.CREDENTIAL.get(env.CREDENTIAL.idFromName('google')).get(subject)).user_id;
  }

  async function adminCookie(): Promise<{ id: string; cookie: string }> {
    // ADMIN_IDS is "admin" in the test environment; the admin's id is derived from that name.
    const id = env.USER.idFromName('admin');
    const stub = env.USER.get(id);
    await stub.updateProfile({ name: 'System Admin' });
    await stub.storeImage('avatar', images.png.slice().buffer as ArrayBuffer, 'image/png');
    const { sessionId } = await stub.createSession({ provider: 'google' });
    return {
      id: id.toString(),
      cookie: `__Host-session_id=${await new CookieManager('dev-secret').encrypt(`${sessionId}:${id.toString()}`)}`,
    };
  }

  const adminUser = async (userId: string) => {
    const { cookie } = await adminCookie();
    const res = await run(new Request(`http://example.com/users/admin/api/users/${userId}`, { headers: { Cookie: cookie } }));
    expect(res.status).toBe(200);
    return { json: (await res.clone().json()) as Record<string, unknown>, text: await res.text() };
  };

  it.each([
    ['is missing', () => new Response('nope', { status: 404 })],
    ['is HTML', () => new Response('<html><script>x</script></html>', { headers: { 'Content-Type': 'image/png' } })],
    ['redirects to http:', () => new Response(null, { status: 302, headers: { Location: 'http://10.0.0.1/' } })],
  ])('when the provider picture %s, nothing about it is stored, and the admin page gets no picture', async (label, picture) => {
    const userId = await loginWithPicture(`pic-fail-${label.replace(/\W/g, '')}`, picture);
    const userStub = env.USER.get(env.USER.idFromString(userId));
    expect((await userStub.getProfile()).picture ?? null).toBeNull();
    expect(await userStub.hasImage('avatar')).toBe(false);
    const stored = await runInDurableObject(
      userStub,
      async (_i, state) => state.storage.sql.exec('SELECT picture FROM profile').one().picture,
    );
    expect(stored).toBeNull();
    const { json, text } = await adminUser(userId);
    expect(json.picture).toBeNull();
    expect(text).not.toContain('attacker.test');
  });

  it('when the picture is copied, the profile still keeps no URL, and the credential keeps none either', async () => {
    const subject = 'pic-ok-url';
    const userId = await loginWithPicture(subject, () => new Response(images.png));
    const userStub = env.USER.get(env.USER.idFromString(userId));
    expect(await userStub.hasImage('avatar')).toBe(true);
    expect((await userStub.getProfile()).picture ?? null).toBeNull();
    const credStub = env.CREDENTIAL.get(env.CREDENTIAL.idFromName('google'));
    expect((await credStub.get(subject)).profile_data.picture).toBeUndefined();
    const raw = await runInDurableObject(credStub, async (_i, state) =>
      String(state.storage.sql.exec('SELECT profile_data FROM credentials WHERE subject_id = ?', subject).one().profile_data),
    );
    expect(raw).not.toContain('attacker.test');
  });

  it("the admin user page gets that user's avatar by their id, not the admin's own", async () => {
    const userId = await loginWithPicture('pic-admin-view', () => new Response(images.png));
    const { id: adminId } = await adminCookie();
    const { json } = await adminUser(userId);
    expect(json.picture).toBe(`/users/api/users/${userId}/avatar`);
    expect(json.picture).not.toContain('me/avatar');
    expect(json.picture).not.toContain(adminId);
  });

  it('a URL stored by an earlier version is never handed out', async () => {
    const subject = 'pic-legacy';
    const userId = await loginWithPicture(subject, () => new Response('nope', { status: 404 }));
    const userStub = env.USER.get(env.USER.idFromString(userId));
    await runInDurableObject(userStub, async (instance, state) => {
      state.storage.sql.exec("UPDATE profile SET picture = 'https://pics.attacker.test/old' WHERE id = 1");
      // What the object does when it starts.
      (instance as unknown as { forgetStoredPictureUrl(): void }).forgetStoredPictureUrl();
      expect(state.storage.sql.exec('SELECT picture FROM profile').one().picture).toBeNull();
      // And even a row that somehow still has one is not read out.
      state.storage.sql.exec("UPDATE profile SET picture = 'https://pics.attacker.test/old' WHERE id = 1");
    });
    expect((await userStub.getProfile()).picture ?? null).toBeNull();
    const credStub = env.CREDENTIAL.get(env.CREDENTIAL.idFromName('google'));
    await runInDurableObject(credStub, async (_i, state) => {
      state.storage.sql.exec(
        'UPDATE credentials SET profile_data = ? WHERE subject_id = ?',
        JSON.stringify({ name: 'Old', picture: 'https://pics.attacker.test/old' }),
        subject,
      );
    });
    expect((await credStub.get(subject)).profile_data).toEqual({ name: 'Old' });
    expect(JSON.stringify(await userStub.listCredentials())).not.toContain('attacker.test');
    const { text } = await adminUser(userId);
    expect(text).not.toContain('attacker.test');
  });

  it('a picture cannot be set through the profile either', async () => {
    const userId = await loginWithPicture('pic-set', () => new Response('nope', { status: 404 }));
    const userStub = env.USER.get(env.USER.idFromString(userId));
    await userStub.updateProfile({ name: 'N', picture: 'https://pics.attacker.test/set' });
    const stored = await runInDurableObject(
      userStub,
      async (_i, state) => state.storage.sql.exec('SELECT picture FROM profile').one().picture,
    );
    expect(stored).toBeNull();
  });
});
