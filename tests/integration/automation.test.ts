import { and, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Before any module reads the environment: email counts as configured; fetch is mocked below.
vi.hoisted(() => {
  process.env.RESEND_API_KEY = 're_test_key';
  process.env.EMAIL_FROM = 'Koral Digital <notifications@koraldigital.com>';
});

import { POST } from '@/app/api/internal/automation/route';
import { getDb } from '@/db';
import {
  auditEvents,
  automationActions,
  leadActivities,
  leads,
  siteSettings,
  tasks,
  users,
} from '@/db/schema';
import { automationSettingsSchema, type AutomationSettings } from '@/lib/automation-schema';
import { SCHEDULE_HEADER, issueScheduleToken, revokeScheduleToken } from '@/lib/automation-trigger';
import { addWorkingHours, parseBusinessDate } from '@/lib/dates';
import { AUTOMATION_SETTINGS_KEY, getAutomationHeartbeat, runAutomation } from '@/server/automation';
import { captureInquiry } from '@/server/inquiries';
import { resetDb } from '../support/db';

const inquiry = {
  name: 'Jordan Example',
  company: 'Example Roofing LLC',
  email: 'jordan@exampleroofing.com',
  phone: '(214) 555-0100',
  industry: 'Roofing',
  topProblem: 'Leads are slow to get a response',
  message: 'We miss calls during storms.',
  consentEmail: true,
  consentSms: false,
};
const ctx = (now = Date.now()) => ({
  ip: `198.51.100.${Math.floor(Math.random() * 200) + 1}`,
  startedAt: now - 10_000,
  now,
  skipNotification: true,
});

const resend = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
const emailsSent = () => resend.mock.calls.filter(([url]) => String(url).includes('api.resend.com'));
const lastEmail = () => JSON.parse(String(emailsSent().at(-1)![1].body)) as Record<string, unknown>;

async function configure(patch: Partial<AutomationSettings>) {
  const value = automationSettingsSchema.parse(patch);
  await getDb()
    .insert(siteSettings)
    .values({ key: AUTOMATION_SETTINGS_KEY, value })
    .onConflictDoUpdate({ target: siteSettings.key, set: { value } });
}
const allLive = { inquiryFollowUp: 'live', acknowledgment: 'live', dailyDigest: 'live' } as const;

async function seedPeople() {
  const db = getDb();
  const [owner] = await db
    .insert(users)
    .values({
      descopeUserId: 'U-owner',
      email: 'nicolas@koral.test',
      name: 'Nicolas Rodriguez',
      staffRole: 'owner',
    })
    .returning();
  const [nova] = await db
    .insert(users)
    .values({
      descopeUserId: 'U-nova',
      email: 'nova@koral.test',
      name: 'Nova',
      staffRole: 'agent',
      agentOwnerId: owner!.id,
    })
    .returning();
  return { owner: owner!, nova: nova! };
}

const actions = () => getDb().select().from(automationActions);
const capture = async (now = Date.now()) => {
  const res = await captureInquiry(inquiry, ctx(now));
  if (!res.ok || !res.leadId) throw new Error('capture failed');
  return res.leadId;
};

describe('automation', () => {
  beforeEach(async () => {
    await resetDb();
    resend.mockReset();
    resend.mockImplementation(async () => new Response(JSON.stringify({ id: 'email_1' }), { status: 200 }));
    vi.stubGlobal('fetch', resend);
  });
  afterEach(() => vi.unstubAllGlobals());
  afterAll(() => {
    delete process.env.RESEND_API_KEY;
    delete process.env.EMAIL_FROM;
  });

  it('starts in preview: logs what it would do and changes nothing', async () => {
    await seedPeople();
    const leadId = await capture();
    const rows = await actions();
    expect(rows.map((r) => [r.action, r.mode, r.status]).sort()).toEqual([
      ['assign_owner', 'preview', 'previewed'],
      ['create_task', 'preview', 'previewed'],
      ['send_acknowledgment', 'preview', 'previewed'],
    ]);
    const ack = rows.find((r) => r.action === 'send_acknowledgment')!;
    expect(ack.detail).toMatchObject({ to: 'jordan@exampleroofing.com', replyTo: 'hello@koraldigital.com' });
    expect(String(ack.detail.text)).toContain('Hi Jordan,');
    expect(String(ack.detail.text)).toContain('Example Roofing LLC');
    expect(String(ack.detail.text)).toContain('Nicolas will reply');

    const lead = await getDb().query.leads.findFirst({ where: eq(leads.id, leadId) });
    expect(lead!.ownerId).toBeNull();
    expect(await getDb().$count(tasks)).toBe(0);
    expect(await getDb().$count(leadActivities)).toBe(1); // the form submission only
    expect(emailsSent()).toHaveLength(0);
  });

  it('live: assigns, adds a dated reply task and acknowledges once', async () => {
    const { owner } = await seedPeople();
    await configure(allLive);
    const submitted = parseBusinessDate('2026-12-18T16:00')!; // Friday 4 PM Central
    const leadId = await capture(submitted.getTime());

    const db = getDb();
    const lead = await db.query.leads.findFirst({ where: eq(leads.id, leadId) });
    expect(lead!.ownerId).toBe(owner.id);
    const [task] = await db.select().from(tasks).where(eq(tasks.leadId, leadId));
    expect(task).toMatchObject({
      title: 'Reply to Jordan Example at Example Roofing LLC',
      priority: 'high',
      assigneeId: owner.id,
      status: 'open',
    });
    expect(task!.dueAt!.toISOString()).toBe(addWorkingHours(submitted, 4).toISOString()); // Monday noon
    expect(lead!.nextActionDueAt!.toISOString()).toBe(task!.dueAt!.toISOString());

    expect(emailsSent()).toHaveLength(1);
    expect(lastEmail()).toMatchObject({
      to: ['jordan@exampleroofing.com'],
      reply_to: 'hello@koraldigital.com',
      subject: 'We received your message',
    });
    const types = (await db.select().from(leadActivities).where(eq(leadActivities.leadId, leadId))).map(
      (a) => a.type,
    );
    expect(types.sort()).toEqual(['email', 'form_submission', 'system', 'system']);
    const audit = (await db.select().from(auditEvents)).map((e) => e.action);
    expect(audit).toEqual(expect.arrayContaining(['lead.assigned', 'task.created', 'lead.acknowledged']));
    expect((await actions()).every((r) => r.status === 'done')).toBe(true);

    // The schedule's next pass finds nothing left to do.
    await runAutomation({ trigger: 'manual', now: new Date(submitted.getTime() + 15 * 60_000) });
    expect(await db.$count(tasks)).toBe(1);
    expect(emailsSent().filter((c) => !String(c[1].body).includes('daily digest'))).toHaveLength(1);
  });

  it('a repeat submission adds no second task and no second acknowledgment', async () => {
    await seedPeople();
    await configure(allLive);
    const first = Date.now();
    await capture(first);
    const second = await captureInquiry(inquiry, ctx(first + 60 * 60_000));
    expect(second).toMatchObject({ ok: true, deduplicated: true });
    expect(await getDb().$count(tasks)).toBe(1);
    expect(emailsSent()).toHaveLength(1);
  });

  it('never acknowledges an inquiry that is more than two hours old', async () => {
    await seedPeople();
    await configure({ inquiryFollowUp: 'off', acknowledgment: 'off', dailyDigest: 'off' });
    const submitted = Date.now();
    const leadId = await capture(submitted);
    expect(await actions()).toHaveLength(0);

    await configure({ ...allLive, dailyDigest: 'off' });
    await runAutomation({ trigger: 'manual', now: new Date(submitted + 3 * 60 * 60_000) });
    const done = (await actions()).map((r) => r.action).sort();
    expect(done).toEqual(['assign_owner', 'create_task']); // the backstop caught up, without an email
    expect(emailsSent()).toHaveLength(0);
    expect((await getDb().query.leads.findFirst({ where: eq(leads.id, leadId) }))!.ownerId).not.toBeNull();
  });

  it('pausing stops everything', async () => {
    await seedPeople();
    await configure({ ...allLive, paused: true });
    await capture();
    const result = await runAutomation({ trigger: 'manual' });
    expect(result).toMatchObject({ paused: true, inquiriesChecked: 0, digest: 'off' });
    expect(await actions()).toHaveLength(0);
    expect(await getDb().$count(tasks)).toBe(0);
    expect(emailsSent()).toHaveLength(0);
  });

  it('retries a failed acknowledgment on the next pass', async () => {
    await seedPeople();
    await configure({ ...allLive, inquiryFollowUp: 'off', dailyDigest: 'off' });
    resend.mockImplementationOnce(async () => new Response('{}', { status: 500 }));
    const submitted = Date.now();
    await capture(submitted);
    let [ack] = await actions();
    expect(ack).toMatchObject({ status: 'failed', attempts: 1 });

    await runAutomation({ trigger: 'manual', now: new Date(submitted + 15 * 60_000) });
    [ack] = await actions();
    expect(ack).toMatchObject({ status: 'done', attempts: 2 });
    expect(emailsSent()).toHaveLength(2);
  });

  describe('daily digest', () => {
    const eightAm = parseBusinessDate('2026-12-18T08:00')!;

    async function seedDay() {
      const { owner, nova } = await seedPeople();
      const db = getDb();
      const [lead] = await db
        .insert(leads)
        .values({
          title: 'Kilker Roofing',
          stage: 'contacted',
          source: 'outbound',
          // Overdue too, but it has an open task, so it must not be listed twice.
          nextAction: 'Call back',
          nextActionDueAt: new Date(eightAm.getTime() - 86_400_000),
          createdAt: new Date(eightAm.getTime() - 3_600_000),
        })
        .returning();
      await db.insert(leads).values({
        title: 'Rhino Roofing Co',
        stage: 'contacted',
        source: 'outbound',
        nextAction: 'Send pricing',
        nextActionDueAt: new Date(eightAm.getTime() - 2 * 86_400_000),
        createdAt: new Date(eightAm.getTime() - 5 * 86_400_000),
      });
      await db.insert(tasks).values({
        title: 'Call Kilker back',
        leadId: lead!.id,
        assigneeId: owner.id,
        dueAt: new Date(eightAm.getTime() - 86_400_000),
      });
      await db.insert(auditEvents).values([
        {
          actorId: nova.id,
          actorLabel: 'Nova (agent for Nicolas Rodriguez)',
          action: 'lead.created',
          entityType: 'lead',
          entityId: lead!.id,
          metadata: { via: 'mcp', tool: 'create_lead' },
          createdAt: new Date(eightAm.getTime() - 3_600_000),
        },
        {
          actorId: nova.id,
          actorLabel: 'Nova (agent for Nicolas Rodriguez)',
          action: 'agent.action',
          entityType: 'agent',
          metadata: { via: 'mcp', tool: 'create_lead' },
          createdAt: new Date(eightAm.getTime() - 3_600_000),
        },
        {
          actorId: nova.id,
          actorLabel: 'Nova (agent for Nicolas Rodriguez)',
          action: 'agent.action',
          entityType: 'agent',
          metadata: { via: 'mcp', tool: 'log_lead_activity' },
          createdAt: new Date(eightAm.getTime() - 1_800_000),
        },
        {
          actorId: nova.id,
          actorLabel: 'Nova (agent for Nicolas Rodriguez)',
          action: 'agent.action',
          entityType: 'agent',
          metadata: { via: 'mcp', tool: 'log_lead_activity' },
          createdAt: new Date(eightAm.getTime() - 1_700_000),
        },
      ]);
      return lead!;
    }

    it('waits for the digest hour, then previews the day without emailing', async () => {
      const lead = await seedDay();
      expect(
        (await runAutomation({ trigger: 'schedule', now: parseBusinessDate('2026-12-18T06:45')! })).digest,
      ).toBe('not_due');

      expect((await runAutomation({ trigger: 'schedule', now: eightAm })).digest).toBe('previewed');
      const [row] = await getDb()
        .select()
        .from(automationActions)
        .where(eq(automationActions.action, 'send_digest'));
      const text = String(row!.detail.text);
      expect(row!.summary).toContain('2 overdue');
      expect(text).toContain('Overdue next step: Rhino Roofing Co: Send pricing, due Dec 16, 2026, 8:00 AM');
      expect(text).not.toContain('Overdue next step: Kilker');
      expect(text).toContain(
        'Overdue task: Call Kilker back (Kilker Roofing), due Dec 17, 2026, 8:00 AM, Nicolas Rodriguez',
      );
      expect(text).toContain(`/app/leads/${lead.id}`);
      expect(text).toContain('Kilker Roofing: added by Nova (agent for Nicolas Rodriguez)');
      expect(text).toContain('Nova (agent for Nicolas Rodriguez): 2 notes logged, 1 lead added.');
      expect(text).toContain('Nothing was sent to a client through Koral.');
      expect(text).toContain('New 0 · Contacted 2');
      expect(emailsSent()).toHaveLength(0);

      expect(
        (await runAutomation({ trigger: 'schedule', now: new Date(eightAm.getTime() + 15 * 60_000) })).digest,
      ).toBe('already_done');
    });

    it('live: emails the notification addresses once a day', async () => {
      await seedDay();
      await configure({ dailyDigest: 'live', inquiryFollowUp: 'off', acknowledgment: 'off' });
      expect((await runAutomation({ trigger: 'schedule', now: eightAm })).digest).toBe('sent');
      expect(
        (await runAutomation({ trigger: 'schedule', now: new Date(eightAm.getTime() + 30 * 60_000) })).digest,
      ).toBe('already_done');
      expect(emailsSent()).toHaveLength(1);
      expect(lastEmail()).toMatchObject({ to: ['hello@koraldigital.com'] });
      expect(String(lastEmail().subject)).toMatch(
        /^Koral daily digest, Dec 18, 2026: 2 overdue, 1 new lead$/,
      );
      const sent = await getDb().select().from(auditEvents).where(eq(auditEvents.action, 'digest.sent'));
      expect(sent).toHaveLength(1);
    });
  });

  describe('scheduled route', () => {
    it('answers 404 to anything without a live schedule token', async () => {
      const res = await POST(
        new Request('https://koraldigital.com/api/internal/automation', { method: 'POST' }),
      );
      expect(res.status).toBe(404);
      const forged = await POST(
        new Request('https://koraldigital.com/api/internal/automation', {
          method: 'POST',
          headers: { [SCHEDULE_HEADER]: crypto.randomUUID() },
        }),
      );
      expect(forged.status).toBe(404);
      expect(await getAutomationHeartbeat()).toEqual({});
    });

    it('runs a pass for the Worker schedule and records the heartbeat', async () => {
      await seedPeople();
      const token = issueScheduleToken();
      try {
        const res = await POST(
          new Request('https://koraldigital.com/api/internal/automation', {
            method: 'POST',
            headers: { [SCHEDULE_HEADER]: token },
          }),
        );
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ ok: true, paused: false });
      } finally {
        revokeScheduleToken(token);
      }
      const beat = await getAutomationHeartbeat();
      expect(beat.schedule?.at).toBeTruthy();
      expect(await getDb().$count(siteSettings, and(eq(siteSettings.key, 'automation_heartbeat')))).toBe(1);
    });
  });
});
