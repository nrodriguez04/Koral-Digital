import { NextResponse } from 'next/server';
import { isDatabaseConfigured } from '@/db';
import { SCHEDULE_HEADER, isScheduledCall } from '@/lib/automation-trigger';
import { log } from '@/lib/logger';
import { runAutomation } from '@/server/automation';

export const dynamic = 'force-dynamic';

/**
 * The Worker's 15-minute schedule (custom-worker.ts) runs automation through here. Only a
 * request carrying a live token from that handler gets past the first line; anyone else sees
 * the same 404 as any unknown path.
 */
export async function POST(req: Request) {
  if (!isScheduledCall(req.headers.get(SCHEDULE_HEADER))) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }
  if (!isDatabaseConfigured()) {
    return NextResponse.json({ ok: false, error: 'database_not_configured' }, { status: 503 });
  }
  try {
    const result = await runAutomation({ trigger: 'schedule' });
    log.info('automation.run', result);
    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    log.error('automation.run_failed', { err });
    return NextResponse.json({ ok: false }, { status: 500 });
  }
}
