import 'server-only';
import { and, asc, eq, gte, inArray, isNull, lt, notInArray, sql } from 'drizzle-orm';
import { getDb } from '@/db';
import {
  auditEvents,
  automationActions,
  companies,
  leads,
  outreachEnrollments,
  outreachMessages,
  outreachSuppressions,
  siteSettings,
  tasks,
  users,
} from '@/db/schema';
import type { AutomationSettings } from '@/lib/automation-schema';
import { endOfBusinessDay } from '@/lib/dates';
import { siteUrl } from '@/lib/env';
import { LEAD_STAGES } from '@/lib/labels';
import { getSiteSettings } from '@/lib/settings';
import { formatDate, titleCase } from '@/lib/utils';

const LIST_LIMIT = 15;
/**
 * The outer query's lead id, spelled out: Drizzle leaves columns unqualified in a one-table
 * query, and inside a subquery a bare "id" would mean the subquery's own table.
 */
const LEAD_ID = sql.raw('"leads"."id"');

/** Agent MCP tools, as the digest names them: [one, many]. Unknown tools show their own name. */
const TOOL_LABELS: Record<string, [string, string]> = {
  create_lead: ['lead added', 'leads added'],
  update_lead: ['lead updated', 'leads updated'],
  move_lead_stage: ['stage change', 'stage changes'],
  log_lead_activity: ['note logged', 'notes logged'],
  schedule_meeting: ['meeting scheduled', 'meetings scheduled'],
  create_task: ['task added', 'tasks added'],
  set_task_status: ['task updated', 'tasks updated'],
  draft_proposal: ['proposal drafted', 'proposals drafted'],
  update_proposal_draft: ['proposal edit', 'proposal edits'],
  add_proposal_item: ['proposal item added', 'proposal items added'],
  add_milestone: ['milestone added', 'milestones added'],
  set_milestone_status: ['milestone updated', 'milestones updated'],
  add_ticket_note: ['ticket note', 'ticket notes'],
  update_ticket: ['ticket updated', 'tickets updated'],
  reply_to_ticket: ['client ticket reply', 'client ticket replies'],
  send_proposal: ['proposal sent to a client', 'proposals sent to clients'],
  post_client_update: ['client update posted', 'client updates posted'],
  draft_outreach: ['cold email sequence drafted', 'cold email sequences drafted'],
  stop_outreach: ['sequence stopped', 'sequences stopped'],
  record_opt_out: ['opt-out recorded', 'opt-outs recorded'],
  save_article: ['article draft saved', 'article drafts saved'],
  publish_article: ['article published', 'articles published'],
};
/** Tools that reach a client. The digest says so when an agent used none of them. */
const CLIENT_FACING_TOOLS = ['reply_to_ticket', 'send_proposal', 'post_client_update'];

const ACTION_LABELS: Record<string, [string, string]> = {
  assign_owner: ['lead assigned', 'leads assigned'],
  create_task: ['reply task added', 'reply tasks added'],
  send_acknowledgment: ['acknowledgment emailed', 'acknowledgments emailed'],
  send_digest: ['digest', 'digests'],
};

const count = (n: number, [one, many]: [string, string]) => `${n} ${n === 1 ? one : many}`;
const bullet = (s: string) => `• ${s}`;
const leadUrl = (id: string) => `${siteUrl()}/app/leads/${id}`;

export async function digestRecipients(): Promise<string[]> {
  const fromEnv = (process.env.LEAD_NOTIFICATION_EMAILS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return fromEnv.length ? fromEnv : (await getSiteSettings()).notificationEmails;
}

export type Digest = {
  subject: string;
  text: string;
  counts: { overdue: number; dueToday: number; newLeads: number; agentActions: number; failed: number };
};

/** The daily email: what needs a person today, what arrived, what agents and automation did. */
export async function buildDigest(now: Date, s: AutomationSettings): Promise<Digest> {
  const db = getDb();
  const dayAgo = new Date(now.getTime() - 86_400_000);
  const endOfToday = endOfBusinessDay(now);
  const real = and(eq(leads.isDemo, false), isNull(leads.deletedAt));
  const open = notInArray(leads.stage, ['won', 'lost']);

  const taskColumns = {
    id: tasks.id,
    title: tasks.title,
    dueAt: tasks.dueAt,
    leadId: tasks.leadId,
    company: sql<string | null>`coalesce(${companies.name}, ${leads.title})`,
    assignee: users.name,
  };
  const openTasks = (when: ReturnType<typeof and>) =>
    db
      .select(taskColumns)
      .from(tasks)
      .leftJoin(leads, eq(leads.id, tasks.leadId))
      .leftJoin(companies, eq(companies.id, leads.companyId))
      .leftJoin(users, eq(users.id, tasks.assigneeId))
      .where(and(eq(tasks.status, 'open'), when))
      .orderBy(asc(tasks.dueAt))
      .limit(50);

  const [overdueTasks, dueToday, staleLeads, newLeads, agentRows, stageRows, automationRows] =
    await Promise.all([
      openTasks(lt(tasks.dueAt, now)),
      openTasks(and(gte(tasks.dueAt, now), lt(tasks.dueAt, endOfToday))),
      // Overdue next steps on leads with no open task (a lead with one shows above).
      db
        .select({
          id: leads.id,
          title: leads.title,
          nextAction: leads.nextAction,
          due: leads.nextActionDueAt,
        })
        .from(leads)
        .where(
          and(
            real,
            open,
            lt(leads.nextActionDueAt, now),
            sql`not exists (select 1 from ${tasks} where ${tasks.leadId} = ${LEAD_ID} and ${tasks.status} = 'open')`,
          ),
        )
        .orderBy(asc(leads.nextActionDueAt))
        .limit(50),
      db
        .select({
          id: leads.id,
          title: leads.title,
          source: leads.source,
          createdBy: sql<string | null>`(
            select ${auditEvents.actorLabel} from ${auditEvents}
            where ${auditEvents.entityId} = ${LEAD_ID}::text
              and ${auditEvents.action} in ('lead.created', 'lead.created_from_form')
            order by ${auditEvents.createdAt} limit 1)`,
        })
        .from(leads)
        .where(and(real, gte(leads.createdAt, dayAgo)))
        .orderBy(asc(leads.createdAt))
        .limit(100),
      db
        .select({
          agent: auditEvents.actorLabel,
          tool: sql<string>`coalesce(${auditEvents.metadata}->>'tool', 'other')`,
          n: sql<number>`count(*)::int`,
        })
        .from(auditEvents)
        .innerJoin(users, eq(users.id, auditEvents.actorId))
        .where(
          and(
            eq(users.staffRole, 'agent'),
            eq(auditEvents.action, 'agent.action'),
            gte(auditEvents.createdAt, dayAgo),
          ),
        )
        .groupBy(auditEvents.actorLabel, sql`coalesce(${auditEvents.metadata}->>'tool', 'other')`),
      db
        .select({ stage: leads.stage, n: sql<number>`count(*)::int` })
        .from(leads)
        .where(and(real, open))
        .groupBy(leads.stage),
      db
        .select({
          action: automationActions.action,
          mode: automationActions.mode,
          status: automationActions.status,
          summary: automationActions.summary,
          error: automationActions.error,
        })
        .from(automationActions)
        .where(
          and(
            gte(automationActions.createdAt, dayAgo),
            inArray(automationActions.action, ['assign_owner', 'create_task', 'send_acknowledgment']),
          ),
        ),
    ]);

  const lines: string[] = [];
  const section = (title: string, body: string[]) => {
    lines.push('', title.toUpperCase(), ...body);
  };
  const more = (shown: number, total: number) =>
    total > shown ? [`  …and ${total - shown} more in Koral.`] : [];

  lines.push(`Koral for ${formatDate(now)}.`);

  const needs: string[] = [];
  for (const t of overdueTasks.slice(0, LIST_LIMIT)) {
    needs.push(
      bullet(
        `Overdue task: ${t.title}${t.company ? ` (${t.company})` : ''}, due ${formatDate(t.dueAt, true)}${t.assignee ? `, ${t.assignee}` : ''}`,
      ),
    );
    if (t.leadId) needs.push(`  ${leadUrl(t.leadId)}`);
  }
  for (const l of staleLeads.slice(0, Math.max(0, LIST_LIMIT - overdueTasks.length))) {
    needs.push(
      bullet(
        `Overdue next step: ${l.title}: ${l.nextAction ?? 'no next step written'}, due ${formatDate(l.due, true)}`,
      ),
    );
    needs.push(`  ${leadUrl(l.id)}`);
  }
  const overdue = overdueTasks.length + staleLeads.length;
  section(
    'Needs you',
    needs.length ? [...needs, ...more(Math.min(overdue, LIST_LIMIT), overdue)] : ['Nothing is overdue.'],
  );

  if (dueToday.length) {
    section('Due later today', [
      ...dueToday
        .slice(0, LIST_LIMIT)
        .map((t) => bullet(`${t.title}${t.company ? ` (${t.company})` : ''}, ${formatDate(t.dueAt, true)}`)),
      ...more(LIST_LIMIT, dueToday.length),
    ]);
  }

  if (newLeads.length) {
    section('New leads in the last 24 hours', [
      ...newLeads.slice(0, LIST_LIMIT).map((l) => {
        const how = l.source === 'website_form' ? 'website inquiry' : `added by ${l.createdBy ?? 'staff'}`;
        return bullet(`${l.title}: ${how}`);
      }),
      ...more(LIST_LIMIT, newLeads.length),
    ]);
  }

  const agentActions = agentRows.reduce((sum, r) => sum + r.n, 0);
  if (agentRows.length) {
    const byAgent = new Map<string, { tool: string; n: number }[]>();
    for (const r of agentRows) byAgent.set(r.agent, [...(byAgent.get(r.agent) ?? []), r]);
    const body: string[] = [];
    for (const [agent, rows] of byAgent) {
      const parts = rows
        .sort((a, b) => b.n - a.n)
        .map((r) => count(r.n, TOOL_LABELS[r.tool] ?? [r.tool, r.tool]));
      body.push(bullet(`${agent}: ${parts.join(', ')}.`));
      if (!rows.some((r) => CLIENT_FACING_TOOLS.includes(r.tool))) {
        body.push('  Nothing was sent to a client through Koral.');
      }
    }
    section('Agents in the last 24 hours', body);
  }

  const stageCount = new Map(stageRows.map((r) => [r.stage, r.n]));
  section('Open pipeline', [
    LEAD_STAGES.filter((st) => st.value !== 'won' && st.value !== 'lost')
      .map((st) => `${st.label} ${stageCount.get(st.value) ?? 0}`)
      .join(' · '),
  ]);

  const tally = (mode: string, status: string) => {
    const by = new Map<string, number>();
    for (const r of automationRows) {
      if (r.mode === mode && r.status === status) by.set(r.action, (by.get(r.action) ?? 0) + 1);
    }
    return [...by].map(([action, n]) => count(n, ACTION_LABELS[action] ?? [action, action]));
  };
  const done = tally('live', 'done');
  const previewed = tally('preview', 'previewed');
  const failed = automationRows.filter((r) => r.status === 'failed');
  const auto: string[] = [];
  if (done.length) auto.push(bullet(`Done: ${done.join(', ')}.`));
  if (previewed.length)
    auto.push(bullet(`Preview only, nothing was changed or sent: ${previewed.join(', ')}.`));
  for (const f of failed.slice(0, 5)) auto.push(bullet(`Failed: ${f.summary}. ${f.error ?? ''}`.trim()));
  const modes = `Inquiry follow-up ${titleCase(s.inquiryFollowUp)}, acknowledgment ${titleCase(s.acknowledgment)}, digest ${titleCase(s.dailyDigest)}.`;
  section('Automation', [
    ...(auto.length ? auto : [bullet('Nothing to do in the last 24 hours.')]),
    bullet(modes),
  ]);

  const outreach = await outreachSection(dayAgo);
  if (outreach.lines.length) section('Outreach', outreach.lines);

  lines.push('', `Open Koral: ${siteUrl()}/app`, `Automation settings and log: ${siteUrl()}/app/automation`);

  const subjectBits = [overdue ? `${overdue} overdue` : 'nothing overdue'];
  if (newLeads.length) subjectBits.push(`${newLeads.length} new ${newLeads.length === 1 ? 'lead' : 'leads'}`);
  if (outreach.replies)
    subjectBits.push(`${outreach.replies} ${outreach.replies === 1 ? 'reply' : 'replies'}`);
  if (failed.length) subjectBits.push(`${failed.length} failed`);

  return {
    subject: `Koral daily digest, ${formatDate(now)}: ${subjectBits.join(', ')}`,
    text: lines.join('\n'),
    counts: {
      overdue,
      dueToday: dueToday.length,
      newLeads: newLeads.length,
      agentActions,
      failed: failed.length,
    },
  };
}

/** Cold outreach in the last day. Empty until outreach has been used. */
async function outreachSection(dayAgo: Date): Promise<{ lines: string[]; replies: number }> {
  const db = getDb();
  const [replied, sent, blocked, pending, failed, mailbox, ever] = await Promise.all([
    db
      .select({
        leadId: outreachEnrollments.leadId,
        name: outreachEnrollments.contactName,
        company: outreachEnrollments.companyName,
      })
      .from(outreachEnrollments)
      .where(and(eq(outreachEnrollments.status, 'replied'), gte(outreachEnrollments.endedAt, dayAgo)))
      .orderBy(asc(outreachEnrollments.endedAt)),
    db.$count(outreachMessages, gte(outreachMessages.sentAt, dayAgo)),
    db
      .select({ reason: outreachSuppressions.reason, n: sql<number>`count(*)::int` })
      .from(outreachSuppressions)
      .where(gte(outreachSuppressions.createdAt, dayAgo))
      .groupBy(outreachSuppressions.reason),
    db.$count(outreachEnrollments, eq(outreachEnrollments.status, 'pending_approval')),
    db.$count(outreachMessages, eq(outreachMessages.status, 'failed')),
    db.query.siteSettings.findFirst({ where: eq(siteSettings.key, 'outreach_mailbox') }),
    db.$count(outreachEnrollments),
  ]);
  const box = mailbox?.value as { status?: string; email?: string } | undefined;
  if (!ever && !box) return { lines: [], replies: 0 };
  const lines: string[] = [];
  if (box?.status === 'needs_reconnect') {
    lines.push(bullet(`The outreach mailbox (${box.email}) needs reconnecting, so nothing is being sent.`));
    lines.push(`  ${siteUrl()}/app/outreach`);
  }
  for (const r of replied.slice(0, LIST_LIMIT)) {
    lines.push(bullet(`${r.name} at ${r.company} replied. Answer from the outreach mailbox.`));
    lines.push(`  ${leadUrl(r.leadId)}`);
  }
  const by = new Map(blocked.map((b) => [b.reason, b.n]));
  const optOuts = (by.get('unsubscribed') ?? 0) + (by.get('asked_to_stop') ?? 0);
  const facts = [count(sent, ['email sent', 'emails sent'])];
  if (optOuts) facts.push(count(optOuts, ['opt-out', 'opt-outs']));
  if (by.get('bounced')) facts.push(count(by.get('bounced')!, ['bounce', 'bounces']));
  lines.push(bullet(`${facts.join(', ')}.`));
  if (pending) {
    lines.push(bullet(`${count(pending, ['draft is', 'drafts are'])} waiting for your approval.`));
    lines.push(`  ${siteUrl()}/app/outreach`);
  }
  if (failed) lines.push(bullet(`${count(failed, ['email', 'emails'])} failed to send. See Outreach.`));
  return { lines, replies: replied.length };
}
