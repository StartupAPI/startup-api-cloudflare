/**
 * Width and height of an image, read from the file's own header without decoding any pixels.
 *
 * A compressed image says how large it will be once decoded, and a small file can declare an enormous
 * canvas (a decompression bomb). Reading the declared size from the header lets us refuse such a file
 * before it is stored, handed to a resizer, or served to a browser that would have to decode it.
 *
 * Every reader is bounded: it looks at a fixed number of header bytes or walks a limited number of
 * segments or boxes, whatever the file claims about itself. A size that can't be read is `null`, and
 * the caller treats that as a refusal wherever the size matters.
 *
 * The readers fail closed. A decoder may be more forgiving than a reader here (skip bytes it does not
 * know, read a size from another place), and a file built on that difference would show us a small
 * size and the decoder a large one. So anything a reader does not fully understand is `null`: an
 * unknown JPEG marker, a walk that ran out of steps, a container whose size comes from somewhere the
 * reader does not look. Never "the best answer so far".
 */

export interface ImageDimensions {
  width: number;
  height: number;
}

export type HeaderFormat = 'jpeg' | 'png' | 'gif' | 'webp' | 'avif' | 'heic' | 'tiff';

/** Most JPEG segments or ISO-BMFF boxes walked before giving up. Real files have a few dozen. */
const MAX_STEPS = 2000;

const ascii = (bytes: Uint8Array, start: number, end: number) => String.fromCharCode(...bytes.subarray(start, end));

function view(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** PNG: the IHDR chunk is always first, at a fixed offset. */
function png(bytes: Uint8Array): ImageDimensions | null {
  if (bytes.length < 24 || ascii(bytes, 12, 16) !== 'IHDR') return null;
  const dv = view(bytes);
  return { width: dv.getUint32(16), height: dv.getUint32(20) };
}

/**
 * GIF: the logical screen size, widened to hold the first frame. Browsers grow the canvas to the first
 * frame when it does not fit the screen the header declares, so a 1x1 screen can hide a huge frame.
 * Later frames are clipped to the canvas. A file with no frame at all has no size.
 */
function gif(bytes: Uint8Array): ImageDimensions | null {
  if (bytes.length < 13) return null;
  const dv = view(bytes);
  const screen = { width: dv.getUint16(6, true), height: dv.getUint16(8, true) };
  const flags = bytes[10];
  // Signature (6), logical screen descriptor (7), then the global colour table when the flag says so.
  let offset = 13 + (flags & 0x80 ? 3 * (1 << ((flags & 0x07) + 1)) : 0);
  for (let step = 0; step < MAX_STEPS && offset < bytes.length; step++) {
    const block = bytes[offset];
    if (block === 0x2c) {
      // Image descriptor: left, top, width, height.
      if (offset + 9 > bytes.length) return null;
      const right = dv.getUint16(offset + 1, true) + dv.getUint16(offset + 5, true);
      const bottom = dv.getUint16(offset + 3, true) + dv.getUint16(offset + 7, true);
      if (right === 0 || bottom === 0) return null;
      return { width: Math.max(screen.width, right), height: Math.max(screen.height, bottom) };
    }
    // Before the first frame only extensions may come: a label, then sub-blocks up to an empty one.
    if (block !== 0x21) return null;
    offset += 2;
    while (step++ < MAX_STEPS) {
      if (offset >= bytes.length) return null;
      const length = bytes[offset];
      offset += 1 + length;
      if (length === 0) break;
    }
  }
  return null;
}

/** JPEG: walk the segments to the first start-of-frame marker (SOF0 to SOF15, except DHT, JPG and DAC). */
function jpeg(bytes: Uint8Array): ImageDimensions | null {
  const dv = view(bytes);
  let offset = 2;
  for (let step = 0; step < MAX_STEPS && offset + 4 <= bytes.length; step++) {
    if (bytes[offset] !== 0xff) return null;
    const marker = bytes[offset + 1];
    // Fill bytes before a marker, and markers that stand alone (no length).
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      offset += 2;
      continue;
    }
    // End of image or start of scan: no frame header came before the pixel data.
    if (marker === 0xd9 || marker === 0xda) return null;
    // Not a segment at all (FF 00 is a stuffed byte, 02 to BF are reserved). libjpeg skips these and
    // keeps looking for a marker, so reading a length here would send us somewhere it never goes.
    if (marker < 0xc0) return null;
    const length = dv.getUint16(offset + 2);
    if (length < 2) return null;
    const isFrame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isFrame) {
      if (offset + 9 > bytes.length) return null;
      return { height: dv.getUint16(offset + 5), width: dv.getUint16(offset + 7) };
    }
    offset += 2 + length;
  }
  return null;
}

/** WebP: the first chunk is VP8X (canvas size), VP8 (lossy) or VP8L (lossless). */
function webp(bytes: Uint8Array): ImageDimensions | null {
  if (bytes.length < 30) return null;
  const dv = view(bytes);
  const chunk = ascii(bytes, 12, 16);
  if (chunk === 'VP8X') {
    const width = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
    const height = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
    return { width, height };
  }
  if (chunk === 'VP8 ') {
    // Frame tag (3 bytes), start code 9d 01 2a, then 14-bit width and height.
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return null;
    return { width: dv.getUint16(26, true) & 0x3fff, height: dv.getUint16(28, true) & 0x3fff };
  }
  if (chunk === 'VP8L') {
    if (bytes[20] !== 0x2f) return null;
    const bits = dv.getUint32(21, true);
    return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >>> 14) & 0x3fff) };
  }
  return null;
}

/**
 * ISO-BMFF containers whose children are boxes, with the bytes between the box header and the first
 * child: `meta` and `iinf` are full boxes (version and flags), and `iinf` has an entry count after.
 */
const CONTAINERS: Record<string, (version: number) => number> = {
  meta: () => 4,
  iprp: () => 0,
  ipco: () => 0,
  iinf: (version) => (version === 0 ? 6 : 8),
};

/** Items whose size is worked out from other items (a grid of tiles, an overlay), not stated in an `ispe` we can trust. */
const DERIVED_ITEMS = new Set(['grid', 'iovl']);

/**
 * AVIF and HEIC: the largest `ispe` (image spatial extents) property in `meta` → `iprp` → `ipco`.
 * A file can carry several (the image, a thumbnail); the largest is what a decoder may have to
 * allocate.
 *
 * Null, not a guess, for everything this does not cover: a file with more boxes than the walk allows
 * (the real size could be in the part not reached), a damaged box, an image sequence (`moov`: the
 * size is in the track), and an image put together from tiles or layers (its size is in the item's
 * own data).
 */
function isoBmff(bytes: Uint8Array): ImageDimensions | null {
  const dv = view(bytes);
  let best: ImageDimensions | null = null;
  let steps = 0;
  let unreadable = false;
  const walk = (start: number, end: number, depth: number): void => {
    let offset = start;
    while (offset + 8 <= end && !unreadable) {
      if (steps++ >= MAX_STEPS) {
        unreadable = true;
        return;
      }
      let size = dv.getUint32(offset);
      const type = ascii(bytes, offset + 4, offset + 8);
      let header = 8;
      if (size === 1) {
        // 64-bit size: anything that doesn't fit in the file is cut off at its end below.
        if (offset + 16 > end) {
          unreadable = true;
          return;
        }
        const high = dv.getUint32(offset + 8);
        size = high > 0 ? Number.MAX_SAFE_INTEGER : dv.getUint32(offset + 12);
        header = 16;
      } else if (size === 0) {
        size = end - offset;
      }
      if (size < header) {
        unreadable = true;
        return;
      }
      const boxEnd = Math.min(offset + size, end);
      if (type === 'ispe') {
        if (offset + header + 12 > boxEnd) {
          unreadable = true;
          return;
        }
        const width = dv.getUint32(offset + header + 4);
        const height = dv.getUint32(offset + header + 8);
        if (!best || width * height > best.width * best.height) best = { width, height };
      } else if (type === 'moov') {
        unreadable = true;
      } else if (type === 'infe') {
        // Item info entry, version 2 or 3: version and flags, item id (2 or 4 bytes), protection
        // index (2), then the four-character item type.
        const version = bytes[offset + header];
        const at = offset + header + 4 + (version === 2 ? 2 : 4) + 2;
        if (version < 2 || at + 4 > boxEnd || DERIVED_ITEMS.has(ascii(bytes, at, at + 4))) unreadable = true;
      } else if (type in CONTAINERS) {
        // Deeper than any real file nests them: not something to half-read.
        if (depth >= 4 || offset + header + 1 > boxEnd) unreadable = true;
        else walk(offset + header + CONTAINERS[type](bytes[offset + header]), boxEnd, depth + 1);
      }
      offset = boxEnd;
    }
  };
  walk(0, bytes.length, 0);
  return unreadable ? null : best;
}

/**
 * The declared size of an image of the given format, or null when it can't be read (a damaged or
 * unusual header, or TIFF, whose size is not at a fixed place).
 */
export function readImageDimensions(bytes: Uint8Array, format: HeaderFormat): ImageDimensions | null {
  let size: ImageDimensions | null = null;
  try {
    if (format === 'png') size = png(bytes);
    else if (format === 'gif') size = gif(bytes);
    else if (format === 'jpeg') size = jpeg(bytes);
    else if (format === 'webp') size = webp(bytes);
    else if (format === 'avif' || format === 'heic') size = isoBmff(bytes);
  } catch {
    // A read past the end of a cut-off file.
    return null;
  }
  if (!size || !Number.isInteger(size.width) || !Number.isInteger(size.height) || size.width <= 0 || size.height <= 0) return null;
  return size;
}
