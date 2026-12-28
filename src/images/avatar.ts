import { fetchExternal } from '../externalFetch';
import { readImageDimensions } from './dimensions';
/**
 * Avatar image pipeline: every user and account avatar — uploaded or fetched from an OAuth provider —
 * goes through {@link processAvatar} before it is stored, and is served through {@link avatarResponse}.
 *
 * - The source format is identified from the file's own bytes, never from a client- or
 *   provider-supplied Content-Type, and only raster formats are accepted (no SVG, no HTML).
 * - The upload size is capped, and so is the decoded size, against decompression bombs: the width and
 *   height are read from the file's own header (`readImageDimensions`) before anything else is done
 *   with it, with or without the Images binding. A file that is stored unchanged must declare a size we
 *   can read, within the smaller {@link AVATAR_PASSTHROUGH_MAX_PIXELS}, because every browser that
 *   shows it has to decode it.
 * - With the Images binding (`IMAGES`), the image is cropped to a square, resized to the largest size
 *   the UI shows (with headroom for high-density screens) and re-encoded as AVIF. Cloudflare may fall
 *   back to WebP or JPEG when AVIF encoding would be too slow; the real output type is stored.
 * - AVIF *input* needs an Enterprise plan on the Images binding. When the binding cannot read an AVIF
 *   upload, or when no binding is configured, a browser-displayable source is stored unchanged if it
 *   fits {@link AVATAR_PASSTHROUGH_MAX_BYTES} (no client-side or WASM decoding).
 * - Avatars are always served with `nosniff` and a sandboxing CSP, so even a stored file of the wrong
 *   type can never run script on the app's origin.
 */

/** Largest upload accepted (bytes). Big enough for phone photos; the stored avatar is far smaller. */
export const AVATAR_MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

/**
 * Edge of the stored square avatar (px). The largest avatar in the UI is 100 CSS px (profile and
 * account pages), so 256 px stays sharp on screens up to ~2.5x density.
 */
export const AVATAR_SIZE = 256;

/** Largest decoded image accepted (pixels), a guard against decompression bombs. */
export const AVATAR_MAX_PIXELS = 50_000_000;

/**
 * Largest decoded size (pixels) and edge (px) of a file stored as-is. Nothing resizes it, so every
 * visitor's browser decodes the whole canvas: 16 megapixels is a phone photo, and about 64 MB decoded.
 */
export const AVATAR_PASSTHROUGH_MAX_PIXELS = 16 * 1024 * 1024;
export const AVATAR_PASSTHROUGH_MAX_EDGE = 8192;

/** A real `ftyp` box is a few dozen bytes; brands past this are not read. */
const MAX_FTYP_BYTES = 256;

/** Largest file stored as-is when it can't be resized (no Images binding, or AVIF on a non-Enterprise plan). */
export const AVATAR_PASSTHROUGH_MAX_BYTES = 1024 * 1024;

/** Formats we serve back with their own Content-Type: the ones every current browser can display. */
const SERVABLE_TYPES = new Set(['image/avif', 'image/webp', 'image/jpeg', 'image/png', 'image/gif']);

type SourceFormat = 'jpeg' | 'png' | 'gif' | 'webp' | 'avif' | 'heic' | 'tiff';

const MIME: Record<SourceFormat, string> = {
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  heic: 'image/heic',
  tiff: 'image/tiff',
};

/** Accepted source formats, for messages and the file picker's `accept` attribute. */
export const AVATAR_ACCEPTED_TYPES = Object.values(MIME);

/** An avatar the caller can't use, with the HTTP status to answer with. */
export class AvatarError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message);
  }
}

const ascii = (bytes: Uint8Array, start: number, end: number) => String.fromCharCode(...bytes.subarray(start, end));

/** Identify a supported raster format from its magic bytes, or null. */
export function sniffImageFormat(bytes: Uint8Array): SourceFormat | null {
  if (bytes.length < 12) return null;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg';
  if (bytes[0] === 0x89 && ascii(bytes, 1, 4) === 'PNG') return 'png';
  if (ascii(bytes, 0, 4) === 'GIF8') return 'gif';
  if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 12) === 'WEBP') return 'webp';
  if (ascii(bytes, 0, 4) === 'II*\0' || ascii(bytes, 0, 4) === 'MM\0*') return 'tiff';
  // ISO-BMFF (AVIF/HEIC): a `ftyp` box whose major or compatible brands name the format.
  if (ascii(bytes, 4, 8) === 'ftyp') {
    // The box says how long it is; read no further than a real one would be, whatever it says.
    const boxSize = Math.min(new DataView(bytes.buffer, bytes.byteOffset).getUint32(0), bytes.length, MAX_FTYP_BYTES);
    let heic = false;
    for (let i = 8; i + 4 <= boxSize; i = i === 8 ? 16 : i + 4) {
      const brand = ascii(bytes, i, i + 4);
      if (brand === 'avif' || brand === 'avis') return 'avif';
      if (HEIC_BRANDS.has(brand)) heic = true;
    }
    if (heic) return 'heic';
  }
  return null;
}

const HEIC_BRANDS = new Set(['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'mif1', 'msf1']);

const toStream = (bytes: Uint8Array) => new Response(bytes).body!;

function passthrough(bytes: Uint8Array, format: SourceFormat): { bytes: ArrayBuffer; contentType: string } {
  const contentType = MIME[format];
  if (!SERVABLE_TYPES.has(contentType)) {
    throw new AvatarError(`${format.toUpperCase()} images can't be converted here. Please upload a JPEG, PNG, GIF or WebP image.`, 415);
  }
  if (bytes.byteLength > AVATAR_PASSTHROUGH_MAX_BYTES) {
    throw new AvatarError(
      `This ${format.toUpperCase()} image can't be resized here, so it must be under ${AVATAR_PASSTHROUGH_MAX_BYTES / 1024 / 1024} MB. ` +
        'Please upload a smaller image, or a JPEG, PNG or WebP one.',
      413,
    );
  }
  // Stored and served as it is, so its declared size is the size every viewer's browser decodes.
  const size = readImageDimensions(bytes, format);
  if (!size) {
    throw new AvatarError('This image could not be read. Please try a different file.', 415);
  }
  if (
    size.width > AVATAR_PASSTHROUGH_MAX_EDGE ||
    size.height > AVATAR_PASSTHROUGH_MAX_EDGE ||
    size.width * size.height > AVATAR_PASSTHROUGH_MAX_PIXELS
  ) {
    throw new AvatarError('Image dimensions are too large.', 413);
  }
  return { bytes: bytes.slice().buffer, contentType };
}

/**
 * Validate an avatar and turn it into what we store: a square {@link AVATAR_SIZE} AVIF (or Cloudflare's
 * fallback format) when the Images binding is available, otherwise the checked original.
 */
export async function processAvatar(
  env: { IMAGES?: ImagesBinding },
  input: ArrayBuffer | Uint8Array,
): Promise<{ bytes: ArrayBuffer; contentType: string }> {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.byteLength > AVATAR_MAX_UPLOAD_BYTES) {
    throw new AvatarError(`Image too large (max ${AVATAR_MAX_UPLOAD_BYTES / 1024 / 1024} MB)`, 413);
  }
  const format = sniffImageFormat(bytes);
  if (!format) {
    throw new AvatarError('Unsupported image format. Please upload a JPEG, PNG, GIF, WebP, AVIF, HEIC or TIFF image.', 415);
  }

  // The size the file declares, before anything decodes it (the Images binding included).
  const declared = readImageDimensions(bytes, format);
  if (declared && declared.width * declared.height > AVATAR_MAX_PIXELS) {
    throw new AvatarError('Image dimensions are too large.', 413);
  }

  if (!env.IMAGES) return passthrough(bytes, format);

  let info: { width?: number; height?: number };
  try {
    info = (await env.IMAGES.info(toStream(bytes))) as { width?: number; height?: number };
  } catch (e) {
    // AVIF input needs an Enterprise plan; store a small AVIF as-is rather than decode it ourselves.
    if (format === 'avif') return passthrough(bytes, format);
    console.error('[avatar] Images binding could not read the image', e);
    throw new AvatarError('This image could not be read. Please try a different file.', 415);
  }
  if (!info.width || !info.height || info.width * info.height > AVATAR_MAX_PIXELS) {
    throw new AvatarError('Image dimensions are too large.', 413);
  }

  try {
    const result = await env.IMAGES.input(toStream(bytes))
      .transform({ width: AVATAR_SIZE, height: AVATAR_SIZE, fit: 'cover' })
      .output({ format: 'image/avif', anim: false });
    const contentType = result.contentType();
    if (!SERVABLE_TYPES.has(contentType)) throw new Error(`Unexpected output type ${contentType}`);
    return { bytes: await new Response(result.image()).arrayBuffer(), contentType };
  } catch (e) {
    if (format === 'avif') return passthrough(bytes, format);
    console.error('[avatar] Images binding could not convert the image', e);
    throw new AvatarError('This image could not be converted. Please try a different file.', 415);
  }
}

/** Read a request body as an avatar upload, refusing anything over the limit before buffering it. */
export async function readAvatarUpload(request: Request): Promise<ArrayBuffer> {
  const declared = Number(request.headers.get('Content-Length'));
  if (declared > AVATAR_MAX_UPLOAD_BYTES) {
    throw new AvatarError(`Image too large (max ${AVATAR_MAX_UPLOAD_BYTES / 1024 / 1024} MB)`, 413);
  }
  return readCapped(request.body);
}

/** Download a provider-hosted avatar (e.g. at first login), capped at the upload limit. */
export async function fetchAvatar(url: string): Promise<ArrayBuffer | null> {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:') return null;
  const res = await fetchExternal(parsed, { redirect: 'follow' });
  if (!res.ok) {
    await res.body?.cancel();
    return null;
  }
  if (Number(res.headers.get('Content-Length')) > AVATAR_MAX_UPLOAD_BYTES) {
    await res.body?.cancel();
    return null;
  }
  return readCapped(res.body);
}

async function readCapped(body: ReadableStream<Uint8Array> | null): Promise<ArrayBuffer> {
  if (!body) return new ArrayBuffer(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > AVATAR_MAX_UPLOAD_BYTES) {
      await reader.cancel();
      throw new AvatarError(`Image too large (max ${AVATAR_MAX_UPLOAD_BYTES / 1024 / 1024} MB)`, 413);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out.buffer;
}

/**
 * Serve a stored avatar. Only browser-displayable image types keep their Content-Type (anything else,
 * e.g. an SVG stored before this pipeline existed, is sent as an opaque download), and every response
 * carries `nosniff` plus a CSP sandbox so an avatar URL can never execute script on the app's origin.
 */
export function avatarResponse(image: { value: ArrayBuffer; mime_type: string }): Response {
  const servable = SERVABLE_TYPES.has(image.mime_type.split(';')[0].trim().toLowerCase());
  const headers = new Headers({
    'Content-Type': servable ? image.mime_type : 'application/octet-stream',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
  });
  if (!servable) headers.set('Content-Disposition', 'attachment');
  return new Response(image.value, { headers });
}

/** Error response for an {@link AvatarError}; other errors are rethrown. */
export function avatarErrorResponse(e: unknown): Response {
  if (e instanceof AvatarError) return new Response(e.message, { status: e.status });
  throw e;
}
