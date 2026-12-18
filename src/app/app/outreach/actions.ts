'use server';

import { asc, eq } from 'drizzle-orm';
import { revalidatePath } from 'next/cache';
import { getDb } from '@/db';
import { outreachEnrollments, siteSettings } from '@/db/schema';
import { recordAudit } from '@/lib/audit';
import { auditActor, requireStaff, runAction, type ActionResult } from '@/lib/auth/guards';
import { outreachSettingsSchema } from '@/lib/outreach-schema';
import { disconnectMailbox } from '@/server/gmail';
import {
  approveEnrollment,
  cancelEnrollment,
  getOutreachSettings,
  OUTREACH_SETTINGS_KEY,
  rejectEnrollment,
  removeSuppression,
  retryMessage,
  runOutreach,
  suppress,
  type StepEdit,
} from '@/server/outreach';

type Result = Promise<ActionResult<unknown>>;
const done = (message: string) => {
  revalidatePath('/app/outreach');
  return { ok: true as const, message };
};
const str = (fd: FormData, k: string) => String(fd.get(k) ?? '').trim();

export async function saveOutreachSettings(_p: ActionResult<unknown>, fd: FormData): Result {
  return runAction(async () => {
    const actor = await requireStaff('settings:write');
    const current = await getOutreachSettings();
    const followUpDays = [str(fd, 'followUp1'), str(fd, 'followUp2')].filter(Boolean).map(Number);
    const parsed = outreachSettingsSchema.safeParse({
      sending: fd.get('sending'),
      requireApproval: fd.get('requireApproval') === 'on',
      dailyCap: Number(fd.get('dailyCap')),
      perRun: Number(fd.get('perRun')),
      windowStart: Number(fd.get('windowStart')),
      windowEnd: Number(fd.get('windowEnd')),
      followUpDays,
      allowedCountries: str(fd, 'allowedCountries')
        .split(/[\s,]+/)
        .filter(Boolean),
      senderName: str(fd, 'senderName'),
      postalAddress: str(fd, 'postalAddress'),
      notifyReplies: fd.get('notifyReplies') === 'on',
    });
    if (!parsed.success) {
      // Field names would mean nothing on the page, so show the first problem in words.
      return { ok: false, error: parsed.error.issues[0]?.message ?? 'Please check the settings.' };
    }
    const s = parsed.data;
    if (s.sending === 'live' && !s.postalAddress) {
      return {
        ok: false,
        error: 'Add a postal address before going live. US law requires one in every commercial email.',
      };
    }
    await getDb()
      .insert(siteSettings)
      .values({ key: OUTREACH_SETTINGS_KEY, value: s, updatedById: actor.user.id })
      .onConflictDoUpdate({
        target: siteSettings.key,
        set: { value: s, updatedById: actor.user.id, updatedAt: new Date() },
      });
    const changed = Object.keys(s).filter(
      (k) =>
        JSON.stringify((s as Record<string, unknown>)[k]) !==
        JSON.stringify((current as Record<string, unknown>)[k]),
    );
    await recordAudit({
      actor: auditActor(actor),
      action: 'outreach.settings_updated',
      entityType: 'site_settings',
      entityId: OUTREACH_SETTINGS_KEY,
      metadata: { changed, sending: s.sending, requireApproval: s.requireApproval, dailyCap: s.dailyCap },
    });
    return done('Saved.');
  });
}

export async function approveSequence(_p: ActionResult<unknown>, fd: FormData): Result {
  return runAction(async () => {
    const actor = await requireStaff('settings:write');
    const edits: StepEdit[] = [1, 2, 3]
      .filter((step) => fd.has(`body_${step}`))
      .map((step) => ({
        step,
        subject: step === 1 ? str(fd, 'subject_1') : undefined,
        body: str(fd, `body_${step}`),
      }));
    const r = await approveEnrollment(actor, str(fd, 'id'), edits);
    if (!r.ok) return r;
    return done('Approved. The first email goes out in the next sending window.');
  });
}

export async function rejectSequence(_p: ActionResult<unknown>, fd: FormData): Result {
  return runAction(async () => {
    const actor = await requireStaff('settings:write');
    const r = await rejectEnrollment(actor, str(fd, 'id'), str(fd, 'reason').slice(0, 300));
    if (!r.ok) return r;
    return done('Rejected. Nothing will be sent.');
  });
}

export async function approveAllSequences(): Result {
  return runAction(async () => {
    const actor = await requireStaff('settings:write');
    const pending = await getDb()
      .select({ id: outreachEnrollments.id })
      .from(outreachEnrollments)
      .where(eq(outreachEnrollments.status, 'pending_approval'))
      .orderBy(asc(outreachEnrollments.createdAt))
      .limit(50);
    let approved = 0;
    const problems: string[] = [];
    for (const { id } of pending) {
      const r = await approveEnrollment(actor, id, null);
      if (r.ok) approved++;
      else problems.push(r.error);
    }
    revalidatePath('/app/outreach');
    if (problems.length) {
      return {
        ok: false,
        error: `Approved ${approved}. ${problems.length} could not be approved: ${problems.slice(0, 2).join(' ')}`,
      };
    }
    return done(`Approved ${approved}.`);
  });
}

export async function stopSequence(_p: ActionResult<unknown>, fd: FormData): Result {
  return runAction(async () => {
    const actor = await requireStaff('settings:write');
    const r = await cancelEnrollment(actor, str(fd, 'id'), 'Stopped by the owner.');
    if (!r.ok) return r;
    return done('Stopped. Nothing more will be sent.');
  });
}

export async function retryEmail(_p: ActionResult<unknown>, fd: FormData): Result {
  return runAction(async () => {
    const actor = await requireStaff('settings:write');
    const r = await retryMessage(actor, str(fd, 'messageId'));
    if (!r.ok) return r;
    return done('Queued again for the next sending window.');
  });
}

export async function blockAddress(_p: ActionResult<unknown>, fd: FormData): Result {
  return runAction(async () => {
    const actor = await requireStaff('settings:write');
    const value = str(fd, 'value').toLowerCase().replace(/^@/, '');
    const valid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) || /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(value);
    if (!valid) return { ok: false, error: 'Enter an email address or a domain such as example.com.' };
    const r = await suppress(value, 'manual', { actorId: actor.user.id, note: str(fd, 'note') || undefined });
    await recordAudit({
      actor: auditActor(actor),
      action: 'outreach.blocked',
      entityType: 'outreach_suppression',
      metadata: { value },
    });
    return done(
      r.added
        ? `Blocked ${value}.${r.stopped ? ` ${r.stopped} sequence${r.stopped === 1 ? '' : 's'} stopped.` : ''}`
        : `${value} was already blocked.`,
    );
  });
}

export async function unblockAddress(_p: ActionResult<unknown>, fd: FormData): Result {
  return runAction(async () => {
    const actor = await requireStaff('settings:write');
    const r = await removeSuppression(actor, str(fd, 'id'));
    if (!r.ok) return r;
    return done('Unblocked.');
  });
}

export async function disconnectOutreachMailbox(): Result {
  return runAction(async () => {
    const actor = await requireStaff('settings:write');
    const email = await disconnectMailbox();
    if (!email) return { ok: false, error: 'No mailbox is connected.' };
    await recordAudit({
      actor: auditActor(actor),
      action: 'outreach.mailbox_disconnected',
      entityType: 'site_settings',
      entityId: 'outreach_mailbox',
      metadata: { email },
    });
    return done(`Disconnected ${email}. Nothing will be sent until a mailbox is connected again.`);
  });
}

const NOTES = {
  off: 'Sending is off.',
  outside_hours: 'It is outside the sending hours, so nothing was sent.',
  no_mailbox: 'No outreach mailbox is connected.',
  mailbox_needs_reconnect: 'The outreach mailbox needs reconnecting.',
  no_postal_address: 'Add a postal address in the settings first.',
  no_app_secret: 'APP_SECRET is not set, so unsubscribe links cannot be signed.',
  daily_cap_reached: 'Today’s limit is reached.',
  error: 'Something went wrong; see the log.',
} as const;

export async function runOutreachNow(): Result {
  return runAction(async () => {
    const actor = await requireStaff('settings:write');
    const r = await runOutreach();
    await recordAudit({
      actor: auditActor(actor),
      action: 'outreach.run_manually',
      entityType: 'automation',
      metadata: { ...r },
    });
    const parts = [
      r.mode === 'preview' ? `${r.previewed} would have been sent` : `${r.sent} sent`,
      r.failed ? `${r.failed} failed` : '',
      r.inbound ? `${r.inbound} new ${r.inbound === 1 ? 'answer' : 'answers'} read` : '',
    ].filter(Boolean);
    return done(`${parts.join(', ')}.${r.note ? ` ${NOTES[r.note]}` : ''}`);
  });
}
