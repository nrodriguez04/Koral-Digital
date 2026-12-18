import { NextResponse, type NextRequest } from 'next/server';
import { staffCan } from '@/lib/auth/permissions';
import { getActor } from '@/lib/auth/session';
import { randomToken } from '@/lib/crypto';
import { isGoogleOAuthConfigured, siteUrl } from '@/lib/env';
import { googleAuthUrl, OAUTH_STATE_COOKIE } from '@/server/gmail';

export const dynamic = 'force-dynamic';

/** Sends an owner to Google's consent screen to connect the outreach mailbox. */
export async function GET(req: NextRequest) {
  const actor = await getActor();
  if (!actor) return NextResponse.redirect(new URL('/sign-in?next=/app/outreach', siteUrl()));
  if (!staffCan(actor.staffRole, 'settings:write')) {
    return NextResponse.json({ error: 'Only an owner can connect the outreach mailbox.' }, { status: 403 });
  }
  if (!isGoogleOAuthConfigured()) {
    return NextResponse.redirect(new URL('/app/outreach?mailbox_error=not_configured', siteUrl()));
  }
  const state = randomToken(24);
  const hint = req.nextUrl.searchParams.get('hint')?.trim();
  const res = NextResponse.redirect(googleAuthUrl(state, hint && hint.includes('@') ? hint : undefined));
  res.cookies.set(OAUTH_STATE_COOKIE, state, {
    httpOnly: true,
    secure: siteUrl().startsWith('https://'),
    sameSite: 'lax',
    path: '/api/outreach/google',
    maxAge: 600,
  });
  return res;
}
