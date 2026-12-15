import 'server-only';
import { and, asc, eq } from 'drizzle-orm';
import { getDb } from '@/db';
import { users, type User } from '@/db/schema';
import { recordAudit } from '@/lib/audit';
import { createAgentUser, holdsAgentRole } from '@/lib/auth/descope';
import { auditActor, type StaffActor } from '@/lib/auth/guards';
import { agentOwnerName, type Actor } from '@/lib/auth/session';
import { rateLimit } from '@/lib/rate-limit';

/**
 * AI agents that work in the app for an owner. Each has an account of its own with the Agent role
 * (what that allows is in permissions.ts), so its access is never the owner's, its work is
 * recorded under its own name, and it can be paused alone.
 */

/** Client-facing messages one agent may send per hour, so a confused agent cannot flood clients. */
export const AGENT_SENDS_PER_HOUR = 20;
/** How long Descope's answer about an agent's role is trusted. Pausing in the app is immediate. */
const ROLE_CHECK_MS = 60_000;

export async function listAgents() {
  return getDb()
    .select({
      id: users.id,
      name: users.name,
      email: users.email,
      isActive: users.isActive,
      lastLoginAt: users.lastLoginAt,
    })
    .from(users)
    .where(eq(users.staffRole, 'agent'))
    .orderBy(asc(users.name));
}

/** The caller must have checked that `owner` manages staff. */
export async function addAgent(
  owner: StaffActor,
  input: { name: string; email: string },
): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  const created = await createAgentUser(input);
  if (!created.ok) return { ok: false, error: `Descope: ${created.reason}` };
  const account = {
    name: input.name,
    staffRole: 'agent' as const,
    agentOwnerId: owner.user.id,
    isActive: true,
  };
  const [row] = await getDb()
    .insert(users)
    .values({ descopeUserId: created.descopeUserId, email: input.email, ...account })
    .onConflictDoUpdate({ target: users.descopeUserId, set: account })
    .returning({ id: users.id });
  await recordAudit({
    actor: auditActor(owner),
    action: 'agent.added',
    entityType: 'agent',
    entityId: row!.id,
  });
  return { ok: true, id: row!.id };
}

/** Pauses or resumes an agent. Every request checks this, so a pause applies to its next one. */
export async function setAgentActive(owner: StaffActor, agentId: string, active: boolean): Promise<boolean> {
  const [row] = await getDb()
    .update(users)
    .set({ isActive: active })
    .where(and(eq(users.id, agentId), eq(users.staffRole, 'agent')))
    .returning({ id: users.id });
  if (!row) return false;
  await recordAudit({
    actor: auditActor(owner),
    action: active ? 'agent.resumed' : 'agent.paused',
    entityType: 'agent',
    entityId: row.id,
  });
  return true;
}

const roleChecks = new Map<string, { at: number; ok: boolean }>();

async function stillHoldsRole(descopeUserId: string): Promise<boolean> {
  const known = roleChecks.get(descopeUserId);
  if (known?.ok && Date.now() - known.at < ROLE_CHECK_MS) return true;
  const ok = await holdsAgentRole(descopeUserId);
  roleChecks.set(descopeUserId, { at: Date.now(), ok });
  return ok;
}

/** Forgets what Descope said about agents' roles. For tests. */
export const forgetRoleChecks = () => roleChecks.clear();

/**
 * The agent behind a verified access token. Only agent accounts may use /mcp: if a person approves
 * the connection with their own login by mistake, the agent gets nothing.
 */
export async function agentActor(
  descopeUserId: string,
): Promise<{ ok: true; actor: Actor } | { ok: false; reason: string }> {
  const db = getDb();
  const user: User | undefined = await db.query.users.findFirst({
    where: eq(users.descopeUserId, descopeUserId),
  });
  if (user?.staffRole !== 'agent') {
    return {
      ok: false,
      reason:
        'This connection was approved with an account that is not an agent. Disconnect, then connect again and sign in as the agent added under Settings → Agents.',
    };
  }
  if (!user.isActive) return { ok: false, reason: 'This agent is paused.' };
  const actingFor = await agentOwnerName(user);
  if (!actingFor) return { ok: false, reason: 'This agent no longer has an active owner.' };
  if (!(await stillHoldsRole(descopeUserId))) {
    return { ok: false, reason: 'Descope no longer gives this account the Agent role.' };
  }
  if (!user.lastLoginAt || Date.now() - user.lastLoginAt.getTime() > 5 * 60_000) {
    await db.update(users).set({ lastLoginAt: new Date() }).where(eq(users.id, user.id));
  }
  return { ok: true, actor: { user, staffRole: 'agent', memberships: [], authMethod: 'descope', actingFor } };
}

/** Holds an agent to its hourly ceiling before anything a client will see. People are not limited. */
export async function agentMaySend(actor: Actor): Promise<{ ok: true } | { ok: false; error: string }> {
  if (actor.staffRole !== 'agent') return { ok: true };
  const { allowed } = await rateLimit(`agent-send:${actor.user.id}`, AGENT_SENDS_PER_HOUR, 3600);
  if (allowed) return { ok: true };
  return {
    ok: false,
    error: `This agent has reached its limit of ${AGENT_SENDS_PER_HOUR} client-facing messages an hour.`,
  };
}
