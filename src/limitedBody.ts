/**
 * Read a request or response body without buffering more than a set number of bytes. `.json()`,
 * `.text()`, `.formData()` and `.blob()` read a body of any size into memory first, so `src/` never
 * calls them (a lint rule in `eslint.config.mjs` enforces it): read every body with these functions,
 * whether it comes from a visitor, a webhook, a server we don't control or our own assets.
 */

/** Anything with a body: a Request or a Response. */
type HasBody = Pick<Response, 'headers' | 'body'>;

/** Largest JSON body a visitor may send to the API. The real ones are a few hundred bytes. */
export const MAX_API_BODY_BYTES = 64 * 1024;

/** Largest page template read from our own assets for server-side rendering. */
export const MAX_ASSET_PAGE_BYTES = 4 * 1024 * 1024;

export class BodyTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`Body is larger than ${maxBytes} bytes`);
    this.name = 'BodyTooLargeError';
  }
}

/** Read up to `maxBytes`. With `truncate`, stop there and return what was read; otherwise throw. */
async function readBytes(res: HasBody, maxBytes: number, truncate: boolean): Promise<{ bytes: Uint8Array; cut: boolean }> {
  const declared = Number(res.headers.get('Content-Length'));
  if (!truncate && Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel();
    throw new BodyTooLargeError(maxBytes);
  }
  if (!res.body) return { bytes: new Uint8Array(0), cut: false };

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let cut = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (total + value.byteLength > maxBytes) {
      await reader.cancel();
      if (!truncate) throw new BodyTooLargeError(maxBytes);
      chunks.push(value.subarray(0, maxBytes - total));
      total = maxBytes;
      cut = true;
      break;
    }
    chunks.push(value);
    total += value.byteLength;
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes, cut };
}

/** The body as text, or a {@link BodyTooLargeError} when it is larger than `maxBytes`. */
export async function readTextLimited(res: HasBody, maxBytes: number): Promise<string> {
  return new TextDecoder().decode((await readBytes(res, maxBytes, false)).bytes);
}

/** The body parsed as JSON, or a {@link BodyTooLargeError} when it is larger than `maxBytes`. */
export async function readJsonLimited<T = unknown>(res: HasBody, maxBytes: number): Promise<T> {
  return JSON.parse(await readTextLimited(res, maxBytes)) as T;
}

/** At most the first `maxBytes` of the body as text, for error messages; never throws for size. */
export async function readTextPreview(res: HasBody, maxBytes = 1024): Promise<string> {
  const { bytes, cut } = await readBytes(res, maxBytes, true);
  return new TextDecoder().decode(bytes) + (cut ? '…' : '');
}
