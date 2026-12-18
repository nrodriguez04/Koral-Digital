import 'server-only';
import {
  and,
  asc,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  max,
  ne,
  notInArray,
  or,
  sql,
} from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '@/db';
import {
  automationActions,
  companies,
  contacts,
  leadActivities,
  leads,
  outreachEnrollments,
  outreachMessages,
  outreachSuppressions,
  siteSettings,
  tasks,
  users,
  type OutreachEnrollment,
  type OutreachMessage,
} from '@/db/schema';
import { recordAudit } from '@/lib/audit';
import { auditActor, type StaffActor } from '@/lib/auth/guards';
import { hmac, safeEqual } from '@/lib/crypto';
import {
  addBusinessDays,
  addWorkingHours,
  businessHour,
  isBusinessDay,
  startOfBusinessDay,
} from '@/lib/dates';
import { sendEmail } from '@/lib/email';
import { isAppSecretConfigured, isEmailConfigured, siteUrl } from '@/lib/env';
import { log } from '@/lib/logger';
import { buildMime } from '@/lib/mime';
import {
  defaultOutreachSettings,
  emailDomain,
  findPlaceholders,
  isBounceSender,
  looksLikeAutoReply,
  looksLikeOptOut,
  MAX_PENDING_DRAFTS,
  OPEN_ENROLLMENT,
  outreachFooter,
  outreachSettingsSchema,
  RECONTACT_DAYS,
  type EnrollmentStatus,
  type OutreachMode,
  type OutreachSettings,
  type SuppressionReason,
} from '@/lib/outreach-schema';
import { getSiteSettings, type SiteSettings } from '@/lib/settings';
import { formatDate } from '@/lib/utils';
import {
  ACTOR,
  claim,
  getAutomationSettings,
  MAX_ATTEMPTS,
  perform,
  recordAction,
  resolveOwner,
} from './automation';
import { digestRecipients } from './digest';
import { getMailbox, getSender, MailboxAuthError, markMailboxBroken, type OutreachSender } from './gmail';

/**
 * Cold outreach. Agents and people draft; an owner approves; the 15-minute schedule sends inside
 * the sending hours and daily cap, watches the mailbox for replies and bounces, and stops a
 * sequence the moment someone answers, bounces or opts out. A reply becomes a task.
 */

export const OUTREACH_SETTINGS_KEY = 'outreach';
const JOB = 'outreach';
/** How far back each run looks in the mailbox. Runs are 15 minutes apart; this covers outages. */
const INBOUND_LOOKBACK_DAYS = 3;
/** Replies to a finished sequence still count for this long. */
const REPLY_WATCH_DAYS = 30;
/** A send that never finished. Koral will not guess whether it went out. */
const STUCK_SENDING_MS = 10 * 60_000;
const RETRY_DELAY_MS = 30 * 60_000;
/** Shared domains where one address says nothing about a company. */
const FREE_MAIL = new Set([
  'gmail.com',
  'googlemail.com',
  'yahoo.com',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'msn.com',
  'aol.com',
  'icloud.com',
  'me.com',
  'proton.me',
  'protonmail.com',
]);

export const REASON_LABEL: Record<SuppressionReason, string> = {
  unsubscribed: 'unsubscribed',
  asked_to_stop: 'asked not to be contacted',
  bounced: 'the address bounced',
  complaint: 'reported as spam',
  manual: 'blocked by Koral',
};

type Fail = { ok: false; error: string };
const fail = (error: string): Fail => ({ ok: false, error });

export async function getOutreachSettings(): Promise<OutreachSettings> {
  const row = await getDb().query.siteSettings.findFirst({
    where: eq(siteSettings.key, OUTREACH_SETTINGS_KEY),
  });
  if (!row) return defaultOutreachSettings;
  const parsed = outreachSettingsSchema.safeParse(row.value);
  if (parsed.success) return parsed.data;
  // Settings nobody can read must not send anything.
  log.warn('outreach.invalid_settings', { issues: parsed.error.issues.length });
  return { ...defaultOutreachSettings, sending: 'off' };
}

/* ------------------------------------------------------------------ */
/* Drafting and approval                                               */
/* ------------------------------------------------------------------ */

export type DraftStep = { subject?: string; body: string };

/** The same rules for an agent's draft and an owner's edits. */
function checkSteps(steps: DraftStep[], s: OutreachSettings): string | null {
  const allowed = 1 + s.followUpDays.length;
  if (steps.length < 1) return 'Write at least the first email.';
  if (steps.length > allowed) {
    return `Write at most ${allowed} email${allowed === 1 ? '' : 's'}: the first and ${s.followUpDays.length} follow-up${s.followUpDays.length === 1 ? '' : 's'}.`;
  }
  const subject = steps[0]!.subject?.trim() ?? '';
  if (subject.length < 2 || subject.length > 120)
    return 'The first email needs a subject of 2 to 120 characters.';
  for (const [i, st] of steps.entries()) {
    const body = st.body.trim();
    if (body.length < 40 || body.length > 2000) return `Email ${i + 1} must be 40 to 2,000 characters.`;
    const left = findPlaceholders(`${i === 0 ? subject : ''}\n${body}`);
    if (left.length) {
      return `Email ${i + 1} still has template text (${left.slice(0, 3).join(', ')}). Write the real words.`;
    }
  }
  return null;
}

export type DraftInput = {
  leadId: string;
  email?: string;
  country?: string;
  researchNotes: string;
  steps: DraftStep[];
};

export async function draftOutreach(
  actor: StaffActor,
  input: DraftInput,
  now = new Date(),
): Promise<{ ok: true; id: string; status: EnrollmentStatus } | Fail> {
  const db = getDb();
  const s = await getOutreachSettings();
  const stepError = checkSteps(input.steps, s);
  if (stepError) return fail(stepError);
  const country = (input.country ?? 'US').trim().toUpperCase();
  if (!s.allowedCountries.includes(country)) {
    return fail(
      `Outreach is limited to ${s.allowedCountries.join(', ')}. ${country} is not on the list in Outreach settings.`,
    );
  }
  const pending = await db.$count(outreachEnrollments, eq(outreachEnrollments.status, 'pending_approval'));
  if (pending >= MAX_PENDING_DRAFTS) {
    return fail(
      `${pending} drafts are already waiting for approval. Wait until the owner has reviewed them.`,
    );
  }

  const [row] = await db
    .select({ lead: leads, contact: contacts, company: companies })
    .from(leads)
    .leftJoin(contacts, eq(contacts.id, leads.contactId))
    .leftJoin(companies, eq(companies.id, leads.companyId))
    .where(and(eq(leads.id, input.leadId), isNull(leads.deletedAt)))
    .limit(1);
  if (!row) return fail('Lead not found.');
  const { lead, contact, company } = row;
  if (lead.isDemo) return fail('This is a demo lead.');
  if (lead.stage === 'won' || lead.stage === 'lost') return fail(`This lead is ${lead.stage}.`);
  if (lead.convertedOrgId) return fail('This lead is already a client.');
  if (lead.source === 'website_form') {
    return fail(
      'This lead contacted Koral through the website. Reply to them personally instead of cold email.',
    );
  }

  const email = (input.email ?? contact?.email ?? '').trim().toLowerCase();
  if (!z.string().email().safeParse(email).success) {
    return fail('This lead has no usable email address. Pass the address as `email`.');
  }
  const blocked = await suppressionFor(email);
  if (blocked) return fail(`${email} must not be emailed: ${REASON_LABEL[blocked]}.`);
  const open = await db.query.outreachEnrollments.findFirst({
    where: and(eq(outreachEnrollments.email, email), inArray(outreachEnrollments.status, OPEN_ENROLLMENT)),
  });
  if (open) {
    return fail(
      `${email} already has a sequence ${open.status === 'pending_approval' ? 'waiting for approval' : 'running'}.`,
    );
  }
  const since = new Date(now.getTime() - RECONTACT_DAYS * 86_400_000);
  const [last] = await db
    .select({ at: max(outreachMessages.sentAt) })
    .from(outreachMessages)
    .innerJoin(outreachEnrollments, eq(outreachEnrollments.id, outreachMessages.enrollmentId))
    .where(and(eq(outreachEnrollments.email, email), gte(outreachMessages.sentAt, since)));
  if (last?.at) {
    return fail(
      `${email} was emailed on ${formatDate(last.at)}. Koral waits ${RECONTACT_DAYS} days before contacting anyone again.`,
    );
  }
  const domain = emailDomain(email);
  if (!FREE_MAIL.has(domain)) {
    const colleague = await db.query.outreachEnrollments.findFirst({
      where: and(
        inArray(outreachEnrollments.status, OPEN_ENROLLMENT),
        sql`split_part(${outreachEnrollments.email}, '@', 2) = ${domain}`,
      ),
    });
    if (colleague) return fail(`Someone else at ${domain} already has a sequence. Wait until it ends.`);
  }

  if (contact && !contact.email) {
    // Keep the address with the person, unless another contact already holds it.
    await db
      .update(contacts)
      .set({ email, updatedAt: now })
      .where(eq(contacts.id, contact.id))
      .catch(() => undefined);
  }

  const status: EnrollmentStatus = s.requireApproval ? 'pending_approval' : 'active';
  const subject = input.steps[0]!.subject!.trim();
  const n = input.steps.length;
  const id = await db.transaction(async (tx) => {
    const [e] = await tx
      .insert(outreachEnrollments)
      .values({
        leadId: lead.id,
        contactId: contact?.id ?? null,
        email,
        contactName: contact?.fullName ?? company?.name ?? lead.title,
        companyName: company?.name ?? lead.title,
        country,
        status,
        researchNotes: input.researchNotes.trim().slice(0, 2000),
        draftedById: actor.user.id,
        ...(status === 'active' ? { approvedAt: now } : {}),
      })
      .returning({ id: outreachEnrollments.id });
    await tx.insert(outreachMessages).values(
      input.steps.map((st, i) => ({
        enrollmentId: e!.id,
        step: i + 1,
        subject: i === 0 ? subject : `Re: ${subject}`,
        body: st.body.trim(),
        status: status === 'active' && i === 0 ? 'scheduled' : 'draft',
        scheduledFor: status === 'active' && i === 0 ? now : null,
      })),
    );
    await tx.insert(leadActivities).values({
      leadId: lead.id,
      actorId: actor.user.id,
      type: 'system',
      body:
        status === 'active'
          ? `Cold email sequence (${n} email${n === 1 ? '' : 's'}) to ${email} drafted and scheduled.`
          : `Cold email sequence (${n} email${n === 1 ? '' : 's'}) to ${email} drafted. Waiting for approval.`,
      metadata: { outreachEnrollmentId: e!.id },
    });
    return e!.id;
  });
  await recordAudit({
    actor: auditActor(actor),
    action: 'outreach.drafted',
    entityType: 'outreach_enrollment',
    entityId: id,
    metadata: { leadId: lead.id, steps: n, status },
  });
  return { ok: true, id, status };
}

export type StepEdit = { step: number; subject?: string; body: string };

/** Approves a draft, with the owner's edits if any. The first email goes out on the next run. */
export async function approveEnrollment(
  actor: StaffActor,
  id: string,
  edits: StepEdit[] | null,
  now = new Date(),
): Promise<{ ok: true } | Fail> {
  const db = getDb();
  const e = await db.query.outreachEnrollments.findFirst({ where: eq(outreachEnrollments.id, id) });
  if (!e) return fail('Sequence not found.');
  if (e.status !== 'pending_approval') return fail('This sequence is no longer waiting for approval.');
  const s = await getOutreachSettings();
  const msgs = await db
    .select()
    .from(outreachMessages)
    .where(eq(outreachMessages.enrollmentId, id))
    .orderBy(asc(outreachMessages.step));
  const steps = msgs.map((m) => {
    const edit = edits?.find((x) => x.step === m.step);
    return { step: m.step, subject: edit?.subject ?? m.subject, body: edit?.body ?? m.body };
  });
  // Follow-ups the settings no longer allow are dropped rather than refused.
  const allowed = 1 + s.followUpDays.length;
  const kept = steps.filter((st) => st.step <= allowed);
  const error = checkSteps(
    kept.map((st, i) => ({ subject: i === 0 ? st.subject : undefined, body: st.body })),
    s,
  );
  if (error) return fail(error);
  const blocked = await suppressionFor(e.email);
  if (blocked) {
    await endEnrollment(e.id, 'opted_out', `Address blocked: ${REASON_LABEL[blocked]}.`, now);
    return fail(`${e.email} must not be emailed: ${REASON_LABEL[blocked]}. The draft was closed.`);
  }
  const subject = kept[0]!.subject.trim();
  const edited = steps.some(
    (st, i) => st.body.trim() !== msgs[i]!.body || (i === 0 && subject !== msgs[0]!.subject),
  );
  const approved = await db.transaction(async (tx) => {
    const [row] = await tx
      .update(outreachEnrollments)
      .set({ status: 'active', approvedById: actor.user.id, approvedAt: now, updatedAt: now })
      .where(and(eq(outreachEnrollments.id, id), eq(outreachEnrollments.status, 'pending_approval')))
      .returning({ id: outreachEnrollments.id });
    if (!row) return false;
    for (const st of steps) {
      await tx
        .update(outreachMessages)
        .set({
          subject: st.step === 1 ? subject : `Re: ${subject}`,
          body: st.body.trim(),
          status: st.step > allowed ? 'cancelled' : st.step === 1 ? 'scheduled' : 'draft',
          scheduledFor: st.step === 1 ? now : null,
          updatedAt: now,
        })
        .where(and(eq(outreachMessages.enrollmentId, id), eq(outreachMessages.step, st.step)));
    }
    await tx.insert(leadActivities).values({
      leadId: e.leadId,
      actorId: actor.user.id,
      type: 'system',
      body: `Cold email sequence to ${e.email} approved${edited ? ' with edits' : ''}.`,
      metadata: { outreachEnrollmentId: id },
    });
    return true;
  });
  if (!approved) return fail('This sequence is no longer waiting for approval.');
  await recordAudit({
    actor: auditActor(actor),
    action: 'outreach.approved',
    entityType: 'outreach_enrollment',
    entityId: id,
    metadata: { edited },
  });
  return { ok: true };
}

export async function rejectEnrollment(
  actor: StaffActor,
  id: string,
  reason: string,
  now = new Date(),
): Promise<{ ok: true } | Fail> {
  const ended = await endEnrollment(id, 'rejected', reason || 'Rejected by the owner.', now, [
    'pending_approval',
  ]);
  if (!ended) return fail('This sequence is no longer waiting for approval.');
  await getDb()
    .insert(leadActivities)
    .values({
      leadId: ended.leadId,
      actorId: actor.user.id,
      type: 'system',
      body: `Cold email draft to ${ended.email} rejected${reason ? `: ${reason}` : '.'}`,
      metadata: { outreachEnrollmentId: id },
    });
  await recordAudit({
    actor: auditActor(actor),
    action: 'outreach.rejected',
    entityType: 'outreach_enrollment',
    entityId: id,
  });
  return { ok: true };
}

/** Stops a draft or a running sequence. Emails already sent stay sent. */
export async function cancelEnrollment(
  actor: StaffActor,
  id: string,
  reason: string,
  now = new Date(),
): Promise<{ ok: true } | Fail> {
  const ended = await endEnrollment(id, 'cancelled', reason || 'Stopped.', now, OPEN_ENROLLMENT);
  if (!ended) return fail('This sequence is not running.');
  await getDb()
    .insert(leadActivities)
    .values({
      leadId: ended.leadId,
      actorId: actor.user.id,
      type: 'system',
      body: `Cold email sequence to ${ended.email} stopped${reason ? `: ${reason}` : '.'}`,
      metadata: { outreachEnrollmentId: id },
    });
  await recordAudit({
    actor: auditActor(actor),
    action: 'outreach.cancelled',
    entityType: 'outreach_enrollment',
    entityId: id,
  });
  return { ok: true };
}

/** Puts a failed email back in the queue. */
export async function retryMessage(actor: StaffActor, messageId: string, now = new Date()) {
  const db = getDb();
  const [row] = await db
    .update(outreachMessages)
    .set({ status: 'scheduled', attempts: 0, error: null, scheduledFor: now, updatedAt: now })
    .where(
      and(
        eq(outreachMessages.id, messageId),
        eq(outreachMessages.status, 'failed'),
        // Qualified by hand: Drizzle leaves columns bare in single-table statements.
        sql`exists (select 1 from outreach_enrollments e where e.id = ${sql.raw('"outreach_messages"."enrollment_id"')} and e.status = 'active')`,
      ),
    )
    .returning({ id: outreachMessages.id });
  if (!row) return fail('Only a failed email in a running sequence can be retried.');
  await recordAudit({
    actor: auditActor(actor),
    action: 'outreach.retried',
    entityType: 'outreach_message',
    entityId: messageId,
  });
  return { ok: true as const };
}

/** Ends a sequence and cancels its unsent emails. Returns the row, or null if it had already ended. */
async function endEnrollment(
  id: string,
  status: EnrollmentStatus,
  reason: string,
  now: Date,
  from: EnrollmentStatus[] = ['pending_approval', 'active', 'completed'],
): Promise<OutreachEnrollment | null> {
  const db = getDb();
  const [row] = await db
    .update(outreachEnrollments)
    .set({ status, endedAt: now, endReason: reason.slice(0, 300), updatedAt: now })
    .where(and(eq(outreachEnrollments.id, id), inArray(outreachEnrollments.status, from)))
    .returning();
  if (!row) return null;
  await db
    .update(outreachMessages)
    .set({ status: 'cancelled', updatedAt: now })
    .where(
      and(
        eq(outreachMessages.enrollmentId, id),
        inArray(outreachMessages.status, ['draft', 'scheduled', 'failed']),
      ),
    );
  return row;
}

/* ------------------------------------------------------------------ */
/* Opt-outs                                                            */
/* ------------------------------------------------------------------ */

/** Why this address may not be emailed, or null if it may. */
export async function suppressionFor(email: string): Promise<SuppressionReason | null> {
  const value = email.trim().toLowerCase();
  const row = await getDb().query.outreachSuppressions.findFirst({
    where: or(
      eq(outreachSuppressions.value, value),
      and(eq(outreachSuppressions.kind, 'domain'), eq(outreachSuppressions.value, emailDomain(value))),
    ),
  });
  return (row?.reason as SuppressionReason | undefined) ?? null;
}

/**
 * Blocks an address (or a whole domain) for good and stops its drafts and running sequences.
 * Opt-outs are never removed by Koral; only entries added by hand can be.
 */
export async function suppress(
  rawValue: string,
  reason: SuppressionReason,
  opts: { actorId?: string | null; note?: string; now?: Date } = {},
): Promise<{ added: boolean; stopped: number }> {
  const db = getDb();
  const now = opts.now ?? new Date();
  const value = rawValue.trim().toLowerCase().replace(/^@/, '');
  const kind = value.includes('@') ? 'email' : 'domain';
  const inserted = await db
    .insert(outreachSuppressions)
    .values({ value, kind, reason, note: opts.note?.slice(0, 500), createdById: opts.actorId ?? null })
    .onConflictDoNothing()
    .returning({ id: outreachSuppressions.id });
  const open = await db
    .select({ id: outreachEnrollments.id })
    .from(outreachEnrollments)
    .where(
      and(
        inArray(outreachEnrollments.status, OPEN_ENROLLMENT),
        kind === 'email'
          ? eq(outreachEnrollments.email, value)
          : sql`split_part(${outreachEnrollments.email}, '@', 2) = ${value}`,
      ),
    );
  let stopped = 0;
  for (const { id } of open) {
    const ended = await endEnrollment(
      id,
      'opted_out',
      `Address blocked: ${REASON_LABEL[reason]}.`,
      now,
      OPEN_ENROLLMENT,
    );
    if (!ended) continue;
    stopped++;
    await db.insert(leadActivities).values({
      leadId: ended.leadId,
      actorId: opts.actorId ?? null,
      type: 'system',
      body: `Cold email to ${ended.email} stopped: ${REASON_LABEL[reason]}.`,
      metadata: { outreachEnrollmentId: id },
    });
  }
  return { added: inserted.length > 0, stopped };
}

export async function removeSuppression(actor: StaffActor, id: string): Promise<{ ok: true } | Fail> {
  const [row] = await getDb()
    .delete(outreachSuppressions)
    .where(and(eq(outreachSuppressions.id, id), eq(outreachSuppressions.reason, 'manual')))
    .returning({ value: outreachSuppressions.value });
  if (!row)
    return fail('Only addresses blocked by hand can be unblocked. People who opted out stay blocked.');
  await recordAudit({
    actor: auditActor(actor),
    action: 'outreach.unblocked',
    entityType: 'outreach_suppression',
    entityId: id,
    metadata: { value: row.value },
  });
  return { ok: true };
}

export const unsubscribeToken = (enrollmentId: string) =>
  `${enrollmentId}.${hmac(`outreach-unsubscribe:${enrollmentId}`).slice(0, 32)}`;

export function readUnsubscribeToken(token: string): string | null {
  const [id, sig] = token.split('.');
  if (!id || !sig || !/^[0-9a-f-]{36}$/.test(id)) return null;
  return safeEqual(sig, hmac(`outreach-unsubscribe:${id}`).slice(0, 32)) ? id : null;
}

/** The person behind an unsubscribe link, for the confirmation page. */
export async function unsubscribeTarget(token: string): Promise<{ email: string } | null> {
  const id = readUnsubscribeToken(token);
  if (!id) return null;
  const e = await getDb().query.outreachEnrollments.findFirst({
    where: eq(outreachEnrollments.id, id),
    columns: { email: true },
  });
  return e ?? null;
}

export async function unsubscribe(
  token: string,
  via: 'link' | 'one_click',
  now = new Date(),
): Promise<{ ok: true; email: string } | { ok: false }> {
  const id = readUnsubscribeToken(token);
  if (!id) return { ok: false };
  const db = getDb();
  const e = await db.query.outreachEnrollments.findFirst({ where: eq(outreachEnrollments.id, id) });
  if (!e) return { ok: false };
  await endEnrollment(e.id, 'opted_out', 'Unsubscribed.', now);
  const { added } = await suppress(e.email, 'unsubscribed', {
    now,
    note: via === 'one_click' ? 'Unsubscribe button in their mail app' : 'Unsubscribe link in the email',
  });
  if (added) {
    await db.insert(leadActivities).values({
      leadId: e.leadId,
      type: 'system',
      body: `${e.email} unsubscribed from cold email. Koral will not email this address again.`,
      metadata: { outreachEnrollmentId: e.id },
    });
    await recordAudit({
      actor: ACTOR,
      action: 'outreach.unsubscribed',
      entityType: 'outreach_enrollment',
      entityId: e.id,
      metadata: { via },
    });
  }
  return { ok: true, email: e.email };
}

/* ------------------------------------------------------------------ */
/* The schedule: send, and read what came back                         */
/* ------------------------------------------------------------------ */

export type OutreachRunResult = {
  mode: OutreachMode;
  sent: number;
  previewed: number;
  failed: number;
  inbound: number;
  note?:
    | 'off'
    | 'outside_hours'
    | 'no_mailbox'
    | 'mailbox_needs_reconnect'
    | 'no_postal_address'
    | 'no_app_secret'
    | 'daily_cap_reached'
    | 'error';
};

export async function runOutreach(now = new Date()): Promise<OutreachRunResult> {
  const s = await getOutreachSettings();
  const result: OutreachRunResult = { mode: s.sending, sent: 0, previewed: 0, failed: 0, inbound: 0 };
  if (s.sending === 'off') return { ...result, note: 'off' };
  await recoverStuckSends(now);

  const sender = s.sending === 'live' ? await getSender() : null;
  if (sender) {
    try {
      result.inbound = await checkInbound(sender, s, now);
    } catch (err) {
      if (err instanceof MailboxAuthError) {
        await markMailboxBroken(err.message);
        return { ...result, note: 'mailbox_needs_reconnect' };
      }
      log.error('outreach.inbound_failed', { err });
    }
  }

  const hour = businessHour(now);
  if (!isBusinessDay(now) || hour < s.windowStart || hour >= s.windowEnd) {
    return { ...result, note: 'outside_hours' };
  }
  if (s.sending === 'live') {
    if (!sender) return { ...result, note: (await getMailbox()) ? 'mailbox_needs_reconnect' : 'no_mailbox' };
    if (!s.postalAddress) return { ...result, note: 'no_postal_address' };
    if (!isAppSecretConfigured()) return { ...result, note: 'no_app_secret' };
  }

  const budget = Math.min(s.perRun, s.dailyCap - (await countSentToday(s.sending, now)));
  if (budget <= 0) return { ...result, note: 'daily_cap_reached' };
  const due = await dueMessages(now, budget, s.sending);
  const site = await getSiteSettings();
  for (const d of due) {
    const outcome = await sendOne(d.m, d.e, { s, site, sender, now, mode: s.sending });
    if (outcome === 'sent') result.sent++;
    else if (outcome === 'previewed') result.previewed++;
    else if (outcome === 'failed') result.failed++;
    else if (outcome === 'auth') {
      result.note = 'mailbox_needs_reconnect';
      break;
    }
  }
  return result;
}

/** Sends today in business time: real ones when live, logged ones in preview. */
async function countSentToday(mode: OutreachMode, now: Date) {
  const start = startOfBusinessDay(now);
  if (mode === 'live') return getDb().$count(outreachMessages, gte(outreachMessages.sentAt, start));
  return getDb().$count(
    automationActions,
    and(
      eq(automationActions.job, JOB),
      eq(automationActions.action, 'send_email'),
      eq(automationActions.mode, 'preview'),
      gte(automationActions.createdAt, start),
    ),
  );
}

async function dueMessages(now: Date, limit: number, mode: OutreachMode) {
  return (
    getDb()
      .select({ m: outreachMessages, e: outreachEnrollments })
      .from(outreachMessages)
      .innerJoin(outreachEnrollments, eq(outreachEnrollments.id, outreachMessages.enrollmentId))
      .where(
        and(
          eq(outreachMessages.status, 'scheduled'),
          lte(outreachMessages.scheduledFor, now),
          eq(outreachEnrollments.status, 'active'),
          mode === 'preview'
            ? sql`not exists (select 1 from automation_actions a where a.mode = 'preview' and a.idempotency_key = 'outreach:send:' || ${sql.raw('"outreach_messages"."id"')})`
            : undefined,
        ),
      )
      // Follow-ups first: they are already late if they wait behind new sequences.
      .orderBy(desc(outreachMessages.step), asc(outreachMessages.scheduledFor))
      .limit(limit)
  );
}

async function recoverStuckSends(now: Date) {
  await getDb()
    .update(outreachMessages)
    .set({
      status: 'failed',
      error:
        'Interrupted while sending. Check the outreach mailbox’s Sent folder, then retry or stop the sequence.',
      updatedAt: now,
    })
    .where(
      and(
        eq(outreachMessages.status, 'sending'),
        lte(outreachMessages.updatedAt, new Date(now.getTime() - STUCK_SENDING_MS)),
      ),
    );
}

type SendContext = {
  s: OutreachSettings;
  site: SiteSettings;
  sender: OutreachSender | null;
  now: Date;
  mode: OutreachMode;
};

/** The email exactly as it leaves: the approved text, then Koral's signature, address and opt-out. */
export function composeOutreachEmail(
  m: Pick<OutreachMessage, 'step' | 'subject' | 'body'>,
  e: Pick<OutreachEnrollment, 'id' | 'email' | 'firstMessageId'>,
  ctx: { s: OutreachSettings; site: SiteSettings; address: string },
) {
  const token = unsubscribeToken(e.id);
  const senderName = ctx.s.senderName || ctx.site.founderName || ctx.site.businessName;
  const text = `${m.body.trim()}\n\n${outreachFooter({
    senderName,
    businessName: ctx.site.businessName,
    siteUrl: siteUrl(),
    postalAddress: ctx.s.postalAddress,
    unsubscribeUrl: `${siteUrl()}/unsubscribe/${token}`,
  })}`;
  const raw = buildMime({
    from: { name: senderName, email: ctx.address },
    to: e.email,
    subject: m.subject,
    text,
    inReplyTo: m.step > 1 ? e.firstMessageId : null,
    references: m.step > 1 ? e.firstMessageId : null,
    headers: {
      'List-Unsubscribe': `<${siteUrl()}/api/unsubscribe/${token}>, <mailto:${ctx.address}?subject=unsubscribe>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    },
  });
  return { text, raw };
}

async function sendOne(
  m: OutreachMessage,
  e: OutreachEnrollment,
  ctx: SendContext,
): Promise<'sent' | 'previewed' | 'skipped' | 'failed' | 'auth'> {
  const db = getDb();
  const label = `email ${m.step} to ${e.contactName} at ${e.companyName}`;
  const blocked = await suppressionFor(e.email);
  if (blocked) {
    await endEnrollment(e.id, 'opted_out', `Address blocked: ${REASON_LABEL[blocked]}.`, ctx.now, ['active']);
    return 'skipped';
  }
  const lead = await db.query.leads.findFirst({
    where: eq(leads.id, e.leadId),
    columns: { stage: true, deletedAt: true },
  });
  if (!lead || lead.deletedAt || lead.stage === 'won' || lead.stage === 'lost') {
    await endEnrollment(e.id, 'cancelled', 'The lead was closed.', ctx.now, ['active']);
    return 'skipped';
  }
  const detail = { to: e.email, step: m.step, subject: m.subject };

  if (ctx.mode === 'preview') {
    const id = await claim({
      job: JOB,
      action: 'send_email',
      mode: 'preview',
      key: `outreach:send:${m.id}`,
      leadId: e.leadId,
      summary: `Would send ${label}`,
      detail,
    });
    return id ? 'previewed' : 'skipped';
  }

  const sender = ctx.sender!;
  const [claimed] = await db
    .update(outreachMessages)
    .set({ status: 'sending', attempts: sql`${outreachMessages.attempts} + 1`, updatedAt: ctx.now })
    .where(and(eq(outreachMessages.id, m.id), eq(outreachMessages.status, 'scheduled')))
    .returning({ attempts: outreachMessages.attempts });
  if (!claimed) return 'skipped';

  const { raw } = composeOutreachEmail(m, e, { s: ctx.s, site: ctx.site, address: sender.address });
  let sent: { id: string; threadId: string };
  try {
    sent = await sender.send({ raw, threadId: m.step > 1 ? e.threadId : null });
  } catch (err) {
    if (err instanceof MailboxAuthError) {
      await db
        .update(outreachMessages)
        .set({
          status: 'scheduled',
          attempts: sql`greatest(${outreachMessages.attempts} - 1, 0)`,
          updatedAt: ctx.now,
        })
        .where(eq(outreachMessages.id, m.id));
      await markMailboxBroken(err.message);
      return 'auth';
    }
    const error = err instanceof Error ? err.message.slice(0, 300) : 'Unexpected error';
    const final = claimed.attempts >= MAX_ATTEMPTS;
    await db
      .update(outreachMessages)
      .set({
        status: final ? 'failed' : 'scheduled',
        error,
        scheduledFor: final ? m.scheduledFor : new Date(ctx.now.getTime() + RETRY_DELAY_MS),
        updatedAt: ctx.now,
      })
      .where(eq(outreachMessages.id, m.id));
    await recordAction({
      job: JOB,
      action: 'send_email',
      mode: 'live',
      key: `outreach:send:${m.id}`,
      leadId: e.leadId,
      summary: `Send ${label}`,
      detail,
      status: 'failed',
      error,
    });
    return 'failed';
  }

  // It went out. Nothing below may send it again.
  await db
    .update(outreachMessages)
    .set({ status: 'sent', sentAt: ctx.now, providerMessageId: sent.id, error: null, updatedAt: ctx.now })
    .where(eq(outreachMessages.id, m.id));
  try {
    await afterSend(m, e, sent, sender, ctx);
    await recordAction({
      job: JOB,
      action: 'send_email',
      mode: 'live',
      key: `outreach:send:${m.id}`,
      leadId: e.leadId,
      summary: `Sent ${label}`,
      detail,
      status: 'done',
    });
  } catch (err) {
    log.error('outreach.after_send_failed', { messageId: m.id, err });
  }
  return 'sent';
}

async function afterSend(
  m: OutreachMessage,
  e: OutreachEnrollment,
  sent: { id: string; threadId: string },
  sender: OutreachSender,
  ctx: SendContext,
) {
  const db = getDb();
  const now = ctx.now;
  if (m.step === 1) {
    const firstMessageId = await sender
      .messageMeta(sent.id, ['Message-ID'])
      .then((x) => x.headers['message-id'] ?? null)
      .catch(() => null);
    await db
      .update(outreachEnrollments)
      .set({ threadId: sent.threadId, firstMessageId, updatedAt: now })
      .where(eq(outreachEnrollments.id, e.id));
  }
  const next = await db.query.outreachMessages.findFirst({
    where: and(
      eq(outreachMessages.enrollmentId, e.id),
      eq(outreachMessages.step, m.step + 1),
      eq(outreachMessages.status, 'draft'),
    ),
  });
  const wait = ctx.s.followUpDays[m.step - 1];
  if (next && wait !== undefined) {
    await db
      .update(outreachMessages)
      .set({
        status: 'scheduled',
        scheduledFor: addBusinessDays(now, wait, ctx.s.windowStart),
        updatedAt: now,
      })
      .where(eq(outreachMessages.id, next.id));
  } else {
    await db
      .update(outreachMessages)
      .set({ status: 'cancelled', updatedAt: now })
      .where(and(eq(outreachMessages.enrollmentId, e.id), eq(outreachMessages.status, 'draft')));
    await db
      .update(outreachEnrollments)
      .set({ status: 'completed', endedAt: now, endReason: 'Every email was sent.', updatedAt: now })
      .where(and(eq(outreachEnrollments.id, e.id), eq(outreachEnrollments.status, 'active')));
  }
  await db.insert(leadActivities).values({
    leadId: e.leadId,
    type: 'email',
    body: `Cold email ${m.step} sent to ${e.email}: “${m.subject}”.`,
    metadata: { outreachEnrollmentId: e.id, step: m.step, automated: true },
  });
  if (m.step === 1) {
    const moved = await db
      .update(leads)
      .set({ stage: 'contacted', updatedAt: now })
      .where(and(eq(leads.id, e.leadId), eq(leads.stage, 'new')))
      .returning({ id: leads.id });
    if (moved.length) {
      await db.insert(leadActivities).values({
        leadId: e.leadId,
        type: 'stage_change',
        body: 'Stage changed from new to contacted (first cold email sent).',
        metadata: { from: 'new', to: 'contacted' },
      });
    }
  }
  await recordAudit({
    actor: ACTOR,
    action: 'outreach.sent',
    entityType: 'outreach_message',
    entityId: m.id,
    metadata: { enrollmentId: e.id, step: m.step },
  });
}

/** Reads new mail in the outreach mailbox and acts on replies and bounces to Koral's threads. */
async function checkInbound(sender: OutreachSender, s: OutreachSettings, now: Date): Promise<number> {
  const db = getDb();
  const since = new Date(now.getTime() - REPLY_WATCH_DAYS * 86_400_000);
  const watched = await db
    .select()
    .from(outreachEnrollments)
    .where(
      and(
        isNotNull(outreachEnrollments.threadId),
        or(
          eq(outreachEnrollments.status, 'active'),
          and(eq(outreachEnrollments.status, 'completed'), gte(outreachEnrollments.endedAt, since)),
        ),
      ),
    );
  if (!watched.length) return 0;
  const byThread = new Map(watched.map((e) => [e.threadId!, e]));
  const inbound = (await sender.listInbound({ newerThanDays: INBOUND_LOOKBACK_DAYS, max: 50 })).filter((m) =>
    byThread.has(m.threadId),
  );
  if (!inbound.length) return 0;
  const keys = inbound.map((m) => `outreach:inbound:${m.id}`);
  const seen = new Set(
    (
      await db
        .select({
          key: automationActions.idempotencyKey,
          status: automationActions.status,
          attempts: automationActions.attempts,
        })
        .from(automationActions)
        .where(and(inArray(automationActions.idempotencyKey, keys), eq(automationActions.mode, 'live')))
    )
      .filter((r) => r.status !== 'failed' || r.attempts >= MAX_ATTEMPTS)
      .map((r) => r.key),
  );
  let handled = 0;
  for (const msg of inbound) {
    const e = byThread.get(msg.threadId);
    const key = `outreach:inbound:${msg.id}`;
    // One answer per thread per run; the sequence is over after it anyway.
    if (!e || seen.has(key)) continue;
    const meta = await sender.messageMeta(msg.id, [
      'From',
      'Subject',
      'Auto-Submitted',
      'X-Autoreply',
      'X-Autorespond',
    ]);
    const from = meta.headers.from ?? '';
    const subject = meta.headers.subject ?? '';
    const kind = isBounceSender(from)
      ? 'bounce'
      : looksLikeAutoReply({
            subject,
            autoSubmitted: meta.headers['auto-submitted'],
            autoReplyHeader: Boolean(meta.headers['x-autoreply'] || meta.headers['x-autorespond']),
          })
        ? 'auto_reply'
        : 'reply';
    const summary =
      kind === 'bounce'
        ? `Bounce for ${e.email}`
        : kind === 'auto_reply'
          ? `Automatic reply from ${e.contactName} at ${e.companyName}, ignored`
          : `Reply from ${e.contactName} at ${e.companyName}`;
    const id = await claim({
      job: JOB,
      action: kind,
      mode: 'live',
      key,
      leadId: e.leadId,
      summary,
      detail: { from, subject, snippet: meta.snippet.slice(0, 300) },
    });
    if (!id) continue;
    handled++;
    if (kind !== 'auto_reply') byThread.delete(msg.threadId);
    await perform(id, async () => {
      if (kind === 'bounce') await handleBounce(e, meta.snippet, now);
      else if (kind === 'reply') await handleReply(e, { subject, snippet: meta.snippet }, s, sender, now);
    });
  }
  return handled;
}

async function handleBounce(e: OutreachEnrollment, snippet: string, now: Date) {
  await endEnrollment(e.id, 'bounced', 'The address bounced.', now);
  await suppress(e.email, 'bounced', { now, note: snippet.slice(0, 200) });
  await getDb()
    .insert(leadActivities)
    .values({
      leadId: e.leadId,
      type: 'system',
      body: `Cold email to ${e.email} bounced. The address is blocked from outreach; find another way to reach them.`,
      metadata: { outreachEnrollmentId: e.id },
    });
}

async function handleReply(
  e: OutreachEnrollment,
  reply: { subject: string; snippet: string },
  s: OutreachSettings,
  sender: OutreachSender,
  now: Date,
) {
  const db = getDb();
  await endEnrollment(e.id, 'replied', 'They replied.', now);
  const optOut = looksLikeOptOut(`${reply.subject}\n${reply.snippet}`);
  if (optOut) await suppress(e.email, 'asked_to_stop', { now, note: reply.snippet.slice(0, 200) });
  const quote = reply.snippet.trim().slice(0, 400);
  await db.insert(leadActivities).values({
    leadId: e.leadId,
    type: 'email',
    body: `Replied to the cold email${optOut ? ', asking not to be contacted again' : ''}: “${quote}”`,
    metadata: { outreachEnrollmentId: e.id, automated: true },
  });

  const automation = await getAutomationSettings();
  const lead = await db.query.leads.findFirst({ where: eq(leads.id, e.leadId), columns: { ownerId: true } });
  const leadOwner = lead?.ownerId
    ? await db.query.users.findFirst({
        where: and(eq(users.id, lead.ownerId), eq(users.isActive, true), ne(users.staffRole, 'agent')),
      })
    : undefined;
  const owner = leadOwner ?? (await resolveOwner(automation));
  const due = addWorkingHours(now, automation.responseHours);
  if (!optOut) {
    await db.insert(tasks).values({
      title: `Answer ${e.contactName}’s reply (${e.companyName})`,
      description: `They replied to cold email. Answer from the outreach mailbox, ${sender.address}.\n\n“${quote}”`,
      priority: 'high',
      dueAt: due,
      assigneeId: owner?.id ?? null,
      leadId: e.leadId,
    });
    await db
      .update(leads)
      .set({
        nextAction: 'Answer their reply',
        nextActionDueAt: due,
        ownerId: lead?.ownerId ?? owner?.id ?? null,
        updatedAt: now,
      })
      .where(eq(leads.id, e.leadId));
  }

  if (s.notifyReplies && isEmailConfigured()) {
    const to = await digestRecipients();
    if (to.length) {
      await sendEmail({
        to,
        subject: `${e.contactName} at ${e.companyName} replied${optOut ? ' (asked not to be contacted)' : ''}`,
        text: [
          `${e.contactName} (${e.email}) replied to your cold email.`,
          '',
          `“${quote}”`,
          '',
          optOut
            ? 'They asked not to be contacted, so Koral has blocked the address. Nothing else is needed.'
            : `Answer from the outreach mailbox, ${sender.address}: https://mail.google.com/mail/?authuser=${encodeURIComponent(sender.address)}#inbox`,
          '',
          `Lead: ${siteUrl()}/app/leads/${e.leadId}`,
        ].join('\n'),
      });
    }
  }
}

/* ------------------------------------------------------------------ */
/* Reading                                                             */
/* ------------------------------------------------------------------ */

export async function outreachOverview(now = new Date()) {
  const db = getDb();
  const week = new Date(now.getTime() - 7 * 86_400_000);
  const [sentToday, sentWeek, pending, active, replies, optOuts, bounces, failed] = await Promise.all([
    db.$count(outreachMessages, gte(outreachMessages.sentAt, startOfBusinessDay(now))),
    db.$count(outreachMessages, gte(outreachMessages.sentAt, week)),
    db.$count(outreachEnrollments, eq(outreachEnrollments.status, 'pending_approval')),
    db.$count(outreachEnrollments, eq(outreachEnrollments.status, 'active')),
    db.$count(
      outreachEnrollments,
      and(eq(outreachEnrollments.status, 'replied'), gte(outreachEnrollments.endedAt, week)),
    ),
    db.$count(
      outreachSuppressions,
      and(
        inArray(outreachSuppressions.reason, ['unsubscribed', 'asked_to_stop']),
        gte(outreachSuppressions.createdAt, week),
      ),
    ),
    db.$count(
      outreachSuppressions,
      and(eq(outreachSuppressions.reason, 'bounced'), gte(outreachSuppressions.createdAt, week)),
    ),
    db.$count(outreachMessages, eq(outreachMessages.status, 'failed')),
  ]);
  return { sentToday, sentWeek, pending, active, replies, optOuts, bounces, failed };
}

export type EnrollmentView = OutreachEnrollment & { draftedBy: string | null; messages: OutreachMessage[] };

export async function listEnrollments(opts: {
  statuses?: EnrollmentStatus[];
  exclude?: EnrollmentStatus[];
  oldestFirst?: boolean;
  limit?: number;
}): Promise<EnrollmentView[]> {
  const db = getDb();
  const rows = await db
    .select({ e: outreachEnrollments, draftedBy: users.name })
    .from(outreachEnrollments)
    .leftJoin(users, eq(users.id, outreachEnrollments.draftedById))
    .where(
      and(
        opts.statuses ? inArray(outreachEnrollments.status, opts.statuses) : undefined,
        opts.exclude ? notInArray(outreachEnrollments.status, opts.exclude) : undefined,
      ),
    )
    .orderBy(opts.oldestFirst ? asc(outreachEnrollments.createdAt) : desc(outreachEnrollments.createdAt))
    .limit(opts.limit ?? 50);
  if (!rows.length) return [];
  const msgs = await db
    .select()
    .from(outreachMessages)
    .where(
      inArray(
        outreachMessages.enrollmentId,
        rows.map((r) => r.e.id),
      ),
    )
    .orderBy(asc(outreachMessages.step));
  return rows.map((r) => ({
    ...r.e,
    draftedBy: r.draftedBy,
    messages: msgs.filter((m) => m.enrollmentId === r.e.id),
  }));
}

export async function listSuppressions(limit = 200) {
  return getDb()
    .select()
    .from(outreachSuppressions)
    .orderBy(desc(outreachSuppressions.createdAt))
    .limit(limit);
}
