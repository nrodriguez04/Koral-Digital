import { and, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Before any module reads the environment: Resend and Google count as configured.
vi.hoisted(() => {
  process.env.RESEND_API_KEY = 're_test_key';
  process.env.EMAIL_FROM = 'Koral Digital <notifications@koraldigital.com>';
  process.env.GOOGLE_OAUTH_CLIENT_ID = 'client-id.apps.googleusercontent.com';
  process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'client-secret';
});

import { GET as unsubscribeGet, POST as unsubscribePost } from '@/app/api/unsubscribe/[token]/route';
import { getDb } from '@/db';
import {
  auditEvents,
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
  type User,
} from '@/db/schema';
import type { StaffActor } from '@/lib/auth/guards';
import { defaultAutomationSettings } from '@/lib/automation-schema';
import { addBusinessDays, addWorkingHours, parseBusinessDate } from '@/lib/dates';
import { outreachSettingsSchema, type OutreachSettings } from '@/lib/outreach-schema';
import { buildDigest } from '@/server/digest';
import { connectGoogleMailbox, getMailbox, GMAIL_SCOPES } from '@/server/gmail';
import {
  approveEnrollment,
  draftOutreach,
  OUTREACH_SETTINGS_KEY,
  retryMessage,
  runOutreach,
  suppress,
  unsubscribeToken,
} from '@/server/outreach';
import { resetDb } from '../support/db';

/* ---------- A fake Google and Resend ---------- */

const GMAIL = 'https://gmail.googleapis.com/gmail/v1/users/me';
type InboxMessage = {
  id: string;
  threadId: string;
  from: string;
  subject: string;
  snippet: string;
  headers?: Record<string, string>;
};
const google = {
  tokenError: null as null | { status: number; error: string },
  sendStatus: 200,
  sent: [] as { id: string; threadId: string; raw: string; requestedThread?: string }[],
  inbox: [] as InboxMessage[],
  scope: GMAIL_SCOPES.join(' '),
};
const emails: { to: string[]; subject: string; text: string }[] = [];
const json = (body: unknown, status = 200) => Response.json(body, { status });

async function fakeFetch(input: RequestInfo | URL, init: RequestInit = {}) {
  const url = String(input instanceof Request ? input.url : input);
  if (url === 'https://oauth2.googleapis.com/token') {
    const body = new URLSearchParams(String(init.body));
    if (google.tokenError) return json(google.tokenError, google.tokenError.status);
    if (body.get('grant_type') === 'authorization_code') {
      return json({ access_token: 'at-1', refresh_token: 'rt-1', expires_in: 3600, scope: google.scope });
    }
    return json({ access_token: 'at-2', expires_in: 3600 });
  }
  if (url.startsWith('https://oauth2.googleapis.com/revoke')) return json({});
  if (url === `${GMAIL}/profile`) return json({ emailAddress: 'Nicolas@TryKoral.com' });
  if (url === `${GMAIL}/messages/send`) {
    if (google.sendStatus !== 200) return new Response('{"error":"nope"}', { status: google.sendStatus });
    const b = JSON.parse(String(init.body)) as { raw: string; threadId?: string };
    const n = google.sent.length + 1;
    const sent = {
      id: `sent-${n}`,
      threadId: b.threadId ?? `thread-${n}`,
      raw: Buffer.from(b.raw, 'base64url').toString('utf8'),
      requestedThread: b.threadId,
    };
    google.sent.push(sent);
    return json({ id: sent.id, threadId: sent.threadId });
  }
  if (url.startsWith(`${GMAIL}/messages?`)) {
    return json({ messages: google.inbox.map((m) => ({ id: m.id, threadId: m.threadId })) });
  }
  const get = /\/messages\/([^/?]+)\?/.exec(url);
  if (get) {
    const id = decodeURIComponent(get[1]!);
    const s = google.sent.find((x) => x.id === id);
    if (s)
      return json({
        threadId: s.threadId,
        payload: { headers: [{ name: 'Message-ID', value: `<${id}@mail.gmail.com>` }] },
      });
    const m = google.inbox.find((x) => x.id === id);
    if (m) {
      const headers = [
        { name: 'From', value: m.from },
        { name: 'Subject', value: m.subject },
        ...Object.entries(m.headers ?? {}).map(([name, value]) => ({ name, value })),
      ];
      return json({ threadId: m.threadId, snippet: m.snippet, payload: { headers } });
    }
    return new Response('not found', { status: 404 });
  }
  if (url.includes('api.resend.com')) {
    emails.push(JSON.parse(String(init.body)));
    return json({ id: 'email_1' });
  }
  throw new Error(`Unexpected request: ${url}`);
}

/* ---------- People, leads and settings ---------- */

const at = (s: string) => parseBusinessDate(s)!;
// Wednesday 13 January 2027, 10 AM Central.
const WED_10 = at('2027-01-13T10:00');

let owner: User;
let nova: User;
const asStaff = (u: User): StaffActor => ({
  user: u,
  staffRole: u.staffRole!,
  memberships: [],
  authMethod: 'descope',
  actingFor: u.staffRole === 'agent' ? 'Nicolas Rodriguez' : undefined,
});

async function seedPeople() {
  const db = getDb();
  [owner] = await db
    .insert(users)
    .values({
      descopeUserId: 'U-owner',
      email: 'nicolas@koral.test',
      name: 'Nicolas Rodriguez',
      staffRole: 'owner',
    })
    .returning();
  [nova] = await db
    .insert(users)
    .values({
      descopeUserId: 'U-nova',
      email: 'nova@koral.test',
      name: 'Nova',
      staffRole: 'agent',
      agentOwnerId: owner!.id,
    })
    .returning();
}

async function prospect(name: string, email: string, source: 'outbound' | 'website_form' = 'outbound') {
  const db = getDb();
  const company = `${name.split(' ')[1]} Roofing`;
  const [c] = await db
    .insert(companies)
    .values({ name: company, normalizedName: company.toLowerCase() })
    .returning();
  const [p] = await db.insert(contacts).values({ companyId: c!.id, fullName: name, email }).returning();
  const [l] = await db
    .insert(leads)
    .values({ title: company, source, companyId: c!.id, contactId: p!.id, ownerId: owner.id })
    .returning();
  return l!.id;
}

async function configure(patch: Partial<OutreachSettings>) {
  const value = outreachSettingsSchema.parse(patch);
  await getDb()
    .insert(siteSettings)
    .values({ key: OUTREACH_SETTINGS_KEY, value })
    .onConflictDoUpdate({ target: siteSettings.key, set: { value } });
}
const LIVE = { sending: 'live', postalAddress: 'PO Box 123, Frisco, TX 75034' } as const;

const steps = (n = 3) =>
  [
    {
      subject: 'Storm-season calls',
      body: 'Hi Pat, three of your reviews mention slow callbacks after storms. How do you handle the overflow today?',
    },
    {
      body: 'Hi Pat, following up on storm-season calls. Would a 15-minute look at your missed calls be useful?',
    },
    {
      body: 'Hi Pat, last note from me. If storm calls are handled, I will leave you be. Thanks for reading.',
    },
  ].slice(0, n);

async function approvedSequence(leadId: string, now = WED_10) {
  const d = await draftOutreach(
    asStaff(nova),
    { leadId, researchNotes: 'Reviews mention slow callbacks.', steps: steps() },
    now,
  );
  if (!d.ok) throw new Error(d.error);
  const a = await approveEnrollment(asStaff(owner), d.id, null, now);
  if (!a.ok) throw new Error(a.error);
  return d.id;
}

const enrollment = async (id: string) =>
  (await getDb().query.outreachEnrollments.findFirst({ where: eq(outreachEnrollments.id, id) }))!;
const messages = (id: string) =>
  getDb()
    .select()
    .from(outreachMessages)
    .where(eq(outreachMessages.enrollmentId, id))
    .orderBy(outreachMessages.step);

beforeEach(async () => {
  await resetDb();
  await seedPeople();
  google.tokenError = null;
  google.sendStatus = 200;
  google.sent = [];
  google.inbox = [];
  google.scope = GMAIL_SCOPES.join(' ');
  emails.length = 0;
  vi.stubGlobal('fetch', vi.fn(fakeFetch));
});
afterEach(() => vi.unstubAllGlobals());
afterAll(() => {
  for (const k of ['RESEND_API_KEY', 'EMAIL_FROM', 'GOOGLE_OAUTH_CLIENT_ID', 'GOOGLE_OAUTH_CLIENT_SECRET'])
    delete process.env[k];
});

/* ---------- Drafting ---------- */

describe('drafting and approval', () => {
  it('lets an agent draft and an owner approve with edits', async () => {
    const leadId = await prospect('Pat Oak', 'pat@oakroofing.test');
    const d = await draftOutreach(
      asStaff(nova),
      { leadId, researchNotes: 'Slow callbacks.', steps: steps() },
      WED_10,
    );
    expect(d).toMatchObject({ ok: true, status: 'pending_approval' });
    if (!d.ok) return;
    const drafted = await messages(d.id);
    expect(drafted.map((m) => [m.step, m.subject, m.status])).toEqual([
      [1, 'Storm-season calls', 'draft'],
      [2, 'Re: Storm-season calls', 'draft'],
      [3, 'Re: Storm-season calls', 'draft'],
    ]);

    const edited =
      'Hi Pat, I read your reviews: three mention slow callbacks after storms. What happens to those calls now?';
    expect(
      await approveEnrollment(
        asStaff(owner),
        d.id,
        [{ step: 1, subject: 'Your storm callbacks', body: edited }],
        WED_10,
      ),
    ).toEqual({ ok: true });
    expect(await enrollment(d.id)).toMatchObject({ status: 'active', approvedById: owner.id });
    const approved = await messages(d.id);
    expect(approved.map((m) => [m.subject, m.status])).toEqual([
      ['Your storm callbacks', 'scheduled'],
      ['Re: Your storm callbacks', 'draft'],
      ['Re: Your storm callbacks', 'draft'],
    ]);
    expect(approved[0]!.body).toBe(edited);
    expect((await approveEnrollment(asStaff(owner), d.id, null, WED_10)).ok).toBe(false);
    const audit = await getDb().select().from(auditEvents).where(eq(auditEvents.entityId, d.id));
    expect(audit.map((a) => a.action).sort()).toEqual(['outreach.approved', 'outreach.drafted']);
  });

  it('refuses drafts that would break the rules', async () => {
    const draft = (leadId: string, over: Partial<Parameters<typeof draftOutreach>[1]> = {}) =>
      draftOutreach(asStaff(nova), { leadId, researchNotes: '', steps: steps(), ...over }, WED_10);
    const oak = await prospect('Pat Oak', 'pat@oakroofing.test');
    const err = async (p: ReturnType<typeof draft>) => {
      const r = await p;
      return r.ok ? 'accepted' : r.error;
    };

    expect(
      await err(
        draft(oak, {
          steps: [
            { subject: 'Hi', body: 'Hi [First Name], quick question about {{company}} and your calls.' },
          ],
        }),
      ),
    ).toContain('template text');
    await configure({ followUpDays: [3] });
    expect(await err(draft(oak))).toContain('at most 2 emails');
    await configure({});
    expect(await err(draft(oak, { country: 'CA' }))).toContain('limited to US');
    expect(await err(draft(await prospect('Jo Inbound', 'jo@inbound.test', 'website_form')))).toContain(
      'website',
    );

    await suppress('blocked.test', 'manual');
    expect(await err(draft(await prospect('Lee Blocked', 'lee@blocked.test')))).toContain('blocked by Koral');

    expect((await draft(oak)).ok).toBe(true);
    expect(await err(draft(oak))).toContain('waiting for approval');
    expect(await err(draft(await prospect('Sam Oak', 'sam@oakroofing.test')))).toContain(
      'Someone else at oakroofing.test',
    );
    // Shared mail domains say nothing about the company.
    expect((await draft(await prospect('Al Gmail', 'al.roofs@gmail.com'))).ok).toBe(true);
    expect((await draft(await prospect('Bo Gmail', 'bo.roofs@gmail.com'))).ok).toBe(true);
  });
});

/* ---------- Sending ---------- */

describe('sending', () => {
  it('previews once inside the sending hours and sends nothing', async () => {
    await approvedSequence(await prospect('Pat Oak', 'pat@oakroofing.test'));
    expect(await runOutreach(at('2027-01-13T07:00'))).toMatchObject({ note: 'outside_hours', previewed: 0 });
    expect(await runOutreach(at('2027-01-16T10:00'))).toMatchObject({ note: 'outside_hours' }); // Saturday
    expect(await runOutreach(WED_10)).toMatchObject({ mode: 'preview', previewed: 1, sent: 0 });
    expect(await runOutreach(at('2027-01-13T10:15'))).toMatchObject({ previewed: 0 });
    expect(google.sent).toEqual([]);
    const log = await getDb().select().from(automationActions);
    expect(log.map((r) => [r.action, r.mode, r.status, r.summary])).toEqual([
      ['send_email', 'preview', 'previewed', 'Would send email 1 to Pat Oak at Oak Roofing'],
    ]);
  });

  it('waits for a mailbox and a postal address before sending live', async () => {
    await approvedSequence(await prospect('Pat Oak', 'pat@oakroofing.test'));
    await configure({ sending: 'live' });
    expect(await runOutreach(WED_10)).toMatchObject({ note: 'no_mailbox', sent: 0 });
    expect(await connectGoogleMailbox('code-1', owner.id)).toEqual({
      ok: true,
      email: 'nicolas@trykoral.com',
    });
    expect(await runOutreach(WED_10)).toMatchObject({ note: 'no_postal_address', sent: 0 });
    expect(google.sent).toEqual([]);
  });

  it('refuses a mailbox connected without both permissions', async () => {
    google.scope = GMAIL_SCOPES[0]!;
    expect(await connectGoogleMailbox('code-1', owner.id)).toMatchObject({ ok: false });
    expect(await getMailbox()).toBeNull();
  });

  it('sends the first email signed, with an address and a way out, then schedules the follow-up', async () => {
    await configure(LIVE);
    await connectGoogleMailbox('code-1', owner.id);
    const leadId = await prospect('Pat Oak', 'pat@oakroofing.test');
    const id = await approvedSequence(leadId);
    expect(await runOutreach(WED_10)).toMatchObject({ mode: 'live', sent: 1, failed: 0 });

    const [mail] = google.sent;
    expect(mail!.requestedThread).toBeUndefined();
    expect(mail!.raw).toContain('From: Nicolas Rodriguez <nicolas@trykoral.com>');
    expect(mail!.raw).toContain('To: pat@oakroofing.test');
    expect(mail!.raw).toContain('Subject: Storm-season calls');
    expect(mail!.raw).toContain(
      `List-Unsubscribe: <https://koraldigital.com/api/unsubscribe/${unsubscribeToken(id)}>`,
    );
    expect(mail!.raw).toContain('List-Unsubscribe-Post: List-Unsubscribe=One-Click');
    expect(mail!.raw).toContain('PO Box 123, Frisco, TX 75034');
    expect(mail!.raw).toContain(
      `unsubscribe here: https://koraldigital.com/unsubscribe/${unsubscribeToken(id)}`,
    );

    expect(await enrollment(id)).toMatchObject({
      threadId: 'thread-1',
      firstMessageId: '<sent-1@mail.gmail.com>',
    });
    const [first, second, third] = await messages(id);
    expect(first).toMatchObject({ status: 'sent', providerMessageId: 'sent-1', sentAt: WED_10 });
    // Three business days later, at the start of the sending hours: Monday the 18th, 9 AM.
    expect(second).toMatchObject({ status: 'scheduled', scheduledFor: at('2027-01-18T09:00') });
    expect(third!.status).toBe('draft');
    const lead = await getDb().query.leads.findFirst({ where: eq(leads.id, leadId) });
    expect(lead!.stage).toBe('contacted');
    const timeline = await getDb().select().from(leadActivities).where(eq(leadActivities.leadId, leadId));
    expect(timeline.map((a) => a.body)).toContain(
      'Cold email 1 sent to pat@oakroofing.test: “Storm-season calls”.',
    );
    const log = await getDb().select().from(automationActions);
    expect(log.map((r) => [r.action, r.status, r.summary])).toEqual([
      ['send_email', 'done', 'Sent email 1 to Pat Oak at Oak Roofing'],
    ]);
  });

  it('follows up in the same thread, then finishes', async () => {
    await configure(LIVE);
    await connectGoogleMailbox('code-1', owner.id);
    const id = await approvedSequence(await prospect('Pat Oak', 'pat@oakroofing.test'));
    await runOutreach(WED_10);
    expect(await runOutreach(at('2027-01-15T10:00'))).toMatchObject({ sent: 0 }); // not due yet
    await runOutreach(at('2027-01-18T09:00'));
    const followUp = google.sent[1]!;
    expect(followUp.requestedThread).toBe('thread-1');
    expect(followUp.raw).toContain('Subject: Re: Storm-season calls');
    expect(followUp.raw).toContain('In-Reply-To: <sent-1@mail.gmail.com>');
    expect(followUp.raw).toContain('References: <sent-1@mail.gmail.com>');
    const third = (await messages(id))[2]!;
    expect(third.scheduledFor).toEqual(addBusinessDays(at('2027-01-18T09:00'), 5, 9));
    await runOutreach(third.scheduledFor!);
    expect(google.sent).toHaveLength(3);
    expect(await enrollment(id)).toMatchObject({ status: 'completed', endReason: 'Every email was sent.' });
  });

  it('keeps to the daily limit and the per-run limit', async () => {
    await configure({ ...LIVE, dailyCap: 3, perRun: 2 });
    await connectGoogleMailbox('code-1', owner.id);
    for (const [name, email] of [
      ['Pat Oak', 'pat@oak.test'],
      ['Lee Elm', 'lee@elm.test'],
      ['Sam Ash', 'sam@ash.test'],
      ['Jo Fir', 'jo@fir.test'],
    ]) {
      await approvedSequence(await prospect(name!, email!));
    }
    expect(await runOutreach(WED_10)).toMatchObject({ sent: 2 });
    expect(await runOutreach(at('2027-01-13T10:15'))).toMatchObject({ sent: 1 });
    expect(await runOutreach(at('2027-01-13T10:30'))).toMatchObject({ sent: 0, note: 'daily_cap_reached' });
    expect(await runOutreach(at('2027-01-14T09:00'))).toMatchObject({ sent: 1 });
  });
});

/* ---------- What comes back ---------- */

async function liveAndSent(name = 'Pat Oak', email = 'pat@oakroofing.test') {
  await configure(LIVE);
  await connectGoogleMailbox('code-1', owner.id);
  const leadId = await prospect(name, email);
  const id = await approvedSequence(leadId);
  await runOutreach(WED_10);
  return { leadId, id, threadId: (await enrollment(id)).threadId! };
}

describe('replies, opt-outs and bounces', () => {
  it('stops at a reply and gives the owner a task and an email', async () => {
    const { leadId, id, threadId } = await liveAndSent();
    google.inbox.push({
      id: 'in-1',
      threadId,
      from: 'Pat Oak <pat@oakroofing.test>',
      subject: 'Re: Storm-season calls',
      snippet: 'Sure, call me Thursday after 2.',
    });
    const later = at('2027-01-13T11:00');
    expect(await runOutreach(later)).toMatchObject({ inbound: 1 });
    expect(await enrollment(id)).toMatchObject({ status: 'replied' });
    expect((await messages(id)).map((m) => m.status)).toEqual(['sent', 'cancelled', 'cancelled']);
    const [task] = await getDb().select().from(tasks).where(eq(tasks.leadId, leadId));
    expect(task).toMatchObject({
      title: 'Answer Pat Oak’s reply (Oak Roofing)',
      priority: 'high',
      assigneeId: owner.id,
      dueAt: addWorkingHours(later, defaultAutomationSettings.responseHours),
    });
    expect(await getDb().query.leads.findFirst({ where: eq(leads.id, leadId) })).toMatchObject({
      nextAction: 'Answer their reply',
    });
    expect(emails).toHaveLength(1);
    expect(emails[0]).toMatchObject({
      to: ['hello@koraldigital.com'],
      subject: 'Pat Oak at Oak Roofing replied',
    });
    expect(emails[0]!.text).toContain('Sure, call me Thursday after 2.');

    await runOutreach(at('2027-01-13T11:15'));
    expect(await getDb().$count(tasks, eq(tasks.leadId, leadId))).toBe(1);
    expect(emails).toHaveLength(1);

    const digest = await buildDigest(at('2027-01-14T07:00'), defaultAutomationSettings);
    expect(digest.subject).toContain('1 reply');
    expect(digest.text).toContain(
      'OUTREACH\n• Pat Oak at Oak Roofing replied. Answer from the outreach mailbox.',
    );
    expect(digest.text).toContain('• 1 email sent.');
  });

  it('blocks the address when the reply asks to stop, without a task', async () => {
    const { leadId, threadId } = await liveAndSent();
    google.inbox.push({
      id: 'in-1',
      threadId,
      from: 'pat@oakroofing.test',
      subject: 'Re: Storm-season calls',
      snippet: 'Please remove me from your list.',
    });
    await runOutreach(at('2027-01-13T11:00'));
    const [blocked] = await getDb().select().from(outreachSuppressions);
    expect(blocked).toMatchObject({ value: 'pat@oakroofing.test', reason: 'asked_to_stop' });
    expect(await getDb().$count(tasks, eq(tasks.leadId, leadId))).toBe(0);
    expect(emails[0]!.subject).toContain('asked not to be contacted');
  });

  it('blocks a bounced address and ignores out-of-office replies', async () => {
    const pat = await liveAndSent();
    google.inbox.push({
      id: 'in-1',
      threadId: pat.threadId,
      from: 'pat@oakroofing.test',
      subject: 'Automatic reply: Storm-season calls',
      snippet: 'I am out until Monday.',
    });
    await runOutreach(at('2027-01-13T11:00'));
    expect(await enrollment(pat.id)).toMatchObject({ status: 'active' });

    google.inbox.push({
      id: 'in-2',
      threadId: pat.threadId,
      from: 'Mail Delivery Subsystem <mailer-daemon@googlemail.com>',
      subject: 'Delivery Status Notification (Failure)',
      snippet: 'Address not found.',
    });
    await runOutreach(at('2027-01-13T11:15'));
    expect(await enrollment(pat.id)).toMatchObject({ status: 'bounced' });
    const [blocked] = await getDb().select().from(outreachSuppressions);
    expect(blocked).toMatchObject({ value: 'pat@oakroofing.test', reason: 'bounced' });
    expect(emails).toHaveLength(0);
  });

  it('unsubscribes from the link and from the mail app’s button', async () => {
    const { id, leadId } = await liveAndSent();
    const token = unsubscribeToken(id);
    const params = { params: Promise.resolve({ token }) };
    const oneClick = await unsubscribePost(
      new Request(`https://koraldigital.com/api/unsubscribe/${token}`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'List-Unsubscribe=One-Click',
      }),
      params,
    );
    expect(oneClick.status).toBe(200);
    expect(await enrollment(id)).toMatchObject({ status: 'opted_out' });
    expect((await messages(id)).map((m) => m.status)).toEqual(['sent', 'cancelled', 'cancelled']);
    const [blocked] = await getDb().select().from(outreachSuppressions);
    expect(blocked).toMatchObject({ value: 'pat@oakroofing.test', reason: 'unsubscribed' });
    const timeline = await getDb().select().from(leadActivities).where(eq(leadActivities.leadId, leadId));
    expect(timeline.some((a) => a.body.includes('unsubscribed from cold email'))).toBe(true);

    // The page's button posts a plain form and lands on the confirmation.
    const fromPage = await unsubscribePost(
      new Request(`https://koraldigital.com/api/unsubscribe/${token}`, {
        method: 'POST',
        body: new FormData(),
      }),
      params,
    );
    expect(fromPage.status).toBe(303);
    expect(fromPage.headers.get('location')).toBe(`https://koraldigital.com/unsubscribe/${token}?done=1`);
    const forged = `${id}.${'0'.repeat(32)}`;
    const refused = await unsubscribePost(
      new Request('https://koraldigital.com/api/unsubscribe/x', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'List-Unsubscribe=One-Click',
      }),
      { params: Promise.resolve({ token: forged }) },
    );
    expect(refused.status).toBe(404);
    expect((await unsubscribeGet(new Request('https://x'), params)).status).toBe(303);
  });
});

/* ---------- When things go wrong ---------- */

describe('failures', () => {
  it('stops sending when Google refuses the token, until the mailbox is reconnected', async () => {
    await configure(LIVE);
    await connectGoogleMailbox('code-1', owner.id);
    const id = await approvedSequence(await prospect('Pat Oak', 'pat@oakroofing.test'));
    google.sendStatus = 401;
    google.tokenError = { status: 400, error: 'invalid_grant' };
    expect(await runOutreach(WED_10)).toMatchObject({ sent: 0, note: 'mailbox_needs_reconnect' });
    expect((await messages(id))[0]).toMatchObject({ status: 'scheduled', attempts: 0 });
    expect(await getMailbox()).toMatchObject({ status: 'needs_reconnect' });
    expect(await runOutreach(at('2027-01-13T10:15'))).toMatchObject({ note: 'mailbox_needs_reconnect' });

    google.sendStatus = 200;
    google.tokenError = null;
    await connectGoogleMailbox('code-2', owner.id);
    expect(await runOutreach(at('2027-01-13T10:30'))).toMatchObject({ sent: 1 });
  });

  it('retries a failed send twice, then waits for the owner', async () => {
    await configure(LIVE);
    await connectGoogleMailbox('code-1', owner.id);
    const id = await approvedSequence(await prospect('Pat Oak', 'pat@oakroofing.test'));
    google.sendStatus = 500;
    expect(await runOutreach(WED_10)).toMatchObject({ failed: 1 });
    let [first] = await messages(id);
    expect(first).toMatchObject({ status: 'scheduled', attempts: 1, scheduledFor: at('2027-01-13T10:30') });
    await runOutreach(at('2027-01-13T10:30'));
    await runOutreach(at('2027-01-13T11:00'));
    [first] = await messages(id);
    expect(first).toMatchObject({ status: 'failed', attempts: 3 });
    expect(await runOutreach(at('2027-01-13T11:30'))).toMatchObject({ failed: 0, sent: 0 });

    google.sendStatus = 200;
    expect(await retryMessage(asStaff(owner), first!.id, at('2027-01-13T12:00'))).toEqual({ ok: true });
    expect(await runOutreach(at('2027-01-13T12:00'))).toMatchObject({ sent: 1 });
  });

  it('never guesses whether an interrupted send went out', async () => {
    await configure(LIVE);
    await connectGoogleMailbox('code-1', owner.id);
    const id = await approvedSequence(await prospect('Pat Oak', 'pat@oakroofing.test'));
    await getDb()
      .update(outreachMessages)
      .set({ status: 'sending', updatedAt: at('2027-01-13T09:30') })
      .where(and(eq(outreachMessages.enrollmentId, id), eq(outreachMessages.step, 1)));
    expect(await runOutreach(WED_10)).toMatchObject({ sent: 0 });
    expect((await messages(id))[0]).toMatchObject({ status: 'failed' });
    expect((await messages(id))[0]!.error).toContain('Sent folder');
    expect(google.sent).toEqual([]);
  });

  it('stops a sequence whose lead was closed or whose address was blocked after approval', async () => {
    await configure(LIVE);
    await connectGoogleMailbox('code-1', owner.id);
    const oakLead = await prospect('Pat Oak', 'pat@oakroofing.test');
    const oak = await approvedSequence(oakLead);
    const elm = await approvedSequence(await prospect('Lee Elm', 'lee@elm.test'));
    await getDb().update(leads).set({ stage: 'lost' }).where(eq(leads.id, oakLead));
    await suppress('elm.test', 'manual');
    expect(await runOutreach(WED_10)).toMatchObject({ sent: 0 });
    expect(await enrollment(oak)).toMatchObject({ status: 'cancelled', endReason: 'The lead was closed.' });
    expect(await enrollment(elm)).toMatchObject({ status: 'opted_out' });
    expect(google.sent).toEqual([]);
  });
});
