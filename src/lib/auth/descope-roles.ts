import type { MemberRole, StaffRole } from '@/db/schema';

/**
 * How Koral's access model is laid out in Descope, which decides who holds which role:
 *  - Staff belong to the internal tenant with one Internal:* role.
 *  - Each client company is its own tenant, created under the external tenant, and its people
 *    hold one External:Client* role there.
 * What each role may do is the app's rule, in permissions.ts.
 */
export const DESCOPE_STAFF_TENANT = 'koral-digital-internal';
export const DESCOPE_CLIENTS_PARENT_TENANT = 'koral-digital-external';

/** Descope role name for each staff role, highest first. */
export const STAFF_ROLE_NAMES: Record<StaffRole, string> = {
  owner: 'Internal:Owner',
  employee: 'Internal:Employee',
  contractor: 'Internal:Contractor',
  agent: 'Internal:Agent',
};

/** Descope role name for each client role, highest first. */
export const MEMBER_ROLE_NAMES: Record<MemberRole, string> = {
  client_owner: 'External:ClientOwner',
  client_member: 'External:ClientMember',
  read_only: 'External:ClientReadOnly',
};

/** Descope permission each role carries, so the Descope console shows what kind of user it is. */
export const ROLE_PERMISSIONS: Record<string, string> = {
  'Internal:Owner': 'Internal:Owner',
  'Internal:Employee': 'Internal:Employee',
  'Internal:Contractor': 'Internal:Contractor',
  'Internal:Agent': 'Internal:Agent',
  'External:ClientOwner': 'External:Client',
  'External:ClientMember': 'External:Client',
  'External:ClientReadOnly': 'External:Client',
};

/**
 * What an agent can be approved for when it connects through /mcp, worded as the consent screen
 * shows it. The same names are set on the MCP server in Descope.
 */
export const AGENT_SCOPES = {
  'koral:read': 'See leads, proposals, clients, projects, support tickets and tasks',
  'koral:write': 'Add and update leads, draft proposals and articles, milestones, internal notes and tasks',
  'koral:send': 'Reply to clients, mark proposals as sent, post client updates and publish articles',
} as const;
export type AgentScope = keyof typeof AGENT_SCOPES;

type TenantClaims = Record<string, { roles?: unknown } | undefined>;

const rolesIn = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((r): r is string => typeof r === 'string') : [];

function highest<R extends string>(names: Record<R, string>, held: string[]): R | null {
  for (const [role, name] of Object.entries(names) as [R, string][]) if (held.includes(name)) return role;
  return null;
}

/** The staff role a verified session grants: internal-tenant roles, or project-wide ones. */
export function staffRoleFromClaims(claims: Record<string, unknown>): StaffRole | null {
  const tenants = (claims.tenants ?? {}) as TenantClaims;
  const held = [...rolesIn(tenants[DESCOPE_STAFF_TENANT]?.roles), ...rolesIn(claims.roles)];
  // An agent stays an agent even if someone also gives its account a higher role.
  if (held.includes(STAFF_ROLE_NAMES.agent)) return 'agent';
  return highest(STAFF_ROLE_NAMES, held);
}

/**
 * Whether a verified token is a person's login. The project signs other tokens with the same key:
 * refresh tokens, and the access tokens agents get through OAuth, which carry a client (`azp`),
 * scopes and an audience. Those are good for what they were issued for, never as a login.
 */
export function isLoginSession(claims: Record<string, unknown>, projectId: string): boolean {
  if (claims.drn !== undefined && claims.drn !== 'DS') return false;
  if ('azp' in claims || 'client_id' in claims || 'scope' in claims) return false;
  const audience = claims.aud === undefined ? [] : [claims.aud].flat();
  return audience.every((a) => a === projectId);
}

/**
 * The client role a verified session grants in each tenant, keyed by tenant ID. Only tenant
 * roles count: a client role says nothing until it names the company it belongs to.
 */
export function clientRolesFromClaims(claims: Record<string, unknown>): Map<string, MemberRole> {
  const tenants = (claims.tenants ?? {}) as TenantClaims;
  const out = new Map<string, MemberRole>();
  for (const [tenantId, t] of Object.entries(tenants)) {
    if (tenantId === DESCOPE_STAFF_TENANT || tenantId === DESCOPE_CLIENTS_PARENT_TENANT) continue;
    const role = highest(MEMBER_ROLE_NAMES, rolesIn(t?.roles));
    if (role) out.set(tenantId, role);
  }
  return out;
}

/** Tenant ID for a client company: readable in the Descope console, stable for its lifetime. */
export const clientTenantId = (orgSlug: string) => `client-${orgSlug}`;
