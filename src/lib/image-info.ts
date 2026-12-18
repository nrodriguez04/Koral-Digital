export type ImageType = 'image/png' | 'image/jpeg' | 'image/webp';
export type ImageInfo = { type: ImageType; width: number; height: number };

const ascii = (b: Uint8Array, from: number, to: number) => String.fromCharCode(...b.subarray(from, to));

/**
 * The type and size an image's own bytes declare, or null when it is not a PNG, JPEG or WebP.
 * Names and content-type headers are never trusted, because covers are served to the public.
 */
export function readImageInfo(b: Uint8Array): ImageInfo | null {
  if (b.length < 30) return null;
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const sized = (type: ImageType, width: number, height: number) =>
    width > 0 && height > 0 ? { type, width, height } : null;

  if (v.getUint32(0) === 0x89504e47 && v.getUint32(4) === 0x0d0a1a0a && ascii(b, 12, 16) === 'IHDR')
    return sized('image/png', v.getUint32(16), v.getUint32(20));

  if (ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 12) === 'WEBP') {
    const kind = ascii(b, 12, 16);
    const u24 = (at: number) => v.getUint16(at, true) + (b[at + 2]! << 16);
    if (kind === 'VP8X') return sized('image/webp', u24(24) + 1, u24(27) + 1);
    if (kind === 'VP8 ')
      return sized('image/webp', v.getUint16(26, true) & 0x3fff, v.getUint16(28, true) & 0x3fff);
    if (kind === 'VP8L') {
      const bits = v.getUint32(21, true);
      return sized('image/webp', (bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
    }
    return null;
  }

  if (b[0] === 0xff && b[1] === 0xd8) {
    let at = 2;
    while (at + 9 < b.length) {
      if (b[at] !== 0xff) return null;
      const marker = b[at + 1]!;
      if (marker === 0xff) {
        at += 1;
        continue;
      }
      // The frame header (SOF) carries the size. C4, C8 and CC share its range but are other things.
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker))
        return sized('image/jpeg', v.getUint16(at + 7), v.getUint16(at + 5));
      at += 2 + v.getUint16(at + 2);
    }
  }
  return null;
}
