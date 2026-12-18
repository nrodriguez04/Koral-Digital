'use server';

import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '@/db';
import { articleStatusEnum, articles } from '@/db/schema';
import { readingMinutes } from '@/lib/article-rules';
import { recordAudit } from '@/lib/audit';
import { auditActor, requireStaff, runAction, type ActionResult } from '@/lib/auth/guards';
import { storeCover } from '@/lib/covers';
import { MAX_UPLOAD_BYTES } from '@/lib/storage';
import { revalidateArticle } from '@/server/article-drafts';

export async function saveArticle(_p: ActionResult<unknown>, fd: FormData): Promise<ActionResult<unknown>> {
  return runAction(async () => {
    const actor = await requireStaff('content:write');
    const parsed = z
      .object({
        articleId: z.string().uuid(),
        title: z.string().trim().min(5).max(200),
        description: z.string().trim().min(20).max(200),
        body: z.string().min(50).max(60000),
        status: z.enum(articleStatusEnum.enumValues),
        reviewed: z.string().optional(),
        coverAlt: z.string().trim().max(250).default(''),
        removeCover: z.string().optional(),
      })
      .safeParse(Object.fromEntries(fd));
    if (!parsed.success)
      return {
        ok: false,
        error: 'Please check the article.',
        fieldErrors: parsed.error.flatten().fieldErrors,
      };
    const d = parsed.data;
    const db = getDb();
    const a = await db.query.articles.findFirst({ where: eq(articles.id, d.articleId) });
    if (!a) return { ok: false, error: 'Article not found.' };
    if (d.status === 'published' && a.status !== 'published' && d.reviewed !== 'on') {
      return { ok: false, error: 'Confirm you have reviewed the article for accuracy before publishing.' };
    }
    const upload = fd.get('cover');
    const hasUpload = upload instanceof File && upload.size > 0;
    let cover: Partial<typeof articles.$inferInsert> = {};
    if (hasUpload || (a.coverFile && d.removeCover !== 'on')) {
      if (d.coverAlt.length < 5)
        return { ok: false, error: 'Describe the cover image for people who cannot see it.' };
      cover = { coverAlt: d.coverAlt };
    }
    if (hasUpload) {
      if (upload.size > MAX_UPLOAD_BYTES)
        return { ok: false, error: 'The cover image must be 4 MB or smaller.' };
      const stored = await storeCover(new Uint8Array(await upload.arrayBuffer()));
      if (!stored.ok) return stored;
      const { file, width, height } = stored.value;
      cover = { ...cover, coverFile: file, coverWidth: width, coverHeight: height };
    } else if (d.removeCover === 'on') {
      cover = { coverFile: null, coverAlt: null, coverWidth: null, coverHeight: null };
    }
    await db
      .update(articles)
      .set({
        title: d.title,
        description: d.description,
        body: d.body,
        status: d.status,
        readingMinutes: readingMinutes(d.body),
        ...cover,
        publishedAt: d.status === 'published' ? (a.publishedAt ?? new Date()) : a.publishedAt,
        reviewedById: d.status === 'published' ? actor.user.id : a.reviewedById,
      })
      .where(eq(articles.id, a.id));
    await recordAudit({
      actor: auditActor(actor),
      action: 'article.saved',
      entityType: 'article',
      entityId: a.id,
      metadata: { from: a.status, to: d.status },
    });
    revalidateArticle(a.slug);
    return { ok: true, message: d.status === 'published' ? 'Published — live on /insights.' : 'Saved.' };
  });
}
