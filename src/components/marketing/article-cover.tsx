import Image from 'next/image';
import type { ArticleRow } from '@/server/articles';
import { coverPath } from '@/lib/article-rules';
import { cn } from '@/lib/utils';

type WithCover = Pick<ArticleRow, 'coverFile' | 'coverAlt' | 'coverWidth' | 'coverHeight'>;

export function coverOf(a: WithCover) {
  if (!a.coverFile || !a.coverWidth || !a.coverHeight) return null;
  return { url: coverPath(a.coverFile), alt: a.coverAlt ?? '', width: a.coverWidth, height: a.coverHeight };
}

/** An article's cover, already at web size when it was stored. Renders nothing without one. */
export function ArticleCover({
  article,
  eager = false,
  className,
}: {
  article: WithCover;
  /** For the one cover at the top of a page. */
  eager?: boolean;
  className?: string;
}) {
  const c = coverOf(article);
  if (!c) return null;
  return (
    <Image
      src={c.url}
      alt={c.alt}
      width={c.width}
      height={c.height}
      unoptimized
      loading={eager ? 'eager' : 'lazy'}
      fetchPriority={eager ? 'high' : 'auto'}
      className={cn('h-auto w-full object-cover', className)}
    />
  );
}
