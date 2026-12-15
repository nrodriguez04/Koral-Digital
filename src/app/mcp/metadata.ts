import { mcpUrl, oauthIssuer } from '@/lib/auth/descope';
import { AGENT_SCOPES } from '@/lib/auth/descope-roles';
import { isDescopeConfigured } from '@/lib/env';

/**
 * Tells an agent's app which OAuth server guards /mcp and what it can ask for (RFC 9728). Apps
 * look for it both at the well-known address itself and with the endpoint's path appended.
 */
export async function protectedResourceMetadata(path: string[] | undefined): Promise<Response> {
  const known = !path || (path.length === 1 && path[0] === 'mcp');
  if (!known || !isDescopeConfigured()) return new Response(null, { status: 404 });
  return Response.json(
    {
      resource: mcpUrl(),
      resource_name: 'Koral Digital',
      authorization_servers: [oauthIssuer()],
      scopes_supported: [...Object.keys(AGENT_SCOPES), 'offline_access'],
      bearer_methods_supported: ['header'],
    },
    { headers: { 'cache-control': 'public, max-age=300' } },
  );
}
