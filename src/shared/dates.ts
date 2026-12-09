/**
 * Calendar-date helpers. The app plans in whole days, so dates are carried as
 * 'YYYY-MM-DD' strings and computed on as day numbers (days since 1970-01-01, UTC).
 * Nothing here consults the local time zone except `todayIso`.
 */

const MS_PER_DAY = 86_400_000;

/** 'YYYY-MM-DD' (or any ISO string starting with it) -> day number. */
export function toDay(iso: string): number {
  const y = Number(iso.slice(0, 4));
  const m = Number(iso.slice(5, 7));
  const d = Number(iso.slice(8, 10));
  return Math.round(Date.UTC(y, m - 1, d) / MS_PER_DAY);
}

export function fromDay(day: number): string {
  return new Date(day * MS_PER_DAY).toISOString().slice(0, 10);
}

/** ISO weekday of a day number: 1 = Monday ... 7 = Sunday. */
export function weekday(day: number): number {
  // 1970-01-01 was a Thursday (ISO 4).
  return ((((day + 3) % 7) + 7) % 7) + 1;
}

export function todayIso(now: Date = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function isIsoDate(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value);
}

export function addDays(iso: string, days: number): string {
  return fromDay(toDay(iso) + days);
}

/** Parts of a day number in the proleptic Gregorian calendar (UTC). */
export function dayParts(day: number): { year: number; month: number; date: number } {
  const dt = new Date(day * MS_PER_DAY);
  return { year: dt.getUTCFullYear(), month: dt.getUTCMonth() + 1, date: dt.getUTCDate() };
}

export function dayOf(year: number, month: number, date: number): number {
  return Math.round(Date.UTC(year, month - 1, date) / MS_PER_DAY);
}

/** ISO-8601 week number of a day. */
export function isoWeek(day: number): number {
  // The ISO week belongs to the year of its Thursday.
  const thursday = day - weekday(day) + 4;
  const { year } = dayParts(thursday);
  const jan1 = dayOf(year, 1, 1);
  return Math.floor((thursday - jan1) / 7) + 1;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function monthName(month: number): string {
  return MONTHS[month - 1] ?? '';
}

/** "12 Mar 2026" */
export function formatDate(iso: string): string {
  const { year, month, date } = dayParts(toDay(iso));
  return `${date} ${monthName(month)} ${year}`;
}

/** "12 Mar 2026 14:05" in local time, for timestamps. */
export function formatDateTime(iso: string): string {
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso;
  const hh = String(dt.getHours()).padStart(2, '0');
  const mm = String(dt.getMinutes()).padStart(2, '0');
  return `${dt.getDate()} ${monthName(dt.getMonth() + 1)} ${dt.getFullYear()} ${hh}:${mm}`;
}

/**
 * Jira-style duration text from seconds, using an 8-hour day and 5-day week: "1w 2d 4h".
 */
export function formatDuration(seconds: number, hoursPerDay = 8, daysPerWeek = 5): string {
  if (!Number.isFinite(seconds)) return '';
  const sign = seconds < 0 ? '-' : '';
  let minutes = Math.round(Math.abs(seconds) / 60);
  const minPerDay = hoursPerDay * 60;
  const minPerWeek = minPerDay * daysPerWeek;
  const w = Math.floor(minutes / minPerWeek);
  minutes -= w * minPerWeek;
  const d = Math.floor(minutes / minPerDay);
  minutes -= d * minPerDay;
  const h = Math.floor(minutes / 60);
  const m = minutes - h * 60;
  const parts: string[] = [];
  if (w) parts.push(`${w}w`);
  if (d) parts.push(`${d}d`);
  if (h) parts.push(`${h}h`);
  if (m) parts.push(`${m}m`);
  return parts.length ? sign + parts.join(' ') : '0m';
}

/** Parses "1w 2d 4h 30m" (or a bare number of hours) into seconds; null if unparseable. */
export function parseDuration(text: string, hoursPerDay = 8, daysPerWeek = 5): number | null {
  const trimmed = text.trim().toLowerCase();
  if (!trimmed) return null;
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Math.round(Number(trimmed) * 3600);
  const re = /(\d+(?:\.\d+)?)\s*([wdhm])/g;
  let total = 0;
  let matched = '';
  for (let m = re.exec(trimmed); m; m = re.exec(trimmed)) {
    const n = Number(m[1]);
    const unit = m[2];
    matched += m[0];
    if (unit === 'w') total += n * daysPerWeek * hoursPerDay * 3600;
    else if (unit === 'd') total += n * hoursPerDay * 3600;
    else if (unit === 'h') total += n * 3600;
    else total += n * 60;
  }
  if (matched.replace(/\s/g, '').length !== trimmed.replace(/\s/g, '').length) return null;
  return Math.round(total);
}
