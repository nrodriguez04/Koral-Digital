/**
 * How the Worker's schedule proves a request to /api/internal/automation came from itself.
 *
 * custom-worker.ts's `scheduled` handler issues a random single-use token, hands the request
 * straight to the Next.js handler in the same isolate, and revokes the token when the run
 * ends. Both copies of this module read the same set on globalThis, so no secret has to be
 * configured, and a request from outside can never present a live token.
 *
 * No `server-only` import: custom-worker.ts imports this outside the Next.js bundle.
 */
export const SCHEDULE_HEADER = 'x-koral-schedule';

const KEY = '__koralScheduleTokens';

function tokens(): Set<string> {
  const g = globalThis as typeof globalThis & { [KEY]?: Set<string> };
  g[KEY] ??= new Set<string>();
  return g[KEY];
}

export function issueScheduleToken(): string {
  const token = crypto.randomUUID();
  tokens().add(token);
  return token;
}

export function revokeScheduleToken(token: string): void {
  tokens().delete(token);
}

export function isScheduledCall(token: string | null | undefined): boolean {
  return typeof token === 'string' && token.length > 0 && tokens().has(token);
}
