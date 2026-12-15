import 'server-only';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Actor } from './session';

/**
 * Who is acting when a request comes from an agent through /mcp rather than from a signed-in
 * browser. The endpoint verifies the agent, then runs the same server actions staff use inside
 * this context, so every permission check, validation rule and audit entry applies to it too.
 */
export const agentCall = new AsyncLocalStorage<{ actor: Actor; tool: string }>();
