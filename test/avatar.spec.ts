import { env, SELF, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { createStartupAPI } from '../src/createStartupAPI';
import { CookieManager } from '../src/CookieManager';
import {
  AVATAR_MAX_UPLOAD_BYTES,
  AVATAR_PASSTHROUGH_MAX_BYTES,
  AVATAR_SIZE,
  AvatarError,
  processAvatar,
  sniffImageFormat,
} from '../src/images/avatar';
import { images } from './fixtures/images';
import { cookieValue, startRequest, stateCookieName } from './helpers/authFlow';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

const ascii = (b: Uint8Array, s: number, e: number) => String.fromCharCode(...b.subarray(s, e));

/** Width/height from an AVIF's `ispe` property box (the local Images simulator can't decode AVIF). */
function avifSize(bytes: Uint8Array): { width: number; height: number } {
  for (let i = 0; i + 16 <= bytes.length; i++) {
    if (ascii(bytes, i, i + 4) === 'ispe') {
      const dv = new DataView(bytes.buffer, bytes.byteOffset + i + 8);
      return { width: dv.getUint32(0), height: dv.getUint32(4) };
    }
  }
  throw new Error('no ispe box');
}

/** An AVIF-branded buffer of the given size (real header, zero padding). */
function fakeAvif(size: number): Uint8Array {
  const b = new Uint8Array(size);
  b.set(images.smallAvif.subarray(0, 32));
  return b;
}

async function expectAvatarError(p: Promise<unknown>, status: number) {
  const err = await p.catch((e) => e);
  expect(err).toBeInstanceOf(AvatarError);
  expect((err as AvatarError).status).toBe(status);
}

async function signedInUser(): Promise<{ id: string; cookie: string }> {
  const id = env.USER.newUniqueId();
  const stub = env.USER.get(id);
  await stub.updateProfile({ name: 'Avatar Tester' });
  const { sessionId } = await stub.createSession({ provider: 'google' });
  const cookie = await new CookieManager('dev-secret').encrypt(`${sessionId}:${id.toString()}`);
  return { id: id.toString(), cookie: `__Host-session_id=${cookie}` };
}

describe('sniffImageFormat', () => {
  it('identifies formats from their bytes', () => {
    expect(sniffImageFormat(images.jpeg)).toBe('jpeg');
    expect(sniffImageFormat(images.png)).toBe('png');
    expect(sniffImageFormat(images.gif)).toBe('gif');
    expect(sniffImageFormat(images.webp)).toBe('webp');
    expect(sniffImageFormat(images.avif)).toBe('avif');
    expect(sniffImageFormat(images.tiff)).toBe('tiff');
  });

  it('rejects SVG, HTML and anything else', () => {
    expect(sniffImageFormat(images.svg)).toBeNull();
    expect(sniffImageFormat(new TextEncoder().encode('<html><script>alert(1)</script></html>'))).toBeNull();
    expect(sniffImageFormat(new Uint8Array(64))).toBeNull();
  });
});

describe('processAvatar', () => {
  it.each(['jpeg', 'png', 'webp', 'gif'] as const)('converts %s to a square AVIF of AVATAR_SIZE', async (format) => {
    const out = await processAvatar(env, images[format]);
    expect(out.contentType).toBe('image/avif');
    const bytes = new Uint8Array(out.bytes);
    expect(sniffImageFormat(bytes)).toBe('avif');
    expect(avifSize(bytes)).toEqual({ width: AVATAR_SIZE, height: AVATAR_SIZE });
    expect(bytes.byteLength).toBeLessThan(images[format].byteLength);
  });

  it('rejects SVG and unknown data regardless of what the client claims', async () => {
    await expectAvatarError(processAvatar(env, images.svg), 415);
    await expectAvatarError(processAvatar(env, new TextEncoder().encode('<!doctype html><script>x</script>')), 415);
  });

  it('rejects uploads over the size limit', async () => {
    const big = new Uint8Array(AVATAR_MAX_UPLOAD_BYTES + 1);
    big.set(images.jpeg.subarray(0, 16));
    await expectAvatarError(processAvatar(env, big), 413);
  });

  it('rejects images with too many pixels (decompression bombs)', async () => {
    const IMAGES = { ...env.IMAGES, info: async () => ({ format: 'image/png', fileSize: 1, width: 20000, height: 20000 }) };
    await expectAvatarError(processAvatar({ IMAGES: IMAGES as unknown as ImagesBinding }, images.png), 413);
  });

  it('stores a small AVIF unchanged when the Images binding cannot read AVIF (non-Enterprise plans)', async () => {
    const out = await processAvatar(env, images.smallAvif);
    expect(out.contentType).toBe('image/avif');
    expect(new Uint8Array(out.bytes)).toEqual(images.smallAvif);
  });

  it('refuses an AVIF it cannot resize when it is over the pass-through limit', async () => {
    await expectAvatarError(processAvatar(env, fakeAvif(AVATAR_PASSTHROUGH_MAX_BYTES + 1)), 413);
  });

  it('without an Images binding, stores browser-displayable images as-is and refuses the rest', async () => {
    const out = await processAvatar({}, images.png);
    expect(out.contentType).toBe('image/png');
    expect(new Uint8Array(out.bytes)).toEqual(images.png);
    await expectAvatarError(processAvatar({}, images.tiff), 415);
  });
});

describe('avatar endpoints', () => {
  it('converts an upload to AVIF and serves it with nosniff and a sandboxing CSP', async () => {
    const { cookie } = await signedInUser();
    const put = await SELF.fetch('http://example.com/users/me/avatar', {
      method: 'PUT',
      headers: { Cookie: cookie, 'Content-Type': 'image/jpeg' },
      body: images.jpeg,
    });
    expect(put.status).toBe(200);

    const get = await SELF.fetch('http://example.com/users/me/avatar', { headers: { Cookie: cookie } });
    expect(get.headers.get('Content-Type')).toBe('image/avif');
    expect(get.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(get.headers.get('Content-Security-Policy')).toContain('sandbox');
    expect(sniffImageFormat(new Uint8Array(await get.arrayBuffer()))).toBe('avif');
  });

  it('refuses an SVG upload even when it is labelled image/svg+xml', async () => {
    const { id, cookie } = await signedInUser();
    const put = await SELF.fetch('http://example.com/users/me/avatar', {
      method: 'PUT',
      headers: { Cookie: cookie, 'Content-Type': 'image/svg+xml' },
      body: images.svg,
    });
    expect(put.status).toBe(415);
    expect(await env.USER.get(env.USER.idFromString(id)).getImage('avatar')).toBeNull();
  });

  it('refuses a declared body over the limit without reading it', async () => {
    const { cookie } = await signedInUser();
    const put = await SELF.fetch('http://example.com/users/me/avatar', {
      method: 'PUT',
      headers: { Cookie: cookie, 'Content-Type': 'image/jpeg', 'Content-Length': String(AVATAR_MAX_UPLOAD_BYTES + 1) },
      body: images.jpeg,
    });
    expect(put.status).toBe(413);
  });

  it('serves an SVG stored before this change as an inert download', async () => {
    const { id } = await signedInUser();
    await env.USER.get(env.USER.idFromString(id)).storeImage('avatar', images.svg.slice().buffer, 'image/svg+xml');

    const res = await SELF.fetch(`http://example.com/users/api/users/${id}/avatar`);
    expect(res.headers.get('Content-Type')).toBe('application/octet-stream');
    expect(res.headers.get('Content-Disposition')).toBe('attachment');
    expect(res.headers.get('Content-Security-Policy')).toContain('sandbox');
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
  });

  it('converts account avatars the same way', async () => {
    const { id, cookie } = await signedInUser();
    const accountId = env.ACCOUNT.newUniqueId();
    await env.ACCOUNT.get(accountId).addMember(id, 1);

    const put = await SELF.fetch(`http://example.com/users/api/me/accounts/${accountId.toString()}/avatar`, {
      method: 'PUT',
      headers: { Cookie: cookie, 'Content-Type': 'image/png' },
      body: images.png,
    });
    expect(put.status).toBe(200);
    const stored = await env.ACCOUNT.get(accountId).getImage('avatar');
    expect(stored?.mime_type).toBe('image/avif');

    const svg = await SELF.fetch(`http://example.com/users/api/me/accounts/${accountId.toString()}/avatar`, {
      method: 'PUT',
      headers: { Cookie: cookie, 'Content-Type': 'image/svg+xml' },
      body: images.svg,
    });
    expect(svg.status).toBe(415);
  });
});

describe('avatar fetched from the login provider', () => {
  /** Complete a Google login whose profile picture is served by `picture`. Returns the new user's avatar. */
  async function loginWithPicture(subject: string, picture: () => Response) {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : (input as Request).url;
      if (url === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: `access-${subject}`, expires_in: 3600 });
      if (url === 'https://www.googleapis.com/oauth2/v2/userinfo') {
        return Response.json({ id: subject, email: `${subject}@example.com`, name: subject, picture: 'https://pics.test/me' });
      }
      if (url === 'https://pics.test/me') return picture();
      throw new Error(`Unexpected fetch in test: ${url}`);
    }) as typeof fetch;

    const api = createStartupAPI();
    const run = async (req: Request) => {
      const ctx = createExecutionContext();
      const res = await api.fetch(req, env, ctx);
      await waitOnExecutionContext(ctx);
      return res;
    };
    const start = await run(startRequest('http://example.com/users/auth/google'));
    const state = new URL(start.headers.get('Location')!).searchParams.get('state') ?? '';
    const stateCookie = cookieValue(start, stateCookieName('google'));
    const cb = await run(
      new Request(`http://example.com/users/auth/google/callback?code=c&state=${state}`, {
        headers: stateCookie ? { Cookie: `${stateCookieName('google')}=${stateCookie}` } : {},
        redirect: 'manual',
      }),
    );
    expect(cb.status).toBe(302);
    const cred = await env.CREDENTIAL.get(env.CREDENTIAL.idFromName('google')).get(subject);
    return env.USER.get(env.USER.idFromString(cred.user_id)).getImage('avatar');
  }

  it('ignores the provider Content-Type and converts a real image', async () => {
    const image = await loginWithPicture('pic-ok', () => new Response(images.png, { headers: { 'Content-Type': 'text/html' } }));
    expect(image?.mime_type).toBe('image/avif');
  });

  it('stores nothing when the "picture" is HTML', async () => {
    const image = await loginWithPicture(
      'pic-html',
      () => new Response('<html><script>alert(document.cookie)</script></html>', { headers: { 'Content-Type': 'image/png' } }),
    );
    expect(image).toBeNull();
  });
});
