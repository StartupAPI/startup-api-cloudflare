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

/** GIF: the logical screen size follows the 6-byte signature. Frames are drawn inside it. */
function gif(bytes: Uint8Array): ImageDimensions | null {
  if (bytes.length < 10) return null;
  const dv = view(bytes);
  return { width: dv.getUint16(6, true), height: dv.getUint16(8, true) };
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

/** ISO-BMFF containers whose children are boxes; `meta` is a full box (4 more header bytes). */
const CONTAINERS: Record<string, number> = { meta: 4, iprp: 0, ipco: 0 };

/**
 * AVIF and HEIC: the largest `ispe` (image spatial extents) property in `meta` → `iprp` → `ipco`.
 * A file can carry several (the image, its tiles, a thumbnail); the largest is what a decoder may
 * have to allocate.
 */
function isoBmff(bytes: Uint8Array): ImageDimensions | null {
  const dv = view(bytes);
  let best: ImageDimensions | null = null;
  let steps = 0;
  const walk = (start: number, end: number, depth: number): void => {
    let offset = start;
    while (offset + 8 <= end && steps++ < MAX_STEPS) {
      let size = dv.getUint32(offset);
      const type = ascii(bytes, offset + 4, offset + 8);
      let header = 8;
      if (size === 1) {
        // 64-bit size: anything that doesn't fit in the file is cut off at its end below.
        if (offset + 16 > end) return;
        const high = dv.getUint32(offset + 8);
        size = high > 0 ? Number.MAX_SAFE_INTEGER : dv.getUint32(offset + 12);
        header = 16;
      } else if (size === 0) {
        size = end - offset;
      }
      if (size < header) return;
      const boxEnd = Math.min(offset + size, end);
      if (type === 'ispe' && offset + header + 12 <= boxEnd) {
        const width = dv.getUint32(offset + header + 4);
        const height = dv.getUint32(offset + header + 8);
        if (!best || width * height > best.width * best.height) best = { width, height };
      } else if (type in CONTAINERS && depth < 4) {
        walk(offset + header + CONTAINERS[type], boxEnd, depth + 1);
      }
      offset = boxEnd;
    }
  };
  walk(0, bytes.length, 0);
  return best;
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
