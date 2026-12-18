import { z } from 'zod';

/**
 * Outreach rules shared by the server and the Outreach page. Koral sends cold email only from a
 * separate outreach mailbox, only after an owner approves it (unless they switch that off), and
 * always with the sender's name, a postal address and a way to opt out, which is what US law
 * (CAN-SPAM) asks of every commercial email.
 */

export const outreachModes = ['off', 'preview', 'live'] as const;
export type OutreachMode = (typeof outreachModes)[number];

/** The first email plus up to two follow-ups in the same thread. */
export const MAX_STEPS = 3;
/** Drafts waiting for approval; past this an agent is told to wait. */
export const MAX_PENDING_DRAFTS = 50;
/** Nobody is cold-emailed twice within this many days. */
export const RECONTACT_DAYS = 180;

const country = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z]{2}$/, 'Use two-letter country codes such as US or CA');

export const outreachSettingsSchema = z
  .object({
    /** Off sends nothing. Preview logs what would be sent and when. Live sends. */
    sending: z.enum(outreachModes).default('preview'),
    /** Owners approve every sequence before anything is sent. */
    requireApproval: z.boolean().default(true),
    /** New mailboxes need a slow start: 10 a day for the first weeks. */
    dailyCap: z.number().int().min(1).max(200).default(10),
    /** Emails per 15-minute run, so a day's sends are spread out. */
    perRun: z.number().int().min(1).max(10).default(2),
    /** Sending hours, Central time, Monday to Friday. */
    windowStart: z.number().int().min(0).max(23).default(9),
    windowEnd: z.number().int().min(1).max(24).default(16),
    /** Business days to wait before each follow-up. Its length is how many follow-ups there are. */
    followUpDays: z
      .array(z.number().int().min(1).max(30))
      .max(MAX_STEPS - 1)
      .default([3, 5]),
    allowedCountries: z.array(country).min(1).max(30).default(['US']),
    /** Shown as the sender and in the signature. Empty means the founder's name from Settings. */
    senderName: z.string().trim().max(80).default(''),
    /** Required by CAN-SPAM in every commercial email. Live sending waits until it is filled in. */
    postalAddress: z.string().trim().max(200).default(''),
    /** Emails the notification addresses as soon as someone replies. */
    notifyReplies: z.boolean().default(true),
  })
  .refine((s) => s.windowEnd > s.windowStart, {
    message: 'Sending must end after it starts.',
    path: ['windowEnd'],
  });

export type OutreachSettings = z.infer<typeof outreachSettingsSchema>;
export const defaultOutreachSettings: OutreachSettings = outreachSettingsSchema.parse({});

/** Enrollment statuses. Everything after `active` is final. */
export const ENROLLMENT_STATUSES = [
  'pending_approval',
  'active',
  'completed',
  'replied',
  'bounced',
  'opted_out',
  'cancelled',
  'rejected',
] as const;
export type EnrollmentStatus = (typeof ENROLLMENT_STATUSES)[number];
export const OPEN_ENROLLMENT: EnrollmentStatus[] = ['pending_approval', 'active'];

export const SUPPRESSION_REASONS = [
  'unsubscribed',
  'asked_to_stop',
  'bounced',
  'complaint',
  'manual',
] as const;
export type SuppressionReason = (typeof SUPPRESSION_REASONS)[number];

/** Text a template left behind: [First name], {{company}}, {firstName}. */
export function findPlaceholders(text: string): string[] {
  return [...text.matchAll(/\[[^\]\n]{1,40}\]|\{\{[^}\n]*\}\}|\{[A-Za-z_]{2,30}\}/g)].map((m) => m[0]);
}

export const emailDomain = (email: string) => email.slice(email.lastIndexOf('@') + 1).toLowerCase();

/** What Koral appends to every outreach email. Agents and owners write only the message. */
export function outreachFooter(input: {
  senderName: string;
  businessName: string;
  siteUrl: string;
  postalAddress: string;
  unsubscribeUrl: string;
}): string {
  const site = input.siteUrl.replace(/^https?:\/\//, '').replace(/\/$/, '');
  return [
    input.senderName,
    input.businessName,
    site,
    '',
    '--',
    input.postalAddress,
    `Not interested? Reply "no thanks", or unsubscribe here: ${input.unsubscribeUrl}`,
  ].join('\n');
}

const OPT_OUT =
  /\b(unsubscribe|remove me|take me off|stop (emailing|contacting|sending)|do not (email|contact)|don't (email|contact)|no thanks|not interested)\b/i;

/** A reply that asks not to be emailed again. Koral stops either way; this also blocks the address. */
export const looksLikeOptOut = (text: string) => OPT_OUT.test(text);

/** Out-of-office and other automatic answers, which do not count as a reply. */
export function looksLikeAutoReply(h: {
  subject?: string;
  autoSubmitted?: string;
  autoReplyHeader?: boolean;
}) {
  if (h.autoSubmitted && h.autoSubmitted.toLowerCase() !== 'no') return true;
  if (h.autoReplyHeader) return true;
  return /^(automatic reply|auto[- ]?reply|out of (the )?office|autoreply)\b/i.test(h.subject ?? '');
}

/** Delivery failure notices come from these senders. */
export const isBounceSender = (from: string) => /\b(mailer-daemon|postmaster)@/i.test(from);
