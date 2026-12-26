/**
 * Read a response body without buffering more than a set number of bytes. Use it for responses from
 * servers we don't control (atproto authorization servers can be run by anyone): `res.json()` and
 * `res.text()` read a body of any size into memory first.
 */

export class BodyTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`Response body is larger than ${maxBytes} bytes`);
    this.name = 'BodyTooLargeError';
  }
}

/** Read up to `maxBytes`. With `truncate`, stop there and return what was read; otherwise throw. */
async function readBytes(res: Response, maxBytes: number, truncate: boolean): Promise<{ bytes: Uint8Array; cut: boolean }> {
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
export async function readTextLimited(res: Response, maxBytes: number): Promise<string> {
  return new TextDecoder().decode((await readBytes(res, maxBytes, false)).bytes);
}

/** The body parsed as JSON, or a {@link BodyTooLargeError} when it is larger than `maxBytes`. */
export async function readJsonLimited<T = unknown>(res: Response, maxBytes: number): Promise<T> {
  return JSON.parse(await readTextLimited(res, maxBytes)) as T;
}

/** At most the first `maxBytes` of the body as text, for error messages; never throws for size. */
export async function readTextPreview(res: Response, maxBytes = 1024): Promise<string> {
  const { bytes, cut } = await readBytes(res, maxBytes, true);
  return new TextDecoder().decode(bytes) + (cut ? '…' : '');
}
