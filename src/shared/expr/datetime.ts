/**
 * Date, time and duration helpers for the formula language.
 *
 * Dates are epoch milliseconds. Calendar arithmetic (YEAR, DAY, TODAY,
 * DAYS_BETWEEN, ...) is done in the local time zone of the machine evaluating
 * the formula, so a host must turn date-only values into local midnight: use
 * `parseDateText('2026-03-12')`, not `Date.parse`.
 */

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export const MS_SECOND = 1000;
export const MS_MINUTE = 60_000;
export const MS_HOUR = 3_600_000;
export const MS_DAY = 86_400_000;

function local(y: number, mo: number, d: number, h = 0, mi = 0, s = 0, ms = 0): number | undefined {
  const dt = new Date(y, mo - 1, d, h, mi, s, ms);
  // Two-digit years would otherwise land in 19xx.
  if (y >= 0 && y < 100) dt.setFullYear(y);
  const t = dt.getTime();
  return Number.isNaN(t) ? undefined : t;
}

function monthIndex(name: string): number {
  return MONTHS.indexOf(name.slice(0, 3).toLowerCase()) + 1;
}

function fullYear(text: string): number {
  const y = Number(text);
  return text.length <= 2 ? 2000 + y : y;
}

function clock(h: string | undefined, mi: string | undefined, s: string | undefined, ampm: string | undefined) {
  let hour = h ? Number(h) : 0;
  if (ampm) {
    const pm = ampm.toLowerCase() === 'pm';
    if (pm && hour < 12) hour += 12;
    if (!pm && hour === 12) hour = 0;
  }
  return { hour, minute: mi ? Number(mi) : 0, second: s ? Number(s) : 0 };
}

const TIME = String.raw`(?:[T ]+(\d{1,2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,3}))?)?\s*(am|pm)?)?`;
const ISO_RE = new RegExp(String.raw`^(\d{4})[-/](\d{1,2})[-/](\d{1,2})${TIME}\s*(z|[+-]\d{2}:?\d{2})?$`, 'i');
const JIRA_RE = new RegExp(String.raw`^(\d{1,2})[/ -]([a-z]{3,9})[/ -](\d{2}|\d{4})${TIME}$`, 'i');
const US_RE = new RegExp(String.raw`^([a-z]{3,9})\.? (\d{1,2}),? (\d{4})${TIME}$`, 'i');

/**
 * Parses date text into epoch milliseconds. Understands ISO dates and
 * date-times (with or without zone), `2026/03/12`, Jira's `12/Mar/26` and
 * `12 Mar 2026`, and `March 12, 2026`. Text without a zone is local time.
 */
export function parseDateText(text: string): number | undefined {
  const s = text.trim();
  if (!s) return undefined;
  let m = ISO_RE.exec(s);
  if (m) {
    const { hour, minute, second } = clock(m[4], m[5], m[6], m[8]);
    const ms = m[7] ? Number(m[7].padEnd(3, '0')) : 0;
    const zone = m[9];
    if (!zone) return local(Number(m[1]), Number(m[2]), Number(m[3]), hour, minute, second, ms);
    let offsetMin = 0;
    if (zone.toLowerCase() !== 'z') {
      const sign = zone[0] === '-' ? -1 : 1;
      const digits = zone.slice(1).replace(':', '');
      offsetMin = sign * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2, 4)));
    }
    return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), hour, minute, second, ms) - offsetMin * MS_MINUTE;
  }
  m = JIRA_RE.exec(s);
  if (m) {
    const month = monthIndex(m[2]!);
    if (!month) return undefined;
    const { hour, minute, second } = clock(m[4], m[5], m[6], m[8]);
    return local(fullYear(m[3]!), month, Number(m[1]), hour, minute, second);
  }
  m = US_RE.exec(s);
  if (m) {
    const month = monthIndex(m[1]!);
    if (!month) return undefined;
    const { hour, minute, second } = clock(m[4], m[5], m[6], m[8]);
    return local(Number(m[3]), month, Number(m[2]), hour, minute, second);
  }
  const fallback = Date.parse(s);
  return Number.isNaN(fallback) ? undefined : fallback;
}

export function makeDate(y: number, mo: number, d: number, h = 0, mi = 0, s = 0): number | undefined {
  return local(y, mo, d, h, mi, s);
}

export function truncateTime(ms: number): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export type DateUnit = 'millisecond' | 'second' | 'minute' | 'hour' | 'day' | 'week' | 'month' | 'quarter' | 'year';

const UNIT_ALIASES: Record<string, DateUnit> = {
  ms: 'millisecond',
  millisecond: 'millisecond',
  milliseconds: 'millisecond',
  s: 'second',
  sec: 'second',
  second: 'second',
  seconds: 'second',
  min: 'minute',
  minute: 'minute',
  minutes: 'minute',
  h: 'hour',
  hour: 'hour',
  hours: 'hour',
  d: 'day',
  day: 'day',
  days: 'day',
  w: 'week',
  week: 'week',
  weeks: 'week',
  m: 'month',
  month: 'month',
  months: 'month',
  q: 'quarter',
  quarter: 'quarter',
  quarters: 'quarter',
  y: 'year',
  year: 'year',
  years: 'year',
};

export function parseUnit(text: string): DateUnit | undefined {
  return UNIT_ALIASES[text.trim().toLowerCase()];
}

function addMonths(ms: number, months: number): number {
  const d = new Date(ms);
  const day = d.getDate();
  d.setDate(1);
  d.setMonth(d.getMonth() + months);
  // 31 Jan + 1 month is the last day of February, not early March.
  const lastDay = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  d.setDate(Math.min(day, lastDay));
  return d.getTime();
}

export function dateAdd(ms: number, amount: number, unit: DateUnit): number {
  switch (unit) {
    case 'millisecond':
      return ms + amount;
    case 'second':
      return ms + amount * MS_SECOND;
    case 'minute':
      return ms + amount * MS_MINUTE;
    case 'hour':
      return ms + amount * MS_HOUR;
    case 'day':
    case 'week': {
      // Calendar days, so that crossing a daylight-saving change keeps the time of day.
      const days = unit === 'week' ? amount * 7 : amount;
      const whole = Math.trunc(days);
      const d = new Date(ms);
      d.setDate(d.getDate() + whole);
      return d.getTime() + (days - whole) * MS_DAY;
    }
    case 'month':
      return addMonths(ms, Math.trunc(amount));
    case 'quarter':
      return addMonths(ms, Math.trunc(amount) * 3);
    case 'year':
      return addMonths(ms, Math.trunc(amount) * 12);
  }
}

export function dateSet(ms: number, value: number, unit: DateUnit): number | undefined {
  const d = new Date(ms);
  switch (unit) {
    case 'millisecond':
      d.setMilliseconds(value);
      break;
    case 'second':
      d.setSeconds(value);
      break;
    case 'minute':
      d.setMinutes(value);
      break;
    case 'hour':
      d.setHours(value);
      break;
    case 'day':
      d.setDate(value);
      break;
    case 'month':
      d.setMonth(value - 1);
      break;
    case 'year':
      d.setFullYear(value);
      break;
    default:
      return undefined;
  }
  return d.getTime();
}

/** Difference in local wall-clock milliseconds, i.e. unaffected by daylight-saving shifts. */
function wallClockDiff(from: number, to: number): number {
  const offFrom = new Date(from).getTimezoneOffset();
  const offTo = new Date(to).getTimezoneOffset();
  return to - from + (offFrom - offTo) * MS_MINUTE;
}

export function daysBetween(from: number, to: number): number {
  return Math.trunc(wallClockDiff(from, to) / MS_DAY);
}

export function monthsBetween(from: number, to: number): number {
  if (to < from) return -monthsBetween(to, from);
  const a = new Date(from);
  const b = new Date(to);
  let months = (b.getFullYear() - a.getFullYear()) * 12 + (b.getMonth() - a.getMonth());
  if (months > 0 && addMonths(from, months) > to) months--;
  return months;
}

/** ISO weekday, 1 = Monday ... 7 = Sunday. */
export function isoWeekday(ms: number): number {
  return ((new Date(ms).getDay() + 6) % 7) + 1;
}

export function isoWeek(ms: number): number {
  const d = new Date(ms);
  // The ISO week belongs to the year of its Thursday.
  const thursday = new Date(d.getFullYear(), d.getMonth(), d.getDate() - isoWeekday(ms) + 4);
  const jan1 = new Date(thursday.getFullYear(), 0, 1);
  return Math.floor(Math.round((thursday.getTime() - jan1.getTime()) / MS_DAY) / 7) + 1;
}

export function startOfMonth(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), 1).getTime();
}

export function endOfMonth(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth() + 1, 0).getTime();
}

function pad(n: number, width: number): string {
  return String(Math.abs(n)).padStart(width, '0');
}

function zoneOffset(d: Date, colon: boolean): string {
  const off = -d.getTimezoneOffset();
  const sign = off < 0 ? '-' : '+';
  const abs = Math.abs(off);
  return `${sign}${pad(Math.floor(abs / 60), 2)}${colon ? ':' : ''}${pad(abs % 60, 2)}`;
}

/** Formats with the common letters of Java's SimpleDateFormat / DateTimeFormatter patterns. */
export function formatDateTime(ms: number, pattern: string, utc = false): string {
  const src = new Date(ms);
  // For UTC output, shift so that the local getters read UTC fields.
  const d = utc ? new Date(ms + src.getTimezoneOffset() * MS_MINUTE) : src;
  let out = '';
  let i = 0;
  while (i < pattern.length) {
    const c = pattern[i]!;
    if (c === "'") {
      if (pattern[i + 1] === "'") {
        out += "'";
        i += 2;
        continue;
      }
      let j = i + 1;
      while (j < pattern.length && pattern[j] !== "'") j++;
      out += pattern.slice(i + 1, j);
      i = j + 1;
      continue;
    }
    if (!/[a-zA-Z]/.test(c)) {
      out += c;
      i++;
      continue;
    }
    let j = i;
    while (j < pattern.length && pattern[j] === c) j++;
    const n = j - i;
    i = j;
    switch (c) {
      case 'y':
      case 'u':
        out += n === 2 ? pad(d.getFullYear() % 100, 2) : pad(d.getFullYear(), n);
        break;
      case 'M':
      case 'L':
        if (n >= 4) out += MONTH_NAMES[d.getMonth()];
        else if (n === 3) out += MONTH_NAMES[d.getMonth()]!.slice(0, 3);
        else out += pad(d.getMonth() + 1, n);
        break;
      case 'd':
        out += pad(d.getDate(), n);
        break;
      case 'E':
        out += n >= 4 ? DAY_NAMES[d.getDay()] : DAY_NAMES[d.getDay()]!.slice(0, 3);
        break;
      case 'H':
        out += pad(d.getHours(), n);
        break;
      case 'h':
        out += pad(d.getHours() % 12 === 0 ? 12 : d.getHours() % 12, n);
        break;
      case 'm':
        out += pad(d.getMinutes(), n);
        break;
      case 's':
        out += pad(d.getSeconds(), n);
        break;
      case 'S':
        out += pad(d.getMilliseconds(), 3).slice(0, n).padEnd(n, '0');
        break;
      case 'a':
        out += d.getHours() < 12 ? 'AM' : 'PM';
        break;
      case 'Z':
        out += utc ? '+0000' : zoneOffset(src, false);
        break;
      case 'X':
      case 'x':
        out += utc ? (c === 'X' ? 'Z' : '+00:00') : zoneOffset(src, n >= 3);
        break;
      case 'w':
        out += pad(isoWeek(d.getTime()), n);
        break;
      default:
        out += c.repeat(n);
    }
  }
  return out;
}

/** Parses text against a Java-style pattern (numeric fields, month names, AM/PM, quoted literals). */
export function parseDateTimeWithPattern(text: string, pattern: string): number | undefined {
  let regex = '^\\s*';
  const fields: string[] = [];
  let i = 0;
  while (i < pattern.length) {
    const c = pattern[i]!;
    if (c === "'") {
      let j = i + 1;
      while (j < pattern.length && pattern[j] !== "'") j++;
      regex += escapeRegex(pattern.slice(i + 1, j) || "'");
      i = j + 1;
      continue;
    }
    if (!/[a-zA-Z]/.test(c)) {
      regex += c === ' ' ? '\\s+' : escapeRegex(c);
      i++;
      continue;
    }
    let j = i;
    while (j < pattern.length && pattern[j] === c) j++;
    const n = j - i;
    i = j;
    if ((c === 'M' || c === 'L') && n >= 3) {
      regex += '([A-Za-z]+)\\.?';
      fields.push('monthName');
    } else if (c === 'E') {
      regex += '[A-Za-z]+\\.?';
    } else if (c === 'a') {
      regex += '([AaPp][Mm])';
      fields.push('ampm');
    } else if ('yuMLdHhmsS'.includes(c)) {
      regex += c === 'y' && n === 4 ? '(\\d{4})' : c === 'S' ? '(\\d{1,3})' : `(\\d{1,${c === 'y' ? 4 : 2}})`;
      fields.push(c === 'u' ? 'y' : c === 'L' ? 'M' : c);
    } else {
      return undefined;
    }
  }
  const m = new RegExp(`${regex}\\s*$`).exec(text);
  if (!m) return undefined;
  let y = new Date().getFullYear();
  let mo = 1;
  let d = 1;
  let h = 0;
  let mi = 0;
  let s = 0;
  let ms = 0;
  let ampm: string | undefined;
  fields.forEach((field, k) => {
    const raw = m[k + 1]!;
    switch (field) {
      case 'y':
        y = raw.length <= 2 ? 2000 + Number(raw) : Number(raw);
        break;
      case 'M':
        mo = Number(raw);
        break;
      case 'monthName':
        mo = monthIndex(raw);
        break;
      case 'd':
        d = Number(raw);
        break;
      case 'H':
      case 'h':
        h = Number(raw);
        break;
      case 'm':
        mi = Number(raw);
        break;
      case 's':
        s = Number(raw);
        break;
      case 'S':
        ms = Number(raw.padEnd(3, '0'));
        break;
      case 'ampm':
        ampm = raw.toLowerCase();
        break;
    }
  });
  if (!mo) return undefined;
  if (ampm === 'pm' && h < 12) h += 12;
  if (ampm === 'am' && h === 12) h = 0;
  return local(y, mo, d, h, mi, s, ms);
}

export function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ---------------------------------------------------------------------------
// Durations
// ---------------------------------------------------------------------------

export interface DurationScale {
  hoursPerDay: number;
  daysPerWeek: number;
}

export const CALENDAR_SCALE: DurationScale = { hoursPerDay: 24, daysPerWeek: 7 };
export const JIRA_SCALE: DurationScale = { hoursPerDay: 8, daysPerWeek: 5 };

/** "1w 2d 3h 30m 10s" -> milliseconds. A bare number means minutes, as in Jira. */
export function parseDurationText(text: string, scale: DurationScale): number | undefined {
  const s = text.trim().toLowerCase();
  if (!s) return undefined;
  if (/^[+-]?\d+(\.\d+)?$/.test(s)) return Number(s) * MS_MINUTE;
  const sign = s.startsWith('-') ? -1 : 1;
  const body = s.replace(/^[+-]\s*/, '');
  const re = /(\d+(?:\.\d+)?)\s*(w|d|h|m|s)[a-z]*\s*/gy;
  let total = 0;
  let consumed = 0;
  for (let m = re.exec(body); m; m = re.exec(body)) {
    const n = Number(m[1]);
    consumed = re.lastIndex;
    switch (m[2]) {
      case 'w':
        total += n * scale.daysPerWeek * scale.hoursPerDay * MS_HOUR;
        break;
      case 'd':
        total += n * scale.hoursPerDay * MS_HOUR;
        break;
      case 'h':
        total += n * MS_HOUR;
        break;
      case 'm':
        total += n * MS_MINUTE;
        break;
      default:
        total += n * MS_SECOND;
    }
  }
  if (consumed !== body.length || consumed === 0) return undefined;
  return sign * total;
}

export function formatDuration(ms: number, scale: DurationScale): string {
  if (!Number.isFinite(ms)) return '';
  const sign = ms < 0 ? '-' : '';
  let seconds = Math.round(Math.abs(ms) / MS_SECOND);
  const perDay = scale.hoursPerDay * 3600;
  const perWeek = perDay * scale.daysPerWeek;
  const w = Math.floor(seconds / perWeek);
  seconds -= w * perWeek;
  const d = Math.floor(seconds / perDay);
  seconds -= d * perDay;
  const h = Math.floor(seconds / 3600);
  seconds -= h * 3600;
  const m = Math.floor(seconds / 60);
  seconds -= m * 60;
  const parts: string[] = [];
  if (w) parts.push(`${w}w`);
  if (d) parts.push(`${d}d`);
  if (h) parts.push(`${h}h`);
  if (m) parts.push(`${m}m`);
  if (seconds) parts.push(`${seconds}s`);
  return parts.length ? sign + parts.join(' ') : '0m';
}
