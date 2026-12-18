import { describe, expect, it } from 'vitest';
import { articleSeeds } from '@/content/articles';
import { readingMinutes, unsupportedFormatting } from '@/lib/article-rules';
import { readImageInfo } from '@/lib/image-info';

const bytes = (length: number, parts: [number, number[] | string][]) => {
  const b = new Uint8Array(length);
  for (const [at, part] of parts)
    b.set(typeof part === 'string' ? [...part].map((c) => c.charCodeAt(0)) : part, at);
  return b;
};

describe('reading an image', () => {
  it('finds the type and size in the bytes', () => {
    const jpeg = bytes(64, [
      [0, [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]], // APP0, 16 bytes long
      [20, [0xff, 0xc4, 0x00, 0x06]], // a Huffman table, which is not the frame header
      [28, [0xff, 0xc2, 0x00, 0x11, 0x08, 0x03, 0x84, 0x06, 0x40]],
    ]);
    expect(readImageInfo(jpeg)).toEqual({ type: 'image/jpeg', width: 1600, height: 900 });
    const webp = (kind: string, rest: [number, number[]][]) =>
      bytes(40, [[0, 'RIFF'], [8, 'WEBP'], [12, kind], ...rest]);
    const size = { type: 'image/webp', width: 1600, height: 900 };
    expect(readImageInfo(webp('VP8X', [[24, [0x3f, 0x06, 0, 0x83, 0x03, 0]]]))).toEqual(size);
    expect(readImageInfo(webp('VP8 ', [[26, [0x40, 0x06, 0x84, 0x03]]]))).toEqual(size);
    expect(readImageInfo(webp('VP8L', [[20, [0x2f, 0x3f, 0xc6, 0xe0, 0x00]]]))).toEqual(size);
  });

  it('refuses anything else, however short or broken', () => {
    expect(readImageInfo(new Uint8Array())).toBeNull();
    expect(readImageInfo(bytes(64, [[0, '<svg xmlns="http://www.w3.org/2000/svg">']]))).toBeNull();
    expect(readImageInfo(bytes(64, [[0, 'GIF89a']]))).toBeNull();
    expect(readImageInfo(bytes(64, [[0, [0xff, 0xd8, 0xff, 0xe0, 0xff, 0xff]]]))).toBeNull();
  });
});

describe('article text', () => {
  it('accepts every article already written for the site', () => {
    for (const a of articleSeeds) expect(unsupportedFormatting(a.body)).toEqual([]);
  });

  it('names what the page cannot show', () => {
    expect(unsupportedFormatting('Text\n\n| a | b |\n\n![x](y)\n\n```\ncode')).toHaveLength(3);
    expect(unsupportedFormatting('Reply in < 5 minutes, or > 1 hour if it rains.')).toEqual([]);
  });

  it('estimates reading time', () => {
    expect(readingMinutes('word')).toBe(1);
    expect(readingMinutes('word '.repeat(1150))).toBe(5);
  });
});
