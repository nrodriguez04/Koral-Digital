import { NextResponse } from 'next/server';
import { isDatabaseConfigured } from '@/db';
import { siteUrl } from '@/lib/env';
import { log } from '@/lib/logger';
import { unsubscribe } from '@/server/outreach';

export const dynamic = 'force-dynamic';

/**
 * Unsubscribes the person an outreach email went to. Mail apps POST here when someone presses
 * their built-in unsubscribe button (RFC 8058 one-click); the page at /unsubscribe/<token> posts
 * here too. The token is signed, so it only ever unsubscribes its own address.
 */
export async function POST(req: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  if (!isDatabaseConfigured()) return new NextResponse('Unavailable', { status: 503 });
  const form = await req.formData().catch(() => null);
  const oneClick = form?.get('List-Unsubscribe') === 'One-Click';
  try {
    const r = await unsubscribe(token, oneClick ? 'one_click' : 'link');
    if (oneClick)
      return new NextResponse(r.ok ? 'Unsubscribed.' : 'Not found.', { status: r.ok ? 200 : 404 });
    const page = new URL(`/unsubscribe/${encodeURIComponent(token)}`, siteUrl());
    if (r.ok) page.searchParams.set('done', '1');
    return NextResponse.redirect(page, 303);
  } catch (err) {
    log.error('outreach.unsubscribe_failed', { err });
    return new NextResponse('Something went wrong. Reply to the email with "unsubscribe" instead.', {
      status: 500,
    });
  }
}

export async function GET(_req: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  return NextResponse.redirect(new URL(`/unsubscribe/${encodeURIComponent(token)}`, siteUrl()), 303);
}
