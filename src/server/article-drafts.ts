import 'server-only';
import { and, desc, eq, gte, inArray, like, or } from 'drizzle-orm';
import { revalidatePath } from 'next/cache';
import { getDb } from '@/db';
import { articles } from '@/db/schema';
import { readingMinutes, RESERVED_SLUGS, unsupportedFormatting } from '@/lib/article-rules';
import { recordAudit } from '@/lib/audit';
import { auditActor } from '@/lib/auth/guards';
import type { Actor } from '@/lib/auth/session';
import { downloadImage, storeCover } from '@/lib/covers';
import { siteUrl } from '@/lib/env';
import { getSiteSettings } from '@/lib/settings';
import { slugify } from '@/lib/utils';
import type { ArticleRow } from './articles';

/** How many articles one agent may publish in 24 hours, so a confused agent cannot flood the site. */
export const AGENT_ARTICLES_PER_DAY = 2;

export function revalidateArticle(slug: string) {
  for (const p of ['/insights', `/insights/${slug}`, '/sitemap.xml', '/app/content']) revalidatePath(p);
}

export const articleUrl = (slug: string) => `${siteUrl()}/insights/${slug}`;

type Result<T> = { ok: true; value: T } | { ok: false; error: string };
const no = (error: string) => ({ ok: false as const, error });

/** Where an agent works on an article. Once it is live or archived, it is the owner's to change. */
const OPEN = ['draft', 'in_review'] as const;

async function ownOpenArticle(actor: Actor, id: string): Promise<Result<ArticleRow>> {
  const a = await getDb().query.articles.findFirst({ where: eq(articles.id, id) });
  if (!a) return no('Article not found.');
  if (a.createdById !== actor.user.id) return no('You can only change articles you created.');
  if (a.status === 'published')
    return no(`This article is already live at ${articleUrl(a.slug)}. Ask the owner to change it.`);
  if (a.status === 'archived') return no('The owner archived this article.');
  return { ok: true, value: a };
}

async function freeSlug(wanted: string): Promise<string> {
  const base = slugify(wanted).replace(/-+$/, '') || 'article';
  const rows = await getDb()
    .select({ slug: articles.slug })
    .from(articles)
    .where(or(eq(articles.slug, base), like(articles.slug, `${base}-%`)));
  const taken = new Set([...RESERVED_SLUGS, ...rows.map((r) => r.slug)]);
  let slug = base;
  for (let n = 2; taken.has(slug); n++) slug = `${base}-${n}`;
  return slug;
}

export type ArticleDraft = {
  articleId?: string;
  title?: string;
  description?: string;
  body?: string;
  /** Where to fetch a new cover from. */
  coverUrl?: string;
  coverAlt?: string;
};

/** Starts an article, or changes the given fields of one the same agent started. Never public. */
export async function saveArticleDraft(actor: Actor, input: ArticleDraft): Promise<Result<ArticleRow>> {
  let current: ArticleRow | null = null;
  if (input.articleId) {
    const own = await ownOpenArticle(actor, input.articleId);
    if (!own.ok) return own;
    current = own.value;
  }
  const title = input.title ?? current?.title;
  const description = input.description ?? current?.description;
  const body = input.body ?? current?.body;
  if (!title || !description || !body) return no('A new article needs a title, a description and a body.');
  const unsupported = unsupportedFormatting(body);
  if (unsupported.length) return no(`The site cannot show ${unsupported.join(', ')}. Remove and save again.`);
  if (input.coverUrl && !input.coverAlt) return no('A cover image needs cover_alt: what the image shows.');
  if (input.coverAlt && !input.coverUrl && !current?.coverFile) return no('cover_alt needs a cover image.');

  let cover = {};
  if (input.coverUrl) {
    const image = await downloadImage(input.coverUrl);
    if (!image.ok) return no(`${image.error} Nothing was saved.`);
    const stored = await storeCover(image.value);
    if (!stored.ok) return no(`${stored.error} Nothing was saved.`);
    const { file, width, height } = stored.value;
    cover = { coverFile: file, coverWidth: width, coverHeight: height };
  }
  const values = {
    title,
    description,
    body,
    readingMinutes: readingMinutes(body),
    ...cover,
    ...(input.coverAlt ? { coverAlt: input.coverAlt } : {}),
  };
  const db = getDb();
  const [row] = current
    ? await db
        .update(articles)
        .set(values)
        .where(and(eq(articles.id, current.id), inArray(articles.status, [...OPEN])))
        .returning()
    : await db
        .insert(articles)
        .values({
          ...values,
          slug: await freeSlug(title),
          // The business stands behind it: no person is named as the author of an agent's writing.
          authorName: (await getSiteSettings()).businessName,
          createdById: actor.user.id,
        })
        .returning();
  if (!row) return no('The article changed while you were saving. Open it again.');
  await recordAudit({
    actor: auditActor(actor),
    action: 'article.saved',
    entityType: 'article',
    entityId: row.id,
    metadata: { from: current?.status ?? null, to: row.status },
  });
  revalidatePath('/app/content');
  return { ok: true, value: row };
}

/** Puts an agent's own article on the public site. */
export async function publishArticle(
  actor: Actor,
  articleId: string,
  now = new Date(),
): Promise<Result<ArticleRow>> {
  const own = await ownOpenArticle(actor, articleId);
  if (!own.ok) return own;
  const db = getDb();
  const recent = await db.$count(
    articles,
    and(
      eq(articles.createdById, actor.user.id),
      gte(articles.publishedAt, new Date(now.getTime() - 24 * 60 * 60_000)),
    ),
  );
  if (recent >= AGENT_ARTICLES_PER_DAY)
    return no(`You have published ${recent} articles in the last 24 hours, which is the limit.`);
  const [row] = await db
    .update(articles)
    .set({ status: 'published', publishedAt: own.value.publishedAt ?? now })
    .where(and(eq(articles.id, articleId), inArray(articles.status, [...OPEN])))
    .returning();
  if (!row) return no('The article changed while you were publishing. Open it again.');
  await recordAudit({
    actor: auditActor(actor),
    action: 'article.published',
    entityType: 'article',
    entityId: row.id,
    metadata: { from: own.value.status, to: row.status },
  });
  revalidateArticle(row.slug);
  return { ok: true, value: row };
}

export async function listAllArticles(status?: ArticleRow['status']) {
  return getDb()
    .select()
    .from(articles)
    .where(status ? eq(articles.status, status) : undefined)
    .orderBy(desc(articles.updatedAt))
    .limit(200);
}

export async function getArticleById(id: string): Promise<ArticleRow | null> {
  return (await getDb().query.articles.findFirst({ where: eq(articles.id, id) })) ?? null;
}
