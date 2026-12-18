import { createSign, generateKeyPairSync } from 'node:crypto';
import { readdir, rm } from 'node:fs/promises';
import { and, desc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb } from '@/db';
import {
  articles,
  auditEvents,
  companies,
  contacts,
  invoices,
  leads,
  memberships,
  organizations,
  proposals,
  supportTickets,
  ticketMessages,
  users,
  type User,
} from '@/db/schema';
import type { Actor } from '@/lib/auth/session';
import { resetDb } from '../support/db';

const PROJECT = 'P-test-project';
const MCP_URL = 'https://koraldigital.com/mcp';

// Descope as the app meets it: `login` is the token in the browser's cookie, checked by Descope's
// real code; `agents` are the accounts that hold the Agent role there.
const descope = vi.hoisted(() => {
  process.env.NEXT_PUBLIC_DESCOPE_PROJECT_ID = 'P-test-project';
  process.env.NEXT_PUBLIC_DESCOPE_BASE_URL = 'https://auth.koraldigital.com';
  return { login: null as string | null, agents: new Set<string>(), taken: new Set<string>() };
});
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));
vi.mock('@descope/nextjs-sdk/server', async (orig) => {
  const real = await orig<typeof import('@descope/nextjs-sdk/server')>();
  return {
    ...real,
    session: async (config: Parameters<typeof real.createSdk>[0]) =>
      descope.login ? real.createSdk(config).validateJwt(descope.login) : undefined,
  };
});
vi.mock('@/lib/auth/descope', async (orig) => ({
  ...(await orig<typeof import('@/lib/auth/descope')>()),
  holdsAgentRole: vi.fn(async (id: string) => descope.agents.has(id)),
  createAgentUser: vi.fn(async (i: { email: string }) => {
    if (descope.taken.has(i.email)) return { ok: false, reason: 'that email already has a Koral sign-in.' };
    descope.agents.add(`U-${i.email}`);
    return { ok: true, descopeUserId: `U-${i.email}` };
  }),
}));

const { GET, POST } = await import('@/app/mcp/route');
const { protectedResourceMetadata } = await import('@/app/mcp/metadata');
const { getDescopeSession } = await import('@/lib/auth/descope');
const { getActor } = await import('@/lib/auth/session');
const { agentCall } = await import('@/lib/auth/agent-call');
const { AGENT_SENDS_PER_HOUR, forgetRoleChecks } = await import('@/server/agents');
const settingsActions = await import('@/app/app/settings/actions');
const clientActions = await import('@/app/app/clients/actions');
const leadActions = await import('@/app/app/leads/actions');
const proposalActions = await import('@/app/app/proposals/actions');

/* ---------- Tokens, signed for real ---------- */

/** Enough of a PNG to carry its type and size, which is all that is read from it here. */
const png = (width: number, height: number) => {
  const b = Buffer.alloc(64);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return new Uint8Array(b);
};
const files: Record<string, Uint8Array<ArrayBuffer>> = {
  'https://files.test/cover.png': png(1600, 900),
  'https://files.test/portrait.png': png(900, 1600),
  'https://files.test/page.png': new TextEncoder().encode(`<html>${'x'.repeat(100)}</html>`),
};

const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
const strangerKeys = generateKeyPairSync('rsa', { modulusLength: 2048 });
vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url in files) return new Response(files[url]!.slice(), { status: 200 });
  if (url.startsWith('https://files.test/')) return new Response('expired', { status: 403 });
  if (!url.includes(`/v2/keys/${PROJECT}`)) throw new Error(`Unexpected request: ${url}`);
  return Response.json({
    keys: [{ ...keys.publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' }],
  });
});

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
const now = () => Math.floor(Date.now() / 1000);
function sign(claims: Record<string, unknown>, privateKey = keys.privateKey) {
  const head = `${b64({ alg: 'RS256', kid: 'k1', typ: 'JWT' })}.${b64({ iat: now(), exp: now() + 600, ...claims })}`;
  return `${head}.${createSign('RSA-SHA256').update(head).sign(privateKey).toString('base64url')}`;
}
const ALL = 'koral:read koral:write koral:send offline_access';
const agentToken = (sub: string, scope = ALL, over: Record<string, unknown> = {}) =>
  sign({
    iss: `https://auth.koraldigital.com/v1/apps/${PROJECT}`,
    sub,
    aud: [MCP_URL, PROJECT],
    azp: 'https://chatgpt.com/oauth/client.json',
    scope,
    ...over,
  });
const loginToken = (sub: string, role?: string) =>
  sign({
    iss: PROJECT,
    drn: 'DS',
    sub,
    tenants: role ? { 'koral-digital-internal': { roles: [role], permissions: [] } } : {},
  });

/* ---------- Talking to the endpoint ---------- */

const post = (token: string | null, method: string, params: unknown = {}) =>
  POST(
    new Request(MCP_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }),
  );
async function call(token: string, name: string, args: Record<string, unknown> = {}) {
  const res = await post(token, 'tools/call', { name, arguments: args });
  expect(res.status).toBe(200);
  const { result, error } = await res.json();
  if (error) return { ok: false, body: error.message as string };
  const text = result.content[0].text as string;
  return { ok: !result.isError, body: text.startsWith('{') ? JSON.parse(text) : text };
}

/* ---------- People and records ---------- */

async function seed() {
  const db = getDb();
  const user = async (v: Partial<typeof users.$inferInsert> & { email: string }) =>
    (
      await db
        .insert(users)
        .values({ descopeUserId: `U-${v.email}`, emailVerified: true, ...v })
        .returning()
    )[0]!;
  const owner = await user({ email: 'nicolas@koral.test', name: 'Nicolas', staffRole: 'owner' });
  const dots = await user({
    email: 'dots@koral.test',
    name: 'Dots',
    staffRole: 'agent',
    agentOwnerId: owner.id,
  });
  descope.agents.add(dots.descopeUserId!);
  const client = await user({ email: 'jane@acme.test', name: 'Jane' });
  const [org] = await db.insert(organizations).values({ name: 'Acme', slug: 'acme' }).returning();
  await db.insert(memberships).values({ orgId: org!.id, userId: client.id, role: 'client_owner' });
  await db.insert(invoices).values({
    orgId: org!.id,
    number: 'INV-SECRET',
    description: 'Deposit',
    amountCents: 123456,
  });
  const [ticket] = await db
    .insert(supportTickets)
    .values({ orgId: org!.id, subject: 'Help', priority: 'high' })
    .returning();
  const [lead] = await db
    .insert(leads)
    .values({
      title: 'Birch Remodeling',
      ownerId: owner.id,
      industry: 'remodeling',
      nextAction: 'Call back',
      estimatedValueCents: 250050,
    })
    .returning();
  return {
    owner,
    dots,
    client,
    org: org!,
    ticket: ticket!,
    lead: lead!,
    token: agentToken(dots.descopeUserId!),
  };
}

const asAgent = (u: User): { actor: Actor; tool: string } => ({
  actor: { user: u, staffRole: 'agent', memberships: [], authMethod: 'descope', actingFor: 'Nicolas' },
  tool: 'test',
});
const fd = (o: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(o)) f.set(k, v);
  return f;
};
const prev = { ok: true } as const;

let f: Awaited<ReturnType<typeof seed>>;
beforeEach(async () => {
  await resetDb();
  descope.login = null;
  descope.agents.clear();
  descope.taken.clear();
  forgetRoleChecks();
  f = await seed();
});
afterAll(() => {
  vi.unstubAllGlobals();
  delete process.env.NEXT_PUBLIC_DESCOPE_PROJECT_ID;
  delete process.env.NEXT_PUBLIC_DESCOPE_BASE_URL;
});

describe('who gets in', () => {
  it('tells a signed-out agent where to sign in', async () => {
    for (const res of [await post(null, 'tools/list'), await GET(new Request(MCP_URL))]) {
      expect(res.status).toBe(401);
      expect(res.headers.get('www-authenticate')).toContain(
        'resource_metadata="https://koraldigital.com/.well-known/oauth-protected-resource/mcp"',
      );
    }
    const metadata = await (await protectedResourceMetadata(['mcp'])).json();
    expect(metadata).toMatchObject({
      resource: MCP_URL,
      authorization_servers: [`https://auth.koraldigital.com/v1/apps/${PROJECT}`],
      scopes_supported: ['koral:read', 'koral:write', 'koral:send', 'offline_access'],
    });
    expect((await protectedResourceMetadata(['other'])).status).toBe(404);
  });

  it('refuses tokens that are forged, expired, or meant for somewhere else', async () => {
    const id = f.dots.descopeUserId!;
    const claims = { iss: PROJECT, sub: id, aud: MCP_URL, azp: 'c', scope: ALL };
    const bad = {
      forged: sign(claims, strangerKeys.privateKey),
      expired: agentToken(id, ALL, { iat: now() - 900, exp: now() - 300 }),
      otherAudience: agentToken(id, ALL, { aud: ['https://elsewhere.test/mcp'] }),
      otherProject: agentToken(id, ALL, { iss: 'https://auth.koraldigital.com/v1/apps/P-other' }),
      login: loginToken(id, 'Internal:Agent'),
      garbage: 'not-a-token',
    };
    for (const [name, token] of Object.entries(bad))
      expect((await post(token, 'tools/list')).status, name).toBe(401);
    expect((await post(f.token, 'tools/list')).status).toBe(200);
  });

  it('never accepts an agent’s token as a login, even one that lists an owner’s roles', async () => {
    const roles = { tenants: { 'koral-digital-internal': { roles: ['Internal:Owner'] } } };
    descope.login = loginToken(f.owner.descopeUserId!, 'Internal:Owner');
    expect((await getActor())!.staffRole).toBe('owner');

    for (const token of [
      agentToken(f.owner.descopeUserId!, ALL, roles),
      sign({ iss: PROJECT, drn: 'DS', sub: f.owner.descopeUserId, aud: [MCP_URL], ...roles }),
      sign({ iss: PROJECT, drn: 'DSR', sub: f.owner.descopeUserId, ...roles }),
    ]) {
      descope.login = token;
      expect(await getDescopeSession()).toBeNull();
      expect(await getActor()).toBeNull();
    }
    // Nor does trying it disturb the owner's record.
    const owner = await getDb().query.users.findFirst({ where: eq(users.id, f.owner.id) });
    expect(owner!.staffRole).toBe('owner');
  });

  it('gives nothing to a connection approved with a person’s account', async () => {
    const res = await post(agentToken(f.owner.descopeUserId!), 'tools/list');
    expect(res.status).toBe(403);
    expect((await res.json()).error_description).toContain('not an agent');
  });

  it('stops at once when the agent is paused, its owner is gone, or Descope drops its role', async () => {
    const db = getDb();
    const status = async () => (await post(f.token, 'tools/list')).status;
    const set = (id: string, v: Partial<User>) => db.update(users).set(v).where(eq(users.id, id));
    expect(await status()).toBe(200);

    await set(f.dots.id, { isActive: false });
    expect(await status()).toBe(403);
    await set(f.dots.id, { isActive: true });
    expect(await status()).toBe(200);

    await set(f.owner.id, { staffRole: 'employee' });
    expect(await status()).toBe(403);
    await set(f.owner.id, { staffRole: 'owner' });

    descope.agents.clear();
    forgetRoleChecks();
    expect(await status()).toBe(403);
  });

  it('lets the agent sign in through a browser with the same limits', async () => {
    descope.login = loginToken(f.dots.descopeUserId!, 'Internal:Agent');
    expect(await getActor()).toMatchObject({ staffRole: 'agent', actingFor: 'Nicolas' });
    expect((await settingsActions.saveSiteSettings(prev, fd({ businessName: 'Hacked' }))).ok).toBe(false);
    // Someone adding a higher role to its account does not lift the limits.
    descope.login = sign({
      iss: PROJECT,
      drn: 'DS',
      sub: f.dots.descopeUserId,
      tenants: { 'koral-digital-internal': { roles: ['Internal:Owner', 'Internal:Agent'] } },
    });
    expect((await getActor())!.staffRole).toBe('agent');
  });
});

describe('what the approved scopes allow', () => {
  const names = async (scope: string) => {
    const res = await post(agentToken(f.dots.descopeUserId!, scope), 'tools/list');
    return ((await res.json()).result.tools as { name: string }[]).map((t) => t.name);
  };

  it('offers only the tools each scope covers', async () => {
    const read = await names('koral:read');
    expect(read).toContain('list_leads');
    expect(read.filter((n) => !/^(list|get)_/.test(n))).toEqual([]);
    const write = await names('koral:read koral:write');
    expect(write).toContain('create_task');
    expect(write).not.toContain('reply_to_ticket');
    expect(await names(ALL)).toContain('reply_to_ticket');
    expect((await post(agentToken(f.dots.descopeUserId!, 'openid'), 'tools/list')).status).toBe(403);
  });

  it('refuses a tool outside the scope and changes nothing', async () => {
    const readOnly = agentToken(f.dots.descopeUserId!, 'koral:read');
    const r = await call(readOnly, 'move_lead_stage', { lead_id: f.lead.id, stage: 'won' });
    expect(r.ok).toBe(false);
    expect((await getDb().query.leads.findFirst({ where: eq(leads.id, f.lead.id) }))!.stage).toBe('new');
  });

  it('marks which tools read and which reach clients', async () => {
    const { result } = await (await post(f.token, 'tools/list')).json();
    const hint = (n: string) =>
      (result.tools as { name: string; annotations: object }[]).find((t) => t.name === n)!.annotations;
    expect(hint('get_lead')).toMatchObject({ readOnlyHint: true });
    expect(hint('create_task')).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(hint('reply_to_ticket')).toMatchObject({ readOnlyHint: false, destructiveHint: true });
  });
});

describe('working in the app', () => {
  it('adds a lead under its own name and records it', async () => {
    const r = await call(f.token, 'create_lead', {
      company: 'Cedar Homes',
      contact: 'Sam Cedar',
      email: 'sam@cedar.test',
      source: 'referral',
    });
    expect(r).toMatchObject({ ok: true, body: { done: true } });
    const opened = await call(f.token, 'get_lead', { lead_id: r.body.id });
    expect(opened.body).toMatchObject({ company: { name: 'Cedar Homes' }, owner: 'Dots', stage: 'new' });

    const [created] = await getDb().select().from(auditEvents).where(eq(auditEvents.action, 'lead.created'));
    expect(created).toMatchObject({
      actorId: f.dots.id,
      actorLabel: 'Dots (agent for Nicolas)',
      metadata: { via: 'mcp', tool: 'create_lead' },
    });
  });

  it('changes only the fields it names', async () => {
    const r = await call(f.token, 'update_lead', { lead_id: f.lead.id, next_action: 'Send estimate' });
    expect(r.ok).toBe(true);
    const lead = await getDb().query.leads.findFirst({ where: eq(leads.id, f.lead.id) });
    expect(lead).toMatchObject({
      title: 'Birch Remodeling',
      nextAction: 'Send estimate',
      estimatedValueCents: 250050,
      industry: 'remodeling',
      ownerId: f.owner.id,
    });
  });

  it('takes a proposal from draft to sent, but cannot record the client’s acceptance', async () => {
    const draft = await call(f.token, 'draft_proposal', { lead_id: f.lead.id, template: 'blank' });
    const proposal_id = draft.body.id as string;
    expect((await call(f.token, 'send_proposal', { proposal_id })).ok).toBe(false); // nothing on it yet
    await call(f.token, 'update_proposal_draft', { proposal_id, summary: 'Intake rebuild' });
    await call(f.token, 'add_proposal_item', { proposal_id, description: 'Setup', unit_price: 1200.5 });
    const seen = await call(f.token, 'get_proposal', { proposal_id });
    expect(seen.body).toMatchObject({
      title: 'Proposal',
      summary: 'Intake rebuild',
      depositPercent: 50,
      items: [{ description: 'Setup', quantity: 1, unitPriceUsd: 1200.5 }],
    });
    expect((await call(f.token, 'send_proposal', { proposal_id })).ok).toBe(true);
    const accept = await agentCall.run(asAgent(f.dots), () =>
      proposalActions.setProposalStatus(
        prev,
        fd({ proposalId: proposal_id, status: 'accepted', acceptedByName: 'Jane' }),
      ),
    );
    expect(accept.ok).toBe(false);
    expect((await getDb().query.proposals.findFirst({ where: eq(proposals.id, proposal_id) }))!.status).toBe(
      'sent',
    );
  });

  it('replies to a client, keeps notes internal, and stops at the hourly ceiling', async () => {
    const ticket_id = f.ticket.id;
    await call(f.token, 'add_ticket_note', { ticket_id, body: 'Checking' });
    expect((await call(f.token, 'reply_to_ticket', { ticket_id, body: 'On it' })).ok).toBe(true);
    const thread = await call(f.token, 'get_ticket', { ticket_id });
    expect(thread.body.messages).toMatchObject([
      { body: 'Checking', internalNote: true, from: 'Dots' },
      { body: 'On it', internalNote: false, from: 'Dots', fromKoral: true },
    ]);

    for (let i = 1; i < AGENT_SENDS_PER_HOUR; i++)
      expect((await call(f.token, 'reply_to_ticket', { ticket_id, body: `Reply ${i}` })).ok).toBe(true);
    const over = await call(f.token, 'reply_to_ticket', { ticket_id, body: 'One too many' });
    expect(over.ok).toBe(false);
    expect(over.body.error).toContain('limit');
    expect((await call(f.token, 'add_ticket_note', { ticket_id, body: 'Still fine' })).ok).toBe(true);
    const visible = and(eq(ticketMessages.ticketId, ticket_id), eq(ticketMessages.internalNote, false));
    expect(await getDb().$count(ticketMessages, visible)).toBe(AGENT_SENDS_PER_HOUR);
    const [last] = await getDb()
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.action, 'agent.action_refused'))
      .orderBy(desc(auditEvents.createdAt));
    expect(last!.metadata).toMatchObject({ tool: 'reply_to_ticket', target: ticket_id });
  });

  it('gives tasks to itself or to its owner', async () => {
    await call(f.token, 'create_task', { title: 'Draft reply', lead_id: f.lead.id });
    await call(f.token, 'create_task', { title: 'Approve budget', for_owner: true });
    const all = (await call(f.token, 'list_tasks')).body.tasks as { title: string; assignee: string }[];
    expect(Object.fromEntries(all.map((t) => [t.title, t.assignee]))).toEqual({
      'Draft reply': 'Dots',
      'Approve budget': 'Nicolas',
    });
    expect((await call(f.token, 'list_tasks', { mine_only: true })).body.tasks).toHaveLength(1);
  });

  it('drafts cold email for the owner to approve, and records opt-outs', async () => {
    const db = getDb();
    const [company] = await db
      .insert(companies)
      .values({ name: 'Oak Roofing', normalizedName: 'oak roofing' })
      .returning();
    const [contact] = await db
      .insert(contacts)
      .values({ companyId: company!.id, fullName: 'Pat Oak', email: 'pat@oakroofing.test' })
      .returning();
    const [lead] = await db
      .insert(leads)
      .values({
        title: 'Oak Roofing',
        source: 'outbound',
        companyId: company!.id,
        contactId: contact!.id,
        ownerId: f.owner.id,
      })
      .returning();
    const draft = {
      lead_id: lead!.id,
      why_this_business: '212 reviews; three mention slow replies after storms.',
      emails: [
        {
          subject: 'Storm-season calls',
          body: 'Hi Pat, three of your reviews mention slow replies after storms. How do you handle the overflow today?',
        },
        { body: 'Hi Pat, following up on storm-season calls. Would a 15-minute look be useful?' },
      ],
    };
    const r = await call(f.token, 'draft_outreach', draft);
    expect(r.ok).toBe(true);
    expect(r.body.message).toContain('approval');
    const open = await call(f.token, 'list_outreach', { status: 'open' });
    expect(open.body.sequences).toMatchObject([
      { email: 'pat@oakroofing.test', status: 'pending_approval', emailsSent: 0, emails: 2 },
    ]);
    expect(open.body.rules).toMatchObject({ emailsPerSequence: 3, ownerApprovesFirst: true });

    const again = await call(f.token, 'draft_outreach', draft);
    expect(again.ok).toBe(false);
    expect(again.body.error).toContain('waiting for approval');

    const optOut = await call(f.token, 'record_opt_out', {
      email: 'Pat@OakRoofing.test',
      note: 'Asked by phone',
    });
    expect(optOut.body).toEqual({ done: true, alreadyBlocked: false, sequencesStopped: 1 });
    const after = await call(f.token, 'list_outreach', { lead_id: lead!.id });
    expect(after.body.sequences[0].status).toBe('opted_out');
    expect((await call(f.token, 'draft_outreach', draft)).body.error).toContain('asked not to be contacted');
  });

  it('explains bad input and missing records without details of the fault', async () => {
    expect((await call(f.token, 'get_lead', { lead_id: 'x' })).ok).toBe(false);
    const missing = await call(f.token, 'get_lead', { lead_id: f.org.id });
    expect(missing).toMatchObject({ ok: false, body: { error: 'Lead not found.' } });
    const lost = await call(f.token, 'move_lead_stage', { lead_id: f.lead.id, stage: 'lost' });
    expect(lost.body.error).toContain('why the lead was lost');
  });
});

describe('Insights articles', () => {
  // Covers land on disk here, beside any from local development, which stay.
  const COVERS = '.uploads/covers';
  const onDisk = () => readdir(COVERS).catch(() => [] as string[]);
  let before: string[];
  beforeAll(async () => {
    before = await onDisk();
  });
  afterAll(async () => {
    for (const file of await onDisk()) if (!before.includes(file)) await rm(`${COVERS}/${file}`);
  });

  const article = {
    title: 'What to do in the hour after a missed call',
    description: 'A plain routine for calling back missed leads before the homeowner books someone else.',
    body: `## Start with the list\n\n${'Call back in the order the calls came in. '.repeat(50)}`,
  };
  const cover = { download_url: 'https://files.test/cover.png', file_id: 'file_1', mime_type: 'image/png' };
  const alt = 'A phone on a truck dashboard showing a missed call';
  const draft = async (over: Record<string, unknown> = {}) =>
    (await call(f.token, 'save_article', { ...article, ...over })).body.id as string;
  const publish = (article_id: string) =>
    call(f.token, 'publish_article', { article_id, checked_for_accuracy: true });

  it('writes, illustrates and publishes one of its own', async () => {
    const saved = await call(f.token, 'save_article', { ...article, cover_image: cover, cover_alt: alt });
    expect(saved.body).toMatchObject({
      done: true,
      status: 'draft',
      yours: true,
      url: 'https://koraldigital.com/insights/what-to-do-in-the-hour-after-a-missed-call',
      cover: { alt },
    });
    const { getPublishedArticles } = await import('@/server/articles');
    expect(await getPublishedArticles()).toEqual([]);

    const changed = await call(f.token, 'save_article', {
      article_id: saved.body.id,
      title: 'A new headline',
    });
    expect(changed.body).toMatchObject({
      id: saved.body.id,
      title: 'A new headline',
      cover: saved.body.cover,
    });

    const live = await publish(saved.body.id);
    expect(live.body).toMatchObject({ done: true, status: 'published', note: 'Live within 5 minutes.' });
    const [row] = await getPublishedArticles();
    expect(row).toMatchObject({
      title: 'A new headline',
      authorName: 'Koral Digital',
      createdById: f.dots.id,
      reviewedById: null,
      coverAlt: alt,
      coverWidth: 1600,
      coverHeight: 900,
    });

    const { GET: getCover } = await import('@/app/(marketing)/insights/covers/[file]/route');
    const serve = (file: string) =>
      getCover(new Request('https://koraldigital.com/'), { params: Promise.resolve({ file }) });
    const image = await serve(row!.coverFile!);
    expect(image.headers.get('content-type')).toBe('image/png');
    expect(image.headers.get('cache-control')).toContain('immutable');
    expect((await image.arrayBuffer()).byteLength).toBe(64);
    for (const bad of [
      '../../.env.local',
      'x.png',
      `${crypto.randomUUID()}.png`,
      `${crypto.randomUUID()}.svg`,
    ])
      expect((await serve(bad)).status).toBe(404);

    const actions = await getDb()
      .select({ action: auditEvents.action, actor: auditEvents.actorId })
      .from(auditEvents)
      .where(eq(auditEvents.entityType, 'article'));
    expect(actions.map((a) => a.action).sort()).toEqual([
      'article.published',
      'article.saved',
      'article.saved',
    ]);
    expect(actions.every((a) => a.actor === f.dots.id)).toBe(true);
  });

  it('leaves live articles and other people’s alone', async () => {
    const db = getDb();
    const [owners] = await db
      .insert(articles)
      .values({ ...article, slug: 'owners', authorName: 'Nicolas', createdById: f.owner.id })
      .returning();
    const [seeded] = await db
      .insert(articles)
      .values({ ...article, slug: 'seeded', authorName: 'Nicolas' })
      .returning();
    for (const a of [owners!, seeded!]) {
      expect((await publish(a.id)).body.error).toContain('only change articles you created');
      const edit = await call(f.token, 'save_article', { article_id: a.id, title: 'Taken over' });
      expect(edit.body.error).toContain('only change articles you created');
    }
    const mine = await draft();
    await publish(mine);
    const edit = await call(f.token, 'save_article', { article_id: mine, title: 'Changed while live' });
    expect(edit.body.error).toContain('already live');
    await db.update(articles).set({ status: 'archived' }).where(eq(articles.id, mine));
    expect((await publish(mine)).body.error).toContain('archived');
    expect(await db.$count(articles, eq(articles.status, 'published'))).toBe(0);

    const list = await call(f.token, 'list_articles');
    expect(
      Object.fromEntries(list.body.articles.map((a: { id: string; yours: boolean }) => [a.id, a.yours])),
    ).toEqual({ [owners!.id]: false, [seeded!.id]: false, [mine]: true });
  });

  it('refuses covers and formatting the site cannot show, and saves nothing', async () => {
    const refused = async (over: Record<string, unknown>) => {
      const r = await call(f.token, 'save_article', { ...article, ...over });
      expect(r.ok).toBe(false);
      return typeof r.body === 'string' ? r.body : r.body.error;
    };
    const url = (name: string) => ({ cover_image_url: `https://files.test/${name}`, cover_alt: alt });
    expect(await refused({ cover_image: cover })).toContain('cover_alt');
    expect(await refused(url('portrait.png'))).toContain('900 × 1600');
    expect(await refused(url('page.png'))).toContain('PNG, JPEG or WebP');
    expect(await refused(url('gone.png'))).toContain('HTTP 403');
    expect(await refused({ cover_image_url: 'http://files.test/cover.png', cover_alt: alt })).toContain(
      'https',
    );
    expect(await refused({ body: `# Title\n\n${article.body}\n\n<b>bold</b>` })).toMatch(/level-1.*HTML/);
    expect(await refused({ body: 'Too short.' })).toContain('body');
    expect(await getDb().$count(articles)).toBe(0);
  });

  it('gives each article its own address and stops at the daily limit', async () => {
    const ids = [await draft(), await draft(), await draft()];
    const { body } = await call(f.token, 'list_articles', { status: 'draft' });
    expect(body.articles.map((a: { url: string }) => a.url.split('missed-call')[1]).sort()).toEqual([
      '',
      '-2',
      '-3',
    ]);
    expect((await publish(ids[0]!)).ok).toBe(true);
    expect((await call(f.token, 'publish_article', { article_id: ids[1] })).ok).toBe(false);
    expect((await publish(ids[1]!)).ok).toBe(true);
    expect((await publish(ids[2]!)).body.error).toContain('limit');
  });

  it('needs the send scope to publish, and tells ChatGPT which input is a file', async () => {
    const id = await draft();
    const writer = agentToken(f.dots.descopeUserId!, 'koral:read koral:write');
    expect((await call(writer, 'publish_article', { article_id: id, checked_for_accuracy: true })).ok).toBe(
      false,
    );
    const { result } = await (await post(f.token, 'tools/list')).json();
    const save = result.tools.find((t: { name: string }) => t.name === 'save_article');
    expect(save._meta).toEqual({ 'openai/fileParams': ['cover_image'] });
    expect(Object.keys(save.inputSchema.properties.cover_image.properties).sort()).toEqual([
      'download_url',
      'file_id',
      'file_name',
      'mime_type',
    ]);
    expect(save.inputSchema.properties.cover_image.required).toEqual(['download_url', 'file_id']);
  });

  it('keeps the editor closed to agents and lets the owner change a cover', async () => {
    const { saveArticle } = await import('@/app/app/content/actions');
    const id = await draft({ cover_image: cover, cover_alt: alt });
    const fields = { articleId: id, ...article, status: 'draft', coverAlt: alt };
    expect(await agentCall.run(asAgent(f.dots), () => saveArticle(prev, fd(fields)))).toMatchObject({
      ok: false,
    });
    const asOwner = (o: Record<string, string>, image?: File) => {
      const form = fd({ ...fields, ...o });
      if (image) form.set('cover', image);
      const actor = { ...asAgent(f.owner).actor, staffRole: 'owner' as const, actingFor: undefined };
      return agentCall.run({ actor: actor as Actor, tool: 'test' }, () => saveArticle(prev, form));
    };
    const row = () => getDb().query.articles.findFirst({ where: eq(articles.id, id) });
    const before = await row();
    expect(await asOwner({ coverAlt: '' })).toMatchObject({ ok: false });
    expect(await asOwner({}, new File([png(1200, 630)], 'new.png'))).toMatchObject({ ok: true });
    expect(await row()).toMatchObject({ coverWidth: 1200, coverHeight: 630, coverAlt: alt });
    expect((await row())!.coverFile).not.toBe(before!.coverFile);
    expect(await asOwner({ removeCover: 'on' })).toMatchObject({ ok: true });
    expect(await row()).toMatchObject({ coverFile: null, coverAlt: null, coverWidth: null });
  });
});

describe('what stays out of reach', () => {
  it('never shows invoices', async () => {
    const r = await call(f.token, 'get_client', { client_id: f.org.id });
    expect(r.body).toMatchObject({ name: 'Acme', people: [{ name: 'Jane' }] });
    expect(JSON.stringify(r.body)).not.toMatch(/invoice|INV-SECRET|123456/i);
  });

  it('refuses money, people, deletion and settings even by calling the actions directly', async () => {
    const orgId = f.org.id;
    const attempts = {
      invoice: () =>
        clientActions.createInvoice(
          prev,
          fd({ orgId, description: 'x', amount: '1', dueDate: '', paymentUrl: '' }),
        ),
      invite: () =>
        clientActions.inviteClientMember(prev, fd({ orgId, email: 'x@x.test', role: 'client_owner' })),
      client: () => clientActions.updateClient(prev, fd({ orgId, name: 'x', status: 'active' })),
      convert: () => leadActions.convertLeadToClient(prev, fd({ leadId: f.lead.id, orgName: 'Birch' })),
      archive: () => leadActions.archiveLead(prev, fd({ leadId: f.lead.id })),
      staff: () => settingsActions.inviteStaff(prev, fd({ email: 'x@x.test', role: 'owner' })),
      agent: () => settingsActions.createAgent(prev, fd({ name: 'Helper', email: 'h@koral.test' })),
      unpause: () => settingsActions.setAgentStatus(prev, fd({ agentId: f.dots.id, status: 'active' })),
      settings: () => settingsActions.saveSiteSettings(prev, fd({ businessName: 'x' })),
    };
    for (const [name, attempt] of Object.entries(attempts)) {
      const r = await agentCall.run(asAgent(f.dots), attempt);
      expect(r, name).toMatchObject({ ok: false });
      expect((r as { error: string }).error, name).toMatch(/permission|access/i);
    }
  });
});

describe('managing agents', () => {
  const signIn = (u: User, role: string) => (descope.login = loginToken(u.descopeUserId!, role));

  it('lets an owner add, pause and resume an agent, and records it', async () => {
    signIn(f.owner, 'Internal:Owner');
    expect((await settingsActions.createAgent(prev, fd({ name: 'Duet', email: 'duet@koral.test' }))).ok).toBe(
      true,
    );
    const duet = (await getDb().query.users.findFirst({ where: eq(users.email, 'duet@koral.test') }))!;
    expect(duet).toMatchObject({ staffRole: 'agent', agentOwnerId: f.owner.id, isActive: true });
    const token = agentToken(duet.descopeUserId!);
    expect((await post(token, 'tools/list')).status).toBe(200);
    await settingsActions.setAgentStatus(prev, fd({ agentId: duet.id, status: 'paused' }));
    expect((await post(token, 'tools/list')).status).toBe(403);
    await settingsActions.setAgentStatus(prev, fd({ agentId: duet.id, status: 'active' }));
    expect((await post(token, 'tools/list')).status).toBe(200);
    const actions = (await getDb().select().from(auditEvents).where(eq(auditEvents.entityId, duet.id))).map(
      (e) => e.action,
    );
    expect(actions.sort()).toEqual(['agent.added', 'agent.paused', 'agent.resumed']);
  });

  it('never turns a person into an agent, or an agent into staff', async () => {
    signIn(f.owner, 'Internal:Owner');
    descope.taken.add('jane@acme.test');
    const person = await settingsActions.createAgent(prev, fd({ name: 'Jane', email: 'jane@acme.test' }));
    expect(person.ok).toBe(false);
    const promoted = await settingsActions.changeStaffRole(prev, fd({ userId: f.dots.id, role: 'owner' }));
    expect(promoted.ok).toBe(false);
    // Pausing works on agents only, never on a person.
    const paused = await settingsActions.setAgentStatus(prev, fd({ agentId: f.client.id, status: 'paused' }));
    expect(paused.ok).toBe(false);
  });

  it('is for owners only', async () => {
    await getDb().update(users).set({ staffRole: 'employee' }).where(eq(users.id, f.client.id));
    signIn(f.client, 'Internal:Employee');
    expect((await settingsActions.createAgent(prev, fd({ name: 'X1', email: 'x@koral.test' }))).ok).toBe(
      false,
    );
    expect(
      (await settingsActions.setAgentStatus(prev, fd({ agentId: f.dots.id, status: 'paused' }))).ok,
    ).toBe(false);
  });
});
