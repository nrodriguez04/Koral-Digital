import { describe, expect, it } from 'vitest';
import { renderTemplate } from '@/lib/automation-schema';
import { isScheduledCall, issueScheduleToken, revokeScheduleToken } from '@/lib/automation-trigger';
import {
  addWorkingHours,
  businessDay,
  businessHour,
  endOfBusinessDay,
  parseBusinessDate,
  toBusinessInput,
} from '@/lib/dates';

const at = (local: string) => parseBusinessDate(local)!;
const plus = (local: string, hours: number) => toBusinessInput(addWorkingHours(at(local), hours));

describe('working hours (Mon–Fri, 9–5 Central)', () => {
  it('adds within the same day', () => {
    expect(plus('2026-12-16T10:00', 4)).toBe('2026-12-16T14:00'); // Wednesday
  });
  it('rolls past 5 PM into the next morning', () => {
    expect(plus('2026-12-16T15:00', 4)).toBe('2026-12-17T11:00');
  });
  it('skips the weekend', () => {
    expect(plus('2026-12-18T16:00', 4)).toBe('2026-12-21T12:00'); // Friday 4 PM → Monday noon
    expect(plus('2026-12-19T10:00', 4)).toBe('2026-12-21T13:00'); // Saturday
  });
  it('starts the clock at 9 AM for early and late arrivals', () => {
    expect(plus('2026-12-15T07:00', 4)).toBe('2026-12-15T13:00');
    expect(plus('2026-12-15T22:00', 4)).toBe('2026-12-16T13:00');
  });
  it('keeps wall-clock time across the March daylight-saving change', () => {
    const due = addWorkingHours(at('2027-03-12T16:00'), 4); // Friday before DST starts
    expect(toBusinessInput(due)).toBe('2027-03-15T12:00');
    expect(due.toISOString()).toBe('2027-03-15T17:00:00.000Z'); // CDT, UTC−5
  });
});

describe('business calendar helpers', () => {
  it('reads the day and hour in Central time', () => {
    const lateEvening = new Date('2026-12-19T03:30:00Z'); // Fri 9:30 PM CST
    expect(businessDay(lateEvening)).toBe('2026-12-18');
    expect(businessHour(lateEvening)).toBe(21);
    expect(endOfBusinessDay(lateEvening).toISOString()).toBe('2026-12-19T06:00:00.000Z');
  });
});

describe('acknowledgment template', () => {
  it('fills known placeholders and leaves other braces alone', () => {
    expect(
      renderTemplate('Hi {firstName} from {company}. {unknown}', { firstName: 'Jo', company: 'Acme' }),
    ).toBe('Hi Jo from Acme. {unknown}');
  });
});

describe('schedule tokens', () => {
  it('accepts only a live token', () => {
    const token = issueScheduleToken();
    expect(isScheduledCall(token)).toBe(true);
    expect(isScheduledCall('guess')).toBe(false);
    expect(isScheduledCall(null)).toBe(false);
    revokeScheduleToken(token);
    expect(isScheduledCall(token)).toBe(false);
  });
});
