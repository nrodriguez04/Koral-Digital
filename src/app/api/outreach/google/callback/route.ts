import { NextResponse, type NextRequest } from 'next/server';
import { recordAudit } from '@/lib/audit';
import { auditActor } from '@/lib/auth/guards';
import { staffCan } from '@/lib/auth/permissions';
import { getActor } from '@/lib/auth/session';
import { safeEqual } from '@/lib/crypto';
import { siteUrl } from '@/lib/env';
import { log } from '@/lib/logger';
import { connectGoogleMailbox, OAUTH_STATE_COOKIE } from '@/server/gmail';

export const dynamic = 'force-dynamic';

/** Google sends the owner back here with a one-time code, which becomes the stored token. */
export async function GET(req: NextRequest) {
  const back = (query: string) => {
    const res = NextResponse.redirect(new URL(`/app/outreach?${query}`, siteUrl()));
    res.cookies.set(OAUTH_STATE_COOKIE, '', { path: '/api/outreach/google', maxAge: 0 });
    return res;
  };
  const actor = await getActor();
  if (!actor || !staffCan(actor.staffRole, 'settings:write')) {
    return NextResponse.json({ error: 'Only an owner can connect the outreach mailbox.' }, { status: 403 });
  }
  const q = req.nextUrl.searchParams;
  const expected = req.cookies.get(OAUTH_STATE_COOKIE)?.value ?? '';
  const state = q.get('state') ?? '';
  if (!expected || !state || !safeEqual(state, expected)) return back('mailbox_error=expired');
  if (q.get('error')) return back(`mailbox_error=${encodeURIComponent(q.get('error')!.slice(0, 40))}`);
  const code = q.get('code');
  if (!code) return back('mailbox_error=no_code');
  try {
    const r = await connectGoogleMailbox(code, actor.user.id);
    if (!r.ok) return back(`mailbox_error=${encodeURIComponent(r.error)}`);
    await recordAudit({
      actor: auditActor(actor),
      action: 'outreach.mailbox_connected',
      entityType: 'site_settings',
      entityId: 'outreach_mailbox',
      metadata: { email: r.email },
    });
    return back('mailbox=connected');
  } catch (err) {
    log.error('outreach.connect_failed', { err });
    return back('mailbox_error=failed');
  }
}
