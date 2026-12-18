export const BUSINESS_TZ = 'America/Chicago';

function tzOffsetMinutes(date: Date, timeZone = BUSINESS_TZ) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(date);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  const asUtc = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour'),
    get('minute'),
    get('second'),
  );
  return (asUtc - date.getTime()) / 60000;
}

/** Parses a `datetime-local` ("YYYY-MM-DDTHH:mm") or `date` ("YYYY-MM-DD") value as business-local time. */
export function parseBusinessDate(value: string | null | undefined): Date | null {
  if (!value) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?$/.exec(value.trim());
  if (!m) return null;
  const [, y, mo, d, h = '12', mi = '00'] = m;
  const guess = new Date(Date.UTC(+y!, +mo! - 1, +d!, +h, +mi));
  const offset = tzOffsetMinutes(guess);
  return new Date(guess.getTime() - offset * 60000);
}

/** Formats a Date for a `datetime-local` input in business time. */
export function toBusinessInput(date: Date | null | undefined, withTime = true): string {
  if (!date) return '';
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: BUSINESS_TZ,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(date);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '00';
  const d = `${get('year')}-${get('month')}-${get('day')}`;
  return withTime ? `${d}T${get('hour')}:${get('minute')}` : d;
}

export function daysAgo(days: number) {
  return new Date(Date.now() - days * 86_400_000);
}

/** Koral's working day, in business time. Holidays are not modelled. */
export const WORK_START_HOUR = 9;
export const WORK_END_HOUR = 17;

/** A Date whose UTC fields read as the business-local wall clock. Only for arithmetic. */
function toLocalClock(date: Date): Date {
  return new Date(date.getTime() + tzOffsetMinutes(date) * 60000);
}

function fromLocalClock(local: Date): Date {
  return new Date(local.getTime() - tzOffsetMinutes(local) * 60000);
}

function atMinuteOfDay(local: Date, minute: number, addDays = 0): Date {
  return new Date(
    Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + addDays, 0, minute),
  );
}

/**
 * Adds working time: only Mon–Fri between WORK_START_HOUR and WORK_END_HOUR count. Four
 * working hours from Friday 4 PM is Monday noon.
 */
export function addWorkingHours(from: Date, hours: number): Date {
  const start = WORK_START_HOUR * 60;
  const end = WORK_END_HOUR * 60;
  let t = toLocalClock(from);
  let remaining = Math.max(0, Math.round(hours * 60));
  for (let guard = 0; guard < 1000; guard++) {
    const weekday = t.getUTCDay();
    const minute = t.getUTCHours() * 60 + t.getUTCMinutes();
    if (weekday === 0 || weekday === 6 || minute >= end) {
      t = atMinuteOfDay(t, start, 1);
      continue;
    }
    if (minute < start) {
      t = atMinuteOfDay(t, start);
      continue;
    }
    const available = end - minute;
    if (remaining <= available) return fromLocalClock(new Date(t.getTime() + remaining * 60000));
    remaining -= available;
    t = atMinuteOfDay(t, start, 1);
  }
  return fromLocalClock(t);
}

/** The business-local calendar day, "YYYY-MM-DD". */
export function businessDay(date: Date): string {
  return toBusinessInput(date, false);
}

/** The business-local hour, 0–23. */
export function businessHour(date: Date): number {
  return toLocalClock(date).getUTCHours();
}

/** The first instant of the next business-local day. */
export function endOfBusinessDay(date: Date): Date {
  return fromLocalClock(atMinuteOfDay(toLocalClock(date), 0, 1));
}

/** True Monday to Friday in business time. Holidays are not modelled. */
export function isBusinessDay(date: Date): boolean {
  const weekday = toLocalClock(date).getUTCDay();
  return weekday !== 0 && weekday !== 6;
}

/** The first instant of today's business-local day. */
export function startOfBusinessDay(date: Date): Date {
  return fromLocalClock(atMinuteOfDay(toLocalClock(date), 0));
}

/**
 * `days` business days after `from`, at `hour` business time. Three business days after a
 * Thursday is the following Tuesday.
 */
export function addBusinessDays(from: Date, days: number, hour: number): Date {
  let t = toLocalClock(from);
  let left = Math.max(0, Math.round(days));
  while (left > 0) {
    t = atMinuteOfDay(t, 0, 1);
    const weekday = t.getUTCDay();
    if (weekday !== 0 && weekday !== 6) left--;
  }
  return fromLocalClock(atMinuteOfDay(t, Math.round(hour * 60)));
}
