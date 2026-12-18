import { readCover } from '@/lib/covers';

export const dynamic = 'force-dynamic';

/** An article's cover image. Public, and never changes: a new cover gets a new name. */
export async function GET(_req: Request, { params }: { params: Promise<{ file: string }> }) {
  const cover = await readCover((await params).file);
  if (!cover) return new Response('Not found', { status: 404, headers: { 'cache-control': 'no-store' } });
  return new Response(cover.body, {
    headers: {
      'content-type': cover.type,
      'cache-control': 'public, max-age=31536000, immutable',
      'x-content-type-options': 'nosniff',
    },
  });
}
