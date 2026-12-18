import 'server-only';
import { eq } from 'drizzle-orm';
import { getDb } from '@/db';
import { siteSettings } from '@/db/schema';
import { openSecret, sealSecret } from '@/lib/crypto';
import { env, isGoogleOAuthConfigured, siteUrl } from '@/lib/env';
import { log } from '@/lib/logger';

/**
 * The outreach mailbox: a Google Workspace mailbox on a separate domain, connected once by an
 * owner through Google's consent screen. Koral keeps only its refresh token, encrypted, and asks
 * for two permissions: send mail, and read the mailbox to notice replies and bounces.
 *
 * Everything outside this file talks to an `OutreachSender`, so a cold-email platform can take
 * the mailbox's place later without changing drafting, approval, opt-outs or follow-ups.
 */

export type OutreachSender = {
  address: string;
  send(input: { raw: string; threadId?: string | null }): Promise<{ id: string; threadId: string }>;
  messageMeta(
    id: string,
    headers: string[],
  ): Promise<{ threadId: string; snippet: string; headers: Record<string, string> }>;
  /** Messages that arrived in the last few days and were not sent by the mailbox. */
  listInbound(opts: { newerThanDays: number; max: number }): Promise<{ id: string; threadId: string }[]>;
};

/** The mailbox refused Koral's token: someone must reconnect it. Nothing else is wrong. */
export class MailboxAuthError extends Error {}

export const MAILBOX_KEY = 'outreach_mailbox';
/** Holds the OAuth state between the consent screen and the callback. */
export const OAUTH_STATE_COOKIE = 'kd_outreach_oauth';
export const GMAIL_SCOPES = [
  'https://www.googleapis.com/auth/gmail.send',
  'https://www.googleapis.com/auth/gmail.readonly',
];

export type Mailbox = {
  provider: 'gmail';
  email: string;
  refreshToken: string;
  connectedAt: string;
  connectedById: string | null;
  status: 'connected' | 'needs_reconnect';
  lastError?: string | null;
};

export const googleRedirectUri = () => `${siteUrl()}/api/outreach/google/callback`;

/* ---------- Connecting ---------- */

export function googleAuthUrl(state: string, loginHint?: string): string {
  const q = new URLSearchParams({
    client_id: env().GOOGLE_OAUTH_CLIENT_ID ?? '',
    redirect_uri: googleRedirectUri(),
    response_type: 'code',
    scope: GMAIL_SCOPES.join(' '),
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'true',
    state,
  });
  if (loginHint) q.set('login_hint', loginHint);
  return `https://accounts.google.com/o/oauth2/v2/auth?${q}`;
}

type TokenResponse = {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  error?: string;
};

async function tokenRequest(body: Record<string, string>): Promise<TokenResponse & { status: number }> {
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env().GOOGLE_OAUTH_CLIENT_ID ?? '',
      client_secret: env().GOOGLE_OAUTH_CLIENT_SECRET ?? '',
      ...body,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  const json = (await res.json().catch(() => ({}))) as TokenResponse;
  return { ...json, status: res.status };
}

/** Swaps the code from Google's consent screen for tokens and the mailbox's address. */
export async function connectGoogleMailbox(
  code: string,
  connectedById: string,
): Promise<{ ok: true; email: string } | { ok: false; error: string }> {
  if (!isGoogleOAuthConfigured()) return { ok: false, error: 'Google sign-in is not configured.' };
  const t = await tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: googleRedirectUri() });
  if (!t.access_token) return { ok: false, error: `Google refused the connection (${t.error ?? t.status}).` };
  if (!t.refresh_token) {
    return {
      ok: false,
      error:
        'Google sent no long-lived token. Remove Koral’s access in the Google account, then connect again.',
    };
  }
  const granted = (t.scope ?? '').split(' ');
  if (!GMAIL_SCOPES.every((s) => granted.includes(s))) {
    return {
      ok: false,
      error: 'Both permissions are needed: sending, and reading replies. Connect again and allow both.',
    };
  }
  const profile = await gmailFetch<{ emailAddress?: string }>(t.access_token, '/profile');
  const email = profile.emailAddress?.toLowerCase();
  if (!email) return { ok: false, error: 'Google did not say which mailbox this is.' };
  const mailbox: Mailbox = {
    provider: 'gmail',
    email,
    refreshToken: sealSecret(t.refresh_token),
    connectedAt: new Date().toISOString(),
    connectedById,
    status: 'connected',
    lastError: null,
  };
  await writeMailbox(mailbox);
  tokens.set(email, { token: t.access_token, expiresAt: Date.now() + ((t.expires_in ?? 3600) - 120) * 1000 });
  return { ok: true, email };
}

async function writeMailbox(mailbox: Mailbox) {
  await getDb()
    .insert(siteSettings)
    .values({ key: MAILBOX_KEY, value: mailbox })
    .onConflictDoUpdate({ target: siteSettings.key, set: { value: mailbox, updatedAt: new Date() } });
}

export async function getMailbox(): Promise<Mailbox | null> {
  const row = await getDb().query.siteSettings.findFirst({ where: eq(siteSettings.key, MAILBOX_KEY) });
  const value = row?.value as Mailbox | undefined;
  return value?.email && value.refreshToken ? value : null;
}

export async function markMailboxBroken(error: string) {
  const mailbox = await getMailbox();
  if (!mailbox) return;
  await writeMailbox({ ...mailbox, status: 'needs_reconnect', lastError: error.slice(0, 300) });
  tokens.delete(mailbox.email);
  log.warn('outreach.mailbox_needs_reconnect', { error });
}

/** Forgets the mailbox and asks Google to cancel the token. */
export async function disconnectMailbox(): Promise<string | null> {
  const mailbox = await getMailbox();
  if (!mailbox) return null;
  const token = openSecret(mailbox.refreshToken);
  if (token) {
    await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(token)}`, {
      method: 'POST',
      signal: AbortSignal.timeout(10_000),
    }).catch((err) => log.warn('outreach.revoke_failed', { err }));
  }
  await getDb().delete(siteSettings).where(eq(siteSettings.key, MAILBOX_KEY));
  tokens.delete(mailbox.email);
  return mailbox.email;
}

/* ---------- Using it ---------- */

/** Access tokens last an hour; each Worker isolate keeps its own. */
const tokens = new Map<string, { token: string; expiresAt: number }>();

async function accessToken(mailbox: Mailbox, fresh = false): Promise<string> {
  const known = tokens.get(mailbox.email);
  if (!fresh && known && known.expiresAt > Date.now()) return known.token;
  const refresh = openSecret(mailbox.refreshToken);
  if (!refresh)
    throw new MailboxAuthError(
      'The stored token cannot be read (APP_SECRET changed). Reconnect the mailbox.',
    );
  const t = await tokenRequest({ grant_type: 'refresh_token', refresh_token: refresh });
  if (!t.access_token) {
    if (t.status === 400 || t.status === 401) {
      throw new MailboxAuthError(
        `Google refused the mailbox’s token (${t.error ?? t.status}). Reconnect the mailbox.`,
      );
    }
    throw new Error(`Google’s token service answered ${t.status}.`);
  }
  tokens.set(mailbox.email, {
    token: t.access_token,
    expiresAt: Date.now() + ((t.expires_in ?? 3600) - 120) * 1000,
  });
  return t.access_token;
}

const GMAIL = 'https://gmail.googleapis.com/gmail/v1/users/me';

async function gmailFetch<T>(token: string, path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${GMAIL}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...init?.headers },
    signal: AbortSignal.timeout(15_000),
  });
  if (res.status === 401) throw new MailboxAuthError('Google rejected the access token.');
  if (res.status === 403) {
    const text = await res.text().catch(() => '');
    if (/insufficient|scope|permission/i.test(text)) {
      throw new MailboxAuthError('The mailbox did not grant the permissions Koral needs. Reconnect it.');
    }
    throw new Error(`Gmail refused the request (403): ${text.slice(0, 200)}`);
  }
  if (!res.ok)
    throw new Error(`Gmail answered ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`);
  return (await res.json()) as T;
}

/** The connected mailbox as a sender, or null when none is connected or it needs reconnecting. */
export async function getSender(): Promise<OutreachSender | null> {
  const mailbox = await getMailbox();
  if (!mailbox || mailbox.status !== 'connected') return null;

  async function call<T>(path: string, init?: RequestInit): Promise<T> {
    try {
      return await gmailFetch<T>(await accessToken(mailbox!), path, init);
    } catch (err) {
      if (!(err instanceof MailboxAuthError)) throw err;
      // The cached token may simply have expired early: try once with a new one.
      return gmailFetch<T>(await accessToken(mailbox!, true), path, init);
    }
  }

  return {
    address: mailbox.email,
    send: async ({ raw, threadId }) => {
      const r = await call<{ id: string; threadId: string }>('/messages/send', {
        method: 'POST',
        body: JSON.stringify({
          raw: Buffer.from(raw, 'utf8').toString('base64url'),
          ...(threadId ? { threadId } : {}),
        }),
      });
      return { id: r.id, threadId: r.threadId };
    },
    messageMeta: async (id, names) => {
      const q = new URLSearchParams({ format: 'metadata' });
      for (const n of names) q.append('metadataHeaders', n);
      const r = await call<{
        threadId: string;
        snippet?: string;
        payload?: { headers?: { name: string; value: string }[] };
      }>(`/messages/${encodeURIComponent(id)}?${q}`);
      const headers: Record<string, string> = {};
      for (const h of r.payload?.headers ?? []) headers[h.name.toLowerCase()] = h.value;
      return { threadId: r.threadId, snippet: r.snippet ?? '', headers };
    },
    listInbound: async ({ newerThanDays, max }) => {
      const q = new URLSearchParams({ q: `-from:me newer_than:${newerThanDays}d`, maxResults: String(max) });
      const r = await call<{ messages?: { id: string; threadId: string }[] }>(`/messages?${q}`);
      return r.messages ?? [];
    },
  };
}
