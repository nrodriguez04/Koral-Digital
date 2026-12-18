import { describe, expect, it } from 'vitest';
import { openSecret, sealSecret } from '@/lib/crypto';
import { addBusinessDays, isBusinessDay, parseBusinessDate, startOfBusinessDay } from '@/lib/dates';
import { buildMime } from '@/lib/mime';
import {
  defaultOutreachSettings,
  findPlaceholders,
  isBounceSender,
  looksLikeAutoReply,
  looksLikeOptOut,
  outreachFooter,
  outreachSettingsSchema,
} from '@/lib/outreach-schema';

const at = (s: string) => parseBusinessDate(s)!;

describe('business days', () => {
  it('counts Monday to Friday only and lands at the given hour', () => {
    // Thursday + 3 business days = Tuesday.
    expect(addBusinessDays(at('2026-12-17T10:30'), 3, 9)).toEqual(at('2026-12-22T09:00'));
    expect(addBusinessDays(at('2026-12-18T16:00'), 1, 9)).toEqual(at('2026-12-21T09:00'));
    expect(addBusinessDays(at('2026-12-19T12:00'), 1, 10)).toEqual(at('2026-12-21T10:00'));
  });

  it('keeps local time across the spring clock change', () => {
    const landed = addBusinessDays(at('2027-03-12T10:00'), 1, 9);
    expect(landed).toEqual(at('2027-03-15T09:00'));
    expect(landed.toISOString()).toBe('2027-03-15T14:00:00.000Z');
  });

  it('knows weekends and where today starts', () => {
    expect(isBusinessDay(at('2026-12-18T23:30'))).toBe(true);
    expect(isBusinessDay(at('2026-12-19T00:30'))).toBe(false);
    expect(startOfBusinessDay(at('2026-12-18T15:45'))).toEqual(at('2026-12-18T00:00'));
  });
});

describe('plain-text email', () => {
  const base = {
    from: { name: 'Nicolas Rodriguez', email: 'nicolas@trykoral.com' },
    to: 'pat@roofing.example',
    subject: 'Storm-season calls',
    text: 'Hi Pat,\n\nA short question.',
  };

  it('writes ASCII as 7bit with CRLF line ends', () => {
    const raw = buildMime(base);
    expect(raw).toContain('From: Nicolas Rodriguez <nicolas@trykoral.com>\r\n');
    expect(raw).toContain('Subject: Storm-season calls\r\n');
    expect(raw).toContain('Content-Transfer-Encoding: 7bit\r\n');
    expect(raw.endsWith('\r\n\r\nHi Pat,\r\n\r\nA short question.\r\n')).toBe(true);
  });

  it('encodes other text and replies in a thread', () => {
    const raw = buildMime({
      ...base,
      subject: 'Re: Quick question — roofs',
      text: 'Café “quotes” ✓',
      inReplyTo: '<abc@mail.gmail.com>',
      references: '<abc@mail.gmail.com>',
    });
    expect(raw).toContain(
      `Subject: =?UTF-8?B?${Buffer.from('Re: Quick question — roofs').toString('base64')}?=`,
    );
    expect(raw).toContain('Content-Transfer-Encoding: base64');
    expect(raw).toContain('In-Reply-To: <abc@mail.gmail.com>');
    const body = raw.split('\r\n\r\n')[1]!.replace(/\r\n/g, '');
    expect(Buffer.from(body, 'base64').toString('utf8')).toBe('Café “quotes” ✓');
  });

  it('cannot be made to add headers through a value', () => {
    const raw = buildMime({ ...base, subject: 'Hello\r\nBcc: everyone@example.com' });
    expect(raw).not.toMatch(/^Bcc:/m);
    expect(raw).toContain('Subject: Hello Bcc: everyone@example.com');
  });
});

describe('outreach rules', () => {
  it('finds template text left in a draft', () => {
    expect(findPlaceholders('Hi [First Name], about {{company}} and {firstName}.')).toEqual([
      '[First Name]',
      '{{company}}',
      '{firstName}',
    ]);
    expect(findPlaceholders('Hi Pat, saw your 4.9-star reviews (212 of them).')).toEqual([]);
  });

  it('recognises opt-outs, automatic replies and bounces', () => {
    expect(looksLikeOptOut('Please remove me from your list')).toBe(true);
    expect(looksLikeOptOut('No thanks, we are set.')).toBe(true);
    expect(looksLikeOptOut('Sure, call me Tuesday at 3')).toBe(false);
    expect(looksLikeAutoReply({ subject: 'Automatic reply: Storm-season calls' })).toBe(true);
    expect(looksLikeAutoReply({ subject: 'Re: Storm-season calls', autoSubmitted: 'auto-replied' })).toBe(
      true,
    );
    expect(looksLikeAutoReply({ subject: 'Re: Storm-season calls', autoSubmitted: 'no' })).toBe(false);
    expect(isBounceSender('Mail Delivery Subsystem <mailer-daemon@googlemail.com>')).toBe(true);
    expect(isBounceSender('Pat <pat@roofing.example>')).toBe(false);
  });

  it('signs every email with a postal address and a way out', () => {
    const footer = outreachFooter({
      senderName: 'Nicolas Rodriguez',
      businessName: 'Koral Digital',
      siteUrl: 'https://koraldigital.com/',
      postalAddress: 'PO Box 1, Frisco, TX 75034',
      unsubscribeUrl: 'https://koraldigital.com/unsubscribe/x',
    });
    expect(footer).toContain('koraldigital.com\n');
    expect(footer).toContain('PO Box 1, Frisco, TX 75034');
    expect(footer).toContain('unsubscribe here: https://koraldigital.com/unsubscribe/x');
  });

  it('defaults to a slow, approved, preview-first start', () => {
    expect(defaultOutreachSettings).toMatchObject({
      sending: 'preview',
      requireApproval: true,
      dailyCap: 10,
      followUpDays: [3, 5],
      allowedCountries: ['US'],
    });
    expect(outreachSettingsSchema.safeParse({ windowStart: 16, windowEnd: 9 }).success).toBe(false);
    expect(outreachSettingsSchema.parse({ allowedCountries: ['us', 'ca'] }).allowedCountries).toEqual([
      'US',
      'CA',
    ]);
  });
});

describe('stored credentials', () => {
  it('round-trips and refuses anything altered', () => {
    const sealed = sealSecret('1//refresh-token');
    expect(sealed).not.toContain('refresh-token');
    expect(openSecret(sealed)).toBe('1//refresh-token');
    const parts = sealed.split('.');
    parts[3] = Buffer.from('other').toString('base64url');
    expect(openSecret(parts.join('.'))).toBeNull();
    expect(openSecret('nonsense')).toBeNull();
  });
});
