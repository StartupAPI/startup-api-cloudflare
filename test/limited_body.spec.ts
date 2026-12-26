import { describe, it, expect } from 'vitest';
import { BodyTooLargeError, readJsonLimited, readTextLimited, readTextPreview } from '../src/limitedBody';

function streamed(parts: string[]): { res: Response; cancelled: () => boolean } {
  let cancelled = false;
  let i = 0;
  const body = new ReadableStream({
    pull(controller) {
      if (i < parts.length) controller.enqueue(new TextEncoder().encode(parts[i++]));
      else controller.close();
    },
    cancel() {
      cancelled = true;
    },
  });
  return { res: new Response(body), cancelled: () => cancelled };
}

describe('limitedBody', () => {
  it('reads a body within the limit', async () => {
    expect(await readJsonLimited(Response.json({ a: 1 }), 100)).toEqual({ a: 1 });
    expect(await readTextLimited(new Response('exactly10!'), 10)).toBe('exactly10!');
    expect(await readTextLimited(new Response(null), 10)).toBe('');
  });

  it('refuses a body whose Content-Length is over the limit, without reading it', async () => {
    const res = new Response('x'.repeat(50), { headers: { 'Content-Length': '50' } });
    await expect(readTextLimited(res, 10)).rejects.toBeInstanceOf(BodyTooLargeError);
  });

  it('stops reading a streamed body once it passes the limit', async () => {
    const { res, cancelled } = streamed(['12345', '67890', 'abcde', 'never read']);
    await expect(readTextLimited(res, 12)).rejects.toBeInstanceOf(BodyTooLargeError);
    expect(cancelled()).toBe(true);
  });

  it('cuts an error preview short instead of failing', async () => {
    expect(await readTextPreview(new Response('short'), 10)).toBe('short');
    const { res, cancelled } = streamed(['12345', '67890', 'abcde']);
    expect(await readTextPreview(res, 12)).toBe('1234567890ab…');
    expect(cancelled()).toBe(true);
  });
});
