import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { mcpUrl, verifyAgentToken } from '@/lib/auth/descope';
import { AGENT_SCOPES } from '@/lib/auth/descope-roles';
import { isDatabaseConfigured } from '@/db';
import { isDescopeConfigured } from '@/lib/env';
import { log } from '@/lib/logger';
import { rateLimit } from '@/lib/rate-limit';
import { agentServer } from '@/server/agent-tools';
import { agentActor } from '@/server/agents';

export const dynamic = 'force-dynamic';

/**
 * Where AI agents work in the app (Model Context Protocol). Each request stands alone and proves
 * itself with an access token from Descope; login cookies mean nothing here. A token is worth
 * only the scopes its agent was approved for, within what the Agent role allows.
 */

const CALLS_PER_MINUTE = 120;
const MAX_BODY_BYTES = 256 * 1024;

const refuse = (status: number, error: string, description: string, challenge = false) =>
  Response.json(
    { error, error_description: description },
    {
      status,
      headers: {
        'cache-control': 'no-store',
        ...(challenge ? { 'www-authenticate': challengeFor(status, error) } : {}),
      },
    },
  );

/** Tells the agent's app where to sign in, as the MCP authorization spec asks. */
function challengeFor(status: number, error: string) {
  const metadata = new URL('/.well-known/oauth-protected-resource/mcp', mcpUrl()).toString();
  const parts = [`resource_metadata="${metadata}"`, `scope="${Object.keys(AGENT_SCOPES).join(' ')}"`];
  if (status === 403 || error === 'invalid_token') parts.unshift(`error="${error}"`);
  return `Bearer ${parts.join(', ')}`;
}

async function authorize(req: Request) {
  if (!isDescopeConfigured() || !isDatabaseConfigured())
    return refuse(503, 'unavailable', 'Agent access is not configured.');
  const bearer = /^Bearer\s+(\S+)$/i.exec(req.headers.get('authorization') ?? '')?.[1];
  if (!bearer) return refuse(401, 'unauthorized', 'Sign in to connect.', true);
  const token = await verifyAgentToken(bearer);
  if (!token) return refuse(401, 'invalid_token', 'The access token is invalid or expired.', true);
  const scopes = token.scopes.filter((s) => s in AGENT_SCOPES);
  if (!scopes.length)
    return refuse(403, 'insufficient_scope', 'This connection was approved without any Koral access.', true);
  const agent = await agentActor(token.userId);
  if (!agent.ok) {
    log.warn('mcp.agent_refused', { reason: agent.reason, client: token.clientId });
    return refuse(403, 'access_denied', agent.reason);
  }
  const { allowed } = await rateLimit(`mcp:${agent.actor.user.id}`, CALLS_PER_MINUTE, 60);
  if (!allowed) return refuse(429, 'too_many_requests', 'Slow down and try again in a minute.');
  return { actor: agent.actor, scopes };
}

export async function POST(req: Request) {
  if (Number(req.headers.get('content-length') ?? 0) > MAX_BODY_BYTES)
    return refuse(413, 'too_large', 'The request is too large.');
  const auth = await authorize(req);
  if (auth instanceof Response) return auth;
  const server = agentServer(auth.actor, auth.scopes);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  return transport.handleRequest(req);
}

/** No server-initiated stream and no session to end: a signed-out caller is told how to sign in. */
async function noStream(req: Request) {
  if (!req.headers.get('authorization')) return refuse(401, 'unauthorized', 'Sign in to connect.', true);
  return new Response(null, { status: 405, headers: { allow: 'POST' } });
}
export { noStream as GET, noStream as DELETE };
