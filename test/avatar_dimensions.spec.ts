import { env } from 'cloudflare:test';
import { describe, it, expect } from 'vitest';
import { AVATAR_MAX_UPLOAD_BYTES, AVATAR_PASSTHROUGH_MAX_EDGE, AvatarError, processAvatar, sniffImageFormat } from '../src/images/avatar';
import { readImageDimensions } from '../src/images/dimensions';
import { images } from './fixtures/images';

type Format = 'jpeg' | 'png' | 'gif' | 'webp' | 'avif';
const FORMATS: Format[] = ['jpeg', 'png', 'gif', 'webp', 'avif'];

const ascii = (b: Uint8Array, s: number, e: number) => String.fromCharCode(...b.subarray(s, e));
const find = (b: Uint8Array, tag: string) => {
  for (let i = 0; i + tag.length <= b.length; i++) if (ascii(b, i, i + tag.length) === tag) return i;
  throw new Error(`no ${tag}`);
};

/** A copy of a real image whose header declares another size. The pixel data is untouched. */
function declare(format: Format, width: number, height: number): Uint8Array {
  const b = images[format].slice();
  const dv = new DataView(b.buffer);
  if (format === 'png') {
    dv.setUint32(16, width);
    dv.setUint32(20, height);
  } else if (format === 'gif') {
    dv.setUint16(6, width, true);
    dv.setUint16(8, height, true);
  } else if (format === 'jpeg') {
    let o = 2;
    while (!(b[o] === 0xff && b[o + 1] >= 0xc0 && b[o + 1] <= 0xc2)) o += 2 + dv.getUint16(o + 2);
    dv.setUint16(o + 5, height);
    dv.setUint16(o + 7, width);
  } else if (format === 'webp') {
    const chunk = ascii(b, 12, 16);
    if (chunk === 'VP8X') {
      const put = (at: number, v: number) => b.set([(v - 1) & 0xff, ((v - 1) >> 8) & 0xff, ((v - 1) >> 16) & 0xff], at);
      put(24, width);
      put(27, height);
    } else if (chunk === 'VP8 ') {
      dv.setUint16(26, width, true);
      dv.setUint16(28, height, true);
    } else {
      dv.setUint32(21, ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14) | (dv.getUint32(21, true) & 0xf0000000), true);
    }
  } else {
    const o = find(b, 'ispe');
    dv.setUint32(o + 8, width);
    dv.setUint32(o + 12, height);
  }
  return b;
}

async function refusal(p: Promise<unknown>): Promise<number | null> {
  const err = await p.then(
    () => null,
    (e) => e,
  );
  if (err === null) return null;
  expect(err).toBeInstanceOf(AvatarError);
  return (err as AvatarError).status;
}

/** An Images binding that fails the test if the image reaches it. */
const UNTOUCHED = {
  IMAGES: {
    info: async () => {
      throw new Error('the image reached the Images binding');
    },
    input: () => {
      throw new Error('the image reached the Images binding');
    },
  } as unknown as ImagesBinding,
};

describe('readImageDimensions', () => {
  it.each(FORMATS)('reads the size of a real %s', (format) => {
    expect(readImageDimensions(images[format], format)).toEqual({ width: 800, height: 600 });
  });

  it.each(FORMATS)('reads what a %s header declares, not what the file holds', (format) => {
    // WebP lossy and lossless hold 14 bits per side; the others far more.
    const side = format === 'webp' ? 16000 : 60000;
    expect(readImageDimensions(declare(format, side, side), format)).toEqual({ width: side, height: side });
  });

  it.each(FORMATS)('gives null for a %s cut off inside its header', (format) => {
    // A GIF's whole header is 10 bytes.
    for (const length of format === 'gif' ? [0, 4, 9] : [0, 4, 12, 20]) {
      expect(readImageDimensions(images[format].subarray(0, length), format)).toBeNull();
    }
  });

  it.each(FORMATS)('gives null for a %s that declares a zero side', (format) => {
    if (format === 'webp') return; // its sides are stored minus one, so zero can't be written
    expect(readImageDimensions(declare(format, 0, 600), format)).toBeNull();
  });

  it('gives null for TIFF, whose size is not at a fixed place', () => {
    expect(readImageDimensions(images.tiff, 'tiff')).toBeNull();
  });

  it('JPEG: stops at a segment with an impossible length, and at the pixel data', () => {
    const zero = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x00, 0xff, 0xc0, 0, 17, 8, 0xff, 0xff, 0xff, 0xff, 3]);
    expect(readImageDimensions(zero, 'jpeg')).toBeNull();
    const scanFirst = new Uint8Array([0xff, 0xd8, 0xff, 0xda, 0x00, 0x08, 0, 0, 0, 0, 0, 0, 0xff, 0xc0, 0, 17, 8, 1, 0, 1, 0]);
    expect(readImageDimensions(scanFirst, 'jpeg')).toBeNull();
  });

  it('JPEG: walks a bounded number of segments, however many the file has', () => {
    // 10 MB of 4-byte segments and no frame header.
    const b = new Uint8Array(AVATAR_MAX_UPLOAD_BYTES);
    b.set([0xff, 0xd8]);
    for (let o = 2; o + 4 <= b.length; o += 4) b.set([0xff, 0xe1, 0x00, 0x02], o);
    const started = Date.now();
    expect(readImageDimensions(b, 'jpeg')).toBeNull();
    expect(Date.now() - started).toBeLessThan(200);
  });

  it('ISO-BMFF: takes the largest ispe, so a small one cannot hide a large one', () => {
    const u32 = (v: number) => [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
    const box = (type: string, payload: number[]) => [...u32(8 + payload.length), ...[...type].map((c) => c.charCodeAt(0)), ...payload];
    const ispe = (w: number, h: number) => box('ispe', [...u32(0), ...u32(w), ...u32(h)]);
    const file = (...props: number[][]) =>
      new Uint8Array([
        ...box('ftyp', [0x61, 0x76, 0x69, 0x66, 0, 0, 0, 0]),
        ...box('meta', [...u32(0), ...box('iprp', box('ipco', props.flat()))]),
      ]);
    expect(readImageDimensions(file(ispe(64, 64)), 'avif')).toEqual({ width: 64, height: 64 });
    expect(readImageDimensions(file(ispe(64, 64), ispe(50000, 50000)), 'avif')).toEqual({ width: 50000, height: 50000 });
    expect(readImageDimensions(file(ispe(50000, 50000), ispe(64, 64)), 'avif')).toEqual({ width: 50000, height: 50000 });
  });

  it('ISO-BMFF: boxes with size 0, a 64-bit size, a size under the header, or past the end do not loop or throw', () => {
    const box = (size: number, type: string, extra: number[] = []) => {
      const b = new Uint8Array(8 + extra.length);
      new DataView(b.buffer).setUint32(0, size);
      b.set(
        [...type].map((c) => c.charCodeAt(0)),
        4,
      );
      b.set(extra, 8);
      return b;
    };
    const join = (...parts: Uint8Array[]) => {
      const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
      let o = 0;
      for (const p of parts) {
        out.set(p, o);
        o += p.length;
      }
      return out;
    };
    const ftyp = box(16, 'ftyp', [0x61, 0x76, 0x69, 0x66, 0, 0, 0, 0]);
    for (const bad of [box(0, 'meta'), box(1, 'meta'), box(4, 'meta'), box(0xffffffff, 'meta'), box(1, 'meta', new Array(8).fill(0xff))]) {
      expect(readImageDimensions(join(ftyp, bad), 'avif')).toBeNull();
    }
    // 10 MB of empty boxes.
    const many = new Uint8Array(AVATAR_MAX_UPLOAD_BYTES);
    for (let o = 0; o + 8 <= many.length; o += 8) many.set(box(8, 'free'), o);
    const started = Date.now();
    expect(readImageDimensions(many, 'avif')).toBeNull();
    expect(Date.now() - started).toBeLessThan(200);
    // Containers nested without end.
    const nested = new Uint8Array(4096);
    for (let o = 0; o + 8 <= nested.length; o += 8) nested.set(box(nested.length - o, 'iprp'), o);
    expect(readImageDimensions(nested, 'avif')).toBeNull();
  });
});

describe('sniffImageFormat: the ftyp box', () => {
  it('reads no brand past a real box, whatever length the box declares', () => {
    const b = new Uint8Array(AVATAR_MAX_UPLOAD_BYTES);
    new DataView(b.buffer).setUint32(0, 0xffffffff);
    b.set([0x66, 0x74, 0x79, 0x70, 0x78, 0x78, 0x78, 0x78], 4);
    // An `avif` brand far into the file is not a brand of this box.
    b.set([0x61, 0x76, 0x69, 0x66], 4096);
    const started = Date.now();
    expect(sniffImageFormat(b)).toBeNull();
    expect(Date.now() - started).toBeLessThan(100);
  });

  it('still reads the major brand and the compatible brands, not the minor version', () => {
    const b = new Uint8Array(32);
    new DataView(b.buffer).setUint32(0, 24);
    b.set([0x66, 0x74, 0x79, 0x70, 0x6d, 0x69, 0x66, 0x31, 0x61, 0x76, 0x69, 0x66, 0x6d, 0x69, 0x61, 0x66, 0x61, 0x76, 0x69, 0x66], 4);
    expect(sniffImageFormat(b)).toBe('avif');
    const minorOnly = new Uint8Array(32);
    new DataView(minorOnly.buffer).setUint32(0, 16);
    minorOnly.set([0x66, 0x74, 0x79, 0x70, 0x78, 0x78, 0x78, 0x78, 0x61, 0x76, 0x69, 0x66], 4);
    expect(sniffImageFormat(minorOnly)).toBeNull();
  });
});

describe('processAvatar: decompression bombs', () => {
  it.each(FORMATS)('without the Images binding, refuses a small %s that declares a huge canvas', async (format) => {
    const side = format === 'webp' ? 16000 : 60000;
    expect(await refusal(processAvatar({}, declare(format, side, side)))).toBe(413);
  });

  it.each(FORMATS)('without the Images binding, refuses a %s with one side over the edge limit', async (format) => {
    expect(await refusal(processAvatar({}, declare(format, AVATAR_PASSTHROUGH_MAX_EDGE + 1, 1)))).toBe(413);
  });

  it.each(FORMATS)('without the Images binding, refuses a %s whose size cannot be read', async (format) => {
    if (format === 'webp') return;
    expect(await refusal(processAvatar({}, declare(format, 0, 0)))).toBe(415);
  });

  it.each(['jpeg', 'png', 'gif', 'webp'] as const)('without the Images binding, still stores an ordinary %s', async (format) => {
    const out = await processAvatar({}, images[format]);
    expect(new Uint8Array(out.bytes)).toEqual(images[format]);
  });

  it.each(['jpeg', 'png', 'gif', 'avif'] as const)('with the Images binding, a %s bomb never reaches the binding', async (format) => {
    expect(await refusal(processAvatar(UNTOUCHED, declare(format, 60000, 60000)))).toBe(413);
  });

  it('an AVIF the binding cannot read is stored only when its declared size is within the limit', async () => {
    // The local Images simulator can't decode AVIF, which is the fallback path.
    expect(await refusal(processAvatar(env, images.smallAvif))).toBeNull();
    const b = images.smallAvif.slice();
    const o = find(b, 'ispe');
    new DataView(b.buffer).setUint32(o + 8, 5000);
    new DataView(b.buffer).setUint32(o + 12, 5000);
    expect(await refusal(processAvatar(env, b))).toBe(413);
  });
});
