import 'server-only';
import { and, asc, desc, eq, gte, inArray, isNull, ne, notInArray, sql } from 'drizzle-orm';
import { getDb } from '@/db';
import {
  automationActions,
  companies,
  contacts,
  leadActivities,
  leads,
  siteSettings,
  tasks,
  users,
} from '@/db/schema';
import { recordAudit } from '@/lib/audit';
import {
  automationSettingsSchema,
  defaultAutomationSettings,
  renderTemplate,
  type AutomationSettings,
} from '@/lib/automation-schema';
import { addWorkingHours, businessDay, businessHour } from '@/lib/dates';
import { sendEmail } from '@/lib/email';
import { isEmailConfigured } from '@/lib/env';
import { log } from '@/lib/logger';
import { getSiteSettings } from '@/lib/settings';
import { formatDate } from '@/lib/utils';
import { buildDigest, digestRecipients } from './digest';
import type { OutreachRunResult } from './outreach';

export const AUTOMATION_SETTINGS_KEY = 'automation';
export const AUTOMATION_HEARTBEAT_KEY = 'automation_heartbeat';

/** How live automation appears in the audit log and on lead timelines. */
export const ACTOR = { id: null, label: 'Koral automation' };
/** The default next step persistInquiry writes; automation replaces only this one. */
const DEFAULT_NEXT_ACTION = 'Respond to new inquiry';
/** Acknowledgments go only to fresh inquiries, so switching them on never mails old leads. */
const ACK_FRESH_MS = 2 * 60 * 60 * 1000;
const ACK_REPEAT_DAYS = 14;
/** How far back the schedule looks for inquiries the contact form could not follow up. */
const BACKSTOP_DAYS = 3;
export const MAX_ATTEMPTS = 3;

export type Mode = 'preview' | 'live';

export async function getAutomationSettings(): Promise<AutomationSettings> {
  const row = await getDb().query.siteSettings.findFirst({
    where: eq(siteSettings.key, AUTOMATION_SETTINGS_KEY),
  });
  if (!row) return defaultAutomationSettings;
  const parsed = automationSettingsSchema.safeParse(row.value);
  if (parsed.success) return parsed.data;
  // Settings nobody can read must not run anything.
  log.warn('automation.invalid_settings', { issues: parsed.error.issues.length });
  return { ...defaultAutomationSettings, paused: true };
}

/* ------------------------------------------------------------------ */
/* The log: claim before acting, so two runs never do the same thing.  */
/* ------------------------------------------------------------------ */

export type ClaimInput = {
  job: string;
  action: string;
  mode: Mode;
  key: string;
  leadId?: string | null;
  summary: string;
  detail?: Record<string, unknown>;
};

/**
 * Records the action and returns its row id, or null when this key already ran in this mode.
 * A preview row is final. A live row starts as `running`; a failed one may be claimed again.
 */
export async function claim(input: ClaimInput): Promise<string | null> {
  const status = input.mode === 'live' ? 'running' : 'previewed';
  const detail = input.detail ?? {};
  const rows = await getDb()
    .insert(automationActions)
    .values({
      job: input.job,
      action: input.action,
      mode: input.mode,
      status,
      idempotencyKey: input.key,
      leadId: input.leadId ?? null,
      summary: input.summary,
      detail,
    })
    .onConflictDoUpdate({
      target: [automationActions.idempotencyKey, automationActions.mode],
      set: {
        status,
        summary: input.summary,
        detail,
        error: null,
        attempts: sql`${automationActions.attempts} + 1`,
      },
      setWhere: sql`${automationActions.status} = 'failed' and ${automationActions.attempts} < ${MAX_ATTEMPTS}`,
    })
    .returning({ id: automationActions.id });
  return rows[0]?.id ?? null;
}

export async function finish(id: string, status: 'done' | 'failed', error?: string) {
  await getDb()
    .update(automationActions)
    .set({ status, error: error ?? null })
    .where(eq(automationActions.id, id));
  if (status === 'failed') log.warn('automation.action_failed', { id, error });
}

/** Runs a live action's effect, marking the row done or failed; never throws. */
export async function perform(id: string, effect: () => Promise<string | void>) {
  try {
    const failure = await effect();
    await finish(id, failure ? 'failed' : 'done', failure || undefined);
  } catch (err) {
    await finish(id, 'failed', err instanceof Error ? err.message.slice(0, 300) : 'Unexpected error');
  }
}

/** Logs an action whose outcome is already known, updating the row if this key was logged before. */
export async function recordAction(input: ClaimInput & { status: 'done' | 'failed'; error?: string | null }) {
  const detail = input.detail ?? {};
  await getDb()
    .insert(automationActions)
    .values({
      job: input.job,
      action: input.action,
      mode: input.mode,
      status: input.status,
      idempotencyKey: input.key,
      leadId: input.leadId ?? null,
      summary: input.summary,
      detail,
      error: input.error ?? null,
    })
    .onConflictDoUpdate({
      target: [automationActions.idempotencyKey, automationActions.mode],
      set: {
        status: input.status,
        summary: input.summary,
        detail,
        error: input.error ?? null,
        attempts: sql`${automationActions.attempts} + 1`,
      },
    });
}

/* ------------------------------------------------------------------ */
/* Inquiry follow-up                                                   */
/* ------------------------------------------------------------------ */

export async function resolveOwner(s: AutomationSettings) {
  const db = getDb();
  const human = and(
    eq(users.isActive, true),
    sql`${users.staffRole} is not null`,
    ne(users.staffRole, 'agent'),
  );
  if (s.leadOwnerId) {
    const chosen = await db.query.users.findFirst({ where: and(eq(users.id, s.leadOwnerId), human) });
    if (chosen) return chosen;
  }
  return db.query.users.findFirst({
    where: and(human, eq(users.staffRole, 'owner')),
    orderBy: asc(users.createdAt),
  });
}

const firstName = (fullName: string | null | undefined) => fullName?.trim().split(/\s+/)[0] || 'there';

export type FollowUpOptions = { now?: Date; settings?: AutomationSettings };

/**
 * After a website inquiry: assign it, add a reply task due in working hours, and acknowledge
 * it to the sender. Each step obeys its own switch and runs at most once. Safe to call again.
 */
export async function followUpInquiry(leadId: string, opts: FollowUpOptions = {}) {
  const now = opts.now ?? new Date();
  const s = opts.settings ?? (await getAutomationSettings());
  if (s.paused || (s.inquiryFollowUp === 'off' && s.acknowledgment === 'off')) return;

  const db = getDb();
  const [row] = await db
    .select({
      lead: leads,
      contactName: contacts.fullName,
      contactEmail: contacts.email,
      company: companies.name,
    })
    .from(leads)
    .leftJoin(contacts, eq(contacts.id, leads.contactId))
    .leftJoin(companies, eq(companies.id, leads.companyId))
    .where(eq(leads.id, leadId))
    .limit(1);
  if (!row) return;
  const { lead } = row;
  if (lead.deletedAt || lead.isDemo || lead.source !== 'website_form') return;
  if (lead.stage === 'won' || lead.stage === 'lost') return;

  const company = row.company ?? lead.title;
  const submittedAt = lead.lastSubmittedAt ?? lead.createdAt;

  if (s.inquiryFollowUp !== 'off') {
    const mode: Mode = s.inquiryFollowUp;
    const owner = await resolveOwner(s);

    if (!lead.ownerId && owner) {
      const ownerName = owner.name ?? owner.email ?? 'the owner';
      const id = await claim({
        job: 'inquiry_follow_up',
        action: 'assign_owner',
        mode,
        key: `assign:${lead.id}`,
        leadId: lead.id,
        summary: `Assign ${company} to ${ownerName}`,
        detail: { ownerId: owner.id },
      });
      if (id && mode === 'live') {
        await perform(id, async () => {
          const updated = await db
            .update(leads)
            .set({ ownerId: owner.id })
            .where(and(eq(leads.id, lead.id), isNull(leads.ownerId)))
            .returning({ id: leads.id });
          if (!updated.length) return; // someone assigned it first
          await db.insert(leadActivities).values({
            leadId: lead.id,
            type: 'system',
            body: `Koral automation assigned this lead to ${ownerName}.`,
            metadata: { automation: 'assign_owner' },
          });
          await recordAudit({
            actor: ACTOR,
            action: 'lead.assigned',
            entityType: 'lead',
            entityId: lead.id,
            metadata: { ownerId: owner.id },
          });
        });
      }
    }

    const openTasks = await db.$count(tasks, and(eq(tasks.leadId, lead.id), eq(tasks.status, 'open')));
    if (openTasks === 0) {
      const dueAt = addWorkingHours(submittedAt, s.responseHours);
      const title = `Reply to ${row.contactName ?? 'the sender'} at ${company}`.slice(0, 200);
      const id = await claim({
        job: 'inquiry_follow_up',
        action: 'create_task',
        mode,
        key: `task:${lead.id}:${lead.submissionCount}`,
        leadId: lead.id,
        summary: `Add task “${title}”, due ${formatDate(dueAt, true)}`,
        detail: { title, dueAt: dueAt.toISOString(), assigneeId: owner?.id ?? null },
      });
      if (id && mode === 'live') {
        await perform(id, async () => {
          const [task] = await db
            .insert(tasks)
            .values({
              leadId: lead.id,
              title,
              dueAt,
              priority: 'high',
              assigneeId: owner?.id ?? null,
            })
            .returning({ id: tasks.id });
          if (!lead.nextAction || lead.nextAction === DEFAULT_NEXT_ACTION) {
            await db
              .update(leads)
              .set({ nextAction: 'Reply to the inquiry', nextActionDueAt: dueAt })
              .where(eq(leads.id, lead.id));
          }
          await db.insert(leadActivities).values({
            leadId: lead.id,
            type: 'system',
            body: `Koral automation added the task “${title}”, due ${formatDate(dueAt, true)}.`,
            metadata: { automation: 'create_task', taskId: task!.id },
          });
          await recordAudit({
            actor: ACTOR,
            action: 'task.created',
            entityType: 'task',
            entityId: task!.id,
            metadata: { leadId: lead.id },
          });
        });
      }
    }
  }

  if (s.acknowledgment !== 'off' && row.contactEmail) {
    const mode: Mode = s.acknowledgment;
    const fresh = now.getTime() - submittedAt.getTime() <= ACK_FRESH_MS;
    const recent = fresh
      ? await db.$count(
          automationActions,
          and(
            eq(automationActions.leadId, lead.id),
            eq(automationActions.action, 'send_acknowledgment'),
            eq(automationActions.mode, mode),
            inArray(automationActions.status, ['running', 'done', 'previewed']),
            gte(automationActions.createdAt, new Date(now.getTime() - ACK_REPEAT_DAYS * 86_400_000)),
          ),
        )
      : 0;
    if (fresh && recent === 0) {
      const site = await getSiteSettings();
      const values = {
        firstName: firstName(row.contactName),
        company,
        founderName: site.founderName.split(/\s+/)[0] || site.businessName,
        businessName: site.businessName,
      };
      const subject = renderTemplate(s.acknowledgmentSubject, values);
      const text = renderTemplate(s.acknowledgmentBody, values);
      const to = row.contactEmail;
      const id = await claim({
        job: 'acknowledgment',
        action: 'send_acknowledgment',
        mode,
        key: `ack:${lead.id}:${lead.submissionCount}`,
        leadId: lead.id,
        summary: `Email ${values.firstName} at ${company} that their message arrived`,
        detail: { to, subject, text, replyTo: site.contactEmail },
      });
      if (id && mode === 'live') {
        await perform(id, async () => {
          if (!isEmailConfigured()) return 'Email (Resend) is not configured.';
          const sent = await sendEmail({ to: [to], subject, text, replyTo: site.contactEmail });
          if (sent.status !== 'sent') return `Email was not sent (${sent.status}).`;
          await db.insert(leadActivities).values({
            leadId: lead.id,
            type: 'email',
            body: `Koral automation emailed the acknowledgment “${subject}” to ${to}.`,
            metadata: { automation: 'send_acknowledgment', emailId: sent.id ?? null },
          });
          await recordAudit({
            actor: ACTOR,
            action: 'lead.acknowledged',
            entityType: 'lead',
            entityId: lead.id,
          });
        });
      }
    }
  }
}

/* ------------------------------------------------------------------ */
/* The schedule                                                        */
/* ------------------------------------------------------------------ */

export type AutomationTrigger = 'schedule' | 'manual';

export type AutomationRunResult = {
  paused: boolean;
  inquiriesChecked: number;
  digest: 'sent' | 'previewed' | 'failed' | 'not_due' | 'already_done' | 'off';
  outreach?: OutreachRunResult;
};

/**
 * One pass: follow up recent inquiries the contact form missed, run outreach, then the daily digest.
 * The Worker runs this every 15 minutes; Automation → Run now runs it by hand.
 */
export async function runAutomation(opts: {
  trigger: AutomationTrigger;
  now?: Date;
}): Promise<AutomationRunResult> {
  const now = opts.now ?? new Date();
  const s = await getAutomationSettings();
  const result: AutomationRunResult = { paused: s.paused, inquiriesChecked: 0, digest: 'off' };

  if (!s.paused) {
    if (s.inquiryFollowUp !== 'off' || s.acknowledgment !== 'off') {
      const since = new Date(now.getTime() - BACKSTOP_DAYS * 86_400_000);
      const recent = await getDb()
        .select({ id: leads.id })
        .from(leads)
        .where(
          and(
            eq(leads.source, 'website_form'),
            eq(leads.isDemo, false),
            isNull(leads.deletedAt),
            notInArray(leads.stage, ['won', 'lost']),
            sql`coalesce(${leads.lastSubmittedAt}, ${leads.createdAt}) >= ${since.toISOString()}`,
          ),
        )
        .orderBy(desc(leads.createdAt))
        .limit(100);
      for (const { id } of recent) {
        await followUpInquiry(id, { now, settings: s });
      }
      result.inquiriesChecked = recent.length;
    }
    // Loaded when needed: outreach builds on this file, so a static import would be circular.
    const { runOutreach } = await import('./outreach');
    result.outreach = await runOutreach(now).catch((err) => {
      log.error('outreach.run_failed', { err });
      return { mode: 'off' as const, sent: 0, previewed: 0, failed: 0, inbound: 0, note: 'error' as const };
    });
    if (s.dailyDigest !== 'off') result.digest = await runDigest(now, s, opts.trigger);
  }

  await writeHeartbeat(now, opts.trigger, result);
  return result;
}

async function runDigest(
  now: Date,
  s: AutomationSettings,
  trigger: AutomationTrigger,
): Promise<AutomationRunResult['digest']> {
  if (s.dailyDigest === 'off') return 'off';
  if (trigger === 'schedule' && businessHour(now) < s.digestHour) return 'not_due';
  const mode: Mode = s.dailyDigest;
  const key = `digest:${businessDay(now)}`;
  const db = getDb();
  const existing = await db.query.automationActions.findFirst({
    where: and(eq(automationActions.idempotencyKey, key), eq(automationActions.mode, mode)),
  });
  if (existing && (existing.status !== 'failed' || existing.attempts >= MAX_ATTEMPTS)) return 'already_done';

  const digest = await buildDigest(now, s);
  const to = await digestRecipients();
  const id = await claim({
    job: 'daily_digest',
    action: 'send_digest',
    mode,
    key,
    summary: digest.subject,
    detail: { to, subject: digest.subject, text: digest.text, counts: digest.counts },
  });
  if (!id) return 'already_done';
  if (mode === 'preview') return 'previewed';

  let outcome: AutomationRunResult['digest'] = 'failed';
  await perform(id, async () => {
    if (!isEmailConfigured()) return 'Email (Resend) is not configured.';
    if (!to.length) return 'No notification email addresses in Settings.';
    const sent = await sendEmail({ to, subject: digest.subject, text: digest.text });
    if (sent.status !== 'sent') return `Email was not sent (${sent.status}).`;
    outcome = 'sent';
    await recordAudit({ actor: ACTOR, action: 'digest.sent', entityType: 'automation', entityId: id });
  });
  return outcome;
}

export type AutomationHeartbeat = Partial<
  Record<AutomationTrigger, { at: string; result: AutomationRunResult }>
>;

async function writeHeartbeat(now: Date, trigger: AutomationTrigger, result: AutomationRunResult) {
  const patch: AutomationHeartbeat = { [trigger]: { at: now.toISOString(), result } };
  try {
    await getDb()
      .insert(siteSettings)
      .values({ key: AUTOMATION_HEARTBEAT_KEY, value: patch })
      .onConflictDoUpdate({
        target: siteSettings.key,
        set: { value: sql`${siteSettings.value} || ${JSON.stringify(patch)}::jsonb`, updatedAt: now },
      });
  } catch (err) {
    log.warn('automation.heartbeat_failed', { err });
  }
}

export async function getAutomationHeartbeat(): Promise<AutomationHeartbeat> {
  const row = await getDb().query.siteSettings.findFirst({
    where: eq(siteSettings.key, AUTOMATION_HEARTBEAT_KEY),
  });
  return (row?.value ?? {}) as AutomationHeartbeat;
}

export async function listAutomationLog(limit = 50) {
  return getDb()
    .select({ a: automationActions, leadTitle: leads.title })
    .from(automationActions)
    .leftJoin(leads, eq(leads.id, automationActions.leadId))
    .orderBy(desc(automationActions.createdAt))
    .limit(limit);
}

export async function latestDigest() {
  return getDb().query.automationActions.findFirst({
    where: eq(automationActions.action, 'send_digest'),
    orderBy: desc(automationActions.createdAt),
  });
}
