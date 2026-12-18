import 'server-only';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { getCloudflareContext } from '@opennextjs/cloudflare';
import { isCloudflareWorkers, isProduction } from './env';
import { readImageInfo, type ImageInfo, type ImageType } from './image-info';
import { log } from './logger';

/**
 * Cover images for Insights articles. They are public, so they live apart from client files: in
 * the MEDIA bucket (wrangler.jsonc), served by /insights/covers/<file>. Local development and
 * tests keep them on disk. A file is never overwritten, so its address can be cached for good.
 */

const MB = 1024 * 1024;
export const MAX_SOURCE_BYTES = 10 * MB;
/** What may be stored as it came when Cloudflare Images cannot shrink it. */
const MAX_STORED_BYTES = 4 * MB;
const WEB_WIDTH = 1600;
const MIN_WIDTH = 800;

const EXTENSION: Record<ImageType, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};
const TYPE_OF = Object.fromEntries(Object.entries(EXTENSION).map(([t, e]) => [e, t]));
const COVER_FILE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.(jpg|png|webp)$/;

type Bindings = {
  MEDIA?: {
    put(key: string, body: Uint8Array, o: { httpMetadata: { contentType: string } }): Promise<unknown>;
    get(key: string): Promise<{ body: ReadableStream<Uint8Array> } | null>;
  };
  IMAGES?: {
    input(s: ReadableStream<Uint8Array>): {
      transform(o: { width: number; fit: 'scale-down'; background: string }): {
        output(o: { format: 'image/jpeg'; quality: number }): Promise<{ response(): Response }>;
      };
    };
  };
};
const bindings = (): Bindings =>
  isCloudflareWorkers() ? (getCloudflareContext().env as unknown as Bindings) : {};

const localFile = (file: string) => path.join(process.cwd(), '.uploads', 'covers', file);

export const coversReady = () => Boolean(bindings().MEDIA) || (!isCloudflareWorkers() && !isProduction());

export type Cover = { file: string; width: number; height: number };
type Result<T> = { ok: true; value: T } | { ok: false; error: string };
const no = (error: string) => ({ ok: false as const, error });

/** Fetches an image an agent pointed to. Its bytes decide what it is, not its headers. */
export async function downloadImage(address: string): Promise<Result<Uint8Array>> {
  const url = URL.canParse(address) ? new URL(address) : null;
  if (url?.protocol !== 'https:') return no('The cover image needs an https address.');
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
    if (!res.ok || !res.body || (res.url && !res.url.startsWith('https:'))) {
      log.warn('covers.download_refused', { host: url.host, status: res.status });
      return no(`The cover image could not be downloaded (HTTP ${res.status}).`);
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.length;
      if (size > MAX_SOURCE_BYTES) return no('The cover image must be 10 MB or smaller.');
      chunks.push(chunk);
    }
    return { ok: true, value: new Uint8Array(Buffer.concat(chunks)) };
  } catch (err) {
    log.warn('covers.download_failed', { host: url.host, err });
    return no('The cover image could not be downloaded.');
  }
}

/** A JPEG no wider than the page needs: lighter to load, and every social site can show it. */
async function forWeb(source: Uint8Array, info: ImageInfo): Promise<{ bytes: Uint8Array; info: ImageInfo }> {
  const images = bindings().IMAGES;
  if (!images) return { bytes: source, info };
  try {
    const out = await images
      .input(new Blob([new Uint8Array(source)]).stream())
      .transform({ width: WEB_WIDTH, fit: 'scale-down', background: '#ffffff' })
      .output({ format: 'image/jpeg', quality: 82 });
    const bytes = new Uint8Array(await out.response().arrayBuffer());
    const made = readImageInfo(bytes);
    if (made) return { bytes, info: made };
    log.warn('covers.resize_unreadable');
  } catch (err) {
    log.warn('covers.resize_failed', { err });
  }
  return { bytes: source, info };
}

export async function storeCover(source: Uint8Array): Promise<Result<Cover>> {
  if (!coversReady()) return no('Cover images are not set up on this server yet. Tell the owner.');
  const original = readImageInfo(source);
  if (!original) return no('The cover must be a PNG, JPEG or WebP image.');
  if (original.width < MIN_WIDTH || original.width < original.height * 1.2)
    return no(
      `The cover must be landscape and at least ${MIN_WIDTH} pixels wide; 1600 × 900 is ideal. This one is ${original.width} × ${original.height}.`,
    );
  const { bytes, info } = await forWeb(source, original);
  if (bytes.length > MAX_STORED_BYTES) return no('The cover image must be 4 MB or smaller.');
  const file = `${randomUUID()}.${EXTENSION[info.type]}`;
  const media = bindings().MEDIA;
  if (media) await media.put(`covers/${file}`, bytes, { httpMetadata: { contentType: info.type } });
  else {
    await mkdir(path.dirname(localFile(file)), { recursive: true });
    await writeFile(localFile(file), bytes);
  }
  return { ok: true, value: { file, width: info.width, height: info.height } };
}

export async function readCover(
  file: string,
): Promise<{ body: ReadableStream<Uint8Array> | Uint8Array<ArrayBuffer>; type: string } | null> {
  const ext = COVER_FILE.exec(file)?.[1];
  if (!ext || !coversReady()) return null;
  const type = TYPE_OF[ext]!;
  const media = bindings().MEDIA;
  if (media) {
    const object = await media.get(`covers/${file}`);
    return object && { body: object.body, type };
  }
  const bytes = await readFile(localFile(file)).catch(() => null);
  return bytes && { body: new Uint8Array(bytes), type };
}
