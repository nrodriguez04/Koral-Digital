import { z } from 'zod';

/**
 * Off does nothing. Preview records what would happen in the automation log and changes
 * nothing else. Live does it.
 */
export const automationModes = ['off', 'preview', 'live'] as const;
export type AutomationMode = (typeof automationModes)[number];

export const ACKNOWLEDGMENT_PLACEHOLDERS = ['firstName', 'company', 'founderName', 'businessName'] as const;

export const defaultAcknowledgment = {
  subject: 'We received your message',
  body: [
    'Hi {firstName},',
    '',
    'Thanks for contacting {businessName}. This is an automatic note to confirm that your message about {company} reached us.',
    '',
    '{founderName} will reply personally within one business day. If anything is urgent, reply to this email.',
    '',
    '{businessName}',
  ].join('\n'),
};

const mode = z.enum(automationModes);

/** Stored in site_settings under the key `automation`. New installs start in preview. */
export const automationSettingsSchema = z.object({
  /** One switch that stops everything, whatever the modes below say. */
  paused: z.boolean().default(false),
  /** Assign each new website inquiry and add a dated reply task. */
  inquiryFollowUp: mode.default('preview'),
  /** Email the person who wrote in to say their message arrived. */
  acknowledgment: mode.default('preview'),
  /** One email a day to the notification addresses in Settings. */
  dailyDigest: mode.default('preview'),
  /** Who new inquiries go to. Empty means the first active owner. */
  leadOwnerId: z.string().uuid().nullable().default(null),
  /** The reply task's due time, counted in working hours (Mon–Fri, 9–5 Central). */
  responseHours: z.number().int().min(1).max(40).default(4),
  /** Business-time hour after which the day's digest goes out. */
  digestHour: z.number().int().min(0).max(23).default(7),
  acknowledgmentSubject: z.string().trim().min(3).max(120).default(defaultAcknowledgment.subject),
  acknowledgmentBody: z.string().trim().min(20).max(2000).default(defaultAcknowledgment.body),
});

export type AutomationSettings = z.infer<typeof automationSettingsSchema>;

export const defaultAutomationSettings: AutomationSettings = automationSettingsSchema.parse({});

/** Fills {firstName}-style placeholders; anything else in braces is left as written. */
export function renderTemplate(template: string, values: Partial<Record<string, string>>): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) =>
    (ACKNOWLEDGMENT_PLACEHOLDERS as readonly string[]).includes(key) ? (values[key] ?? '') : match,
  );
}
