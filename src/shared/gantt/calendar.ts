import { toDay, weekday, isIsoDate } from '../dates';
import type { GanttCalendar } from '../types';

/**
 * Working-day arithmetic over day numbers (days since 1970-01-01).
 * A day is working when its weekday is a workday and it is not a holiday.
 */
export interface WorkCalendar {
  isWorking(day: number): boolean;
  /** First working day on or after `day`. */
  nextWorking(day: number): number;
  /** Last working day on or before `day`. */
  prevWorking(day: number): number;
  /**
   * The working day `n` working days after `day` (before it, for negative `n`).
   * A non-working `day` is first snapped forward (n >= 0) or backward (n < 0).
   */
  addWorkingDays(day: number, n: number): number;
  /** Number of working days in the inclusive range; 0 when `end < start`. */
  workingDaysBetween(start: number, end: number): number;
}

/** Bound on any single search for a working day, so a degenerate calendar cannot hang the caller. */
const SEARCH_LIMIT = 100_000;

function lowerBound(sorted: number[], value: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid]! < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function makeCalendar(cfg: GanttCalendar): WorkCalendar {
  // work[1..7] by ISO weekday. A calendar with no workdays would make every search
  // endless, so it is read as "every weekday is worked".
  const work: boolean[] = new Array(8).fill(false);
  let perWeek = 0;
  for (const d of cfg.workdays ?? []) {
    if (Number.isInteger(d) && d >= 1 && d <= 7 && !work[d]) {
      work[d] = true;
      perWeek++;
    }
  }
  if (perWeek === 0) {
    for (let d = 1; d <= 7; d++) work[d] = true;
    perWeek = 7;
  }

  // Only holidays that fall on a workday change anything; keep those, sorted, for range counts.
  const holidaySet = new Set<number>();
  for (const iso of cfg.holidays ?? []) {
    if (!isIsoDate(iso)) continue;
    const day = toDay(iso);
    if (Number.isFinite(day) && work[weekday(day)]) holidaySet.add(day);
  }
  const holidays = [...holidaySet].sort((a, b) => a - b);

  const isWorking = (day: number): boolean => work[weekday(day)] === true && !holidaySet.has(day);

  const nextWorking = (day: number): number => {
    if (!Number.isFinite(day)) return day;
    let d = day;
    for (let i = 0; i < SEARCH_LIMIT && !isWorking(d); i++) d++;
    return d;
  };

  const prevWorking = (day: number): number => {
    if (!Number.isFinite(day)) return day;
    let d = day;
    for (let i = 0; i < SEARCH_LIMIT && !isWorking(d); i++) d--;
    return d;
  };

  const addWorkingDays = (day: number, n: number): number => {
    if (!Number.isFinite(day) || !Number.isFinite(n)) return day;
    let steps = Math.trunc(n);
    if (steps >= 0) {
      let d = nextWorking(day);
      for (; steps > 0; steps--) d = nextWorking(d + 1);
      return d;
    }
    let d = prevWorking(day);
    for (; steps < 0; steps++) d = prevWorking(d - 1);
    return d;
  };

  const workingDaysBetween = (start: number, end: number): number => {
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return 0;
    const total = end - start + 1;
    const weeks = Math.floor(total / 7);
    let count = weeks * perWeek;
    for (let d = start + weeks * 7; d <= end; d++) if (work[weekday(d)]) count++;
    count -= lowerBound(holidays, end + 1) - lowerBound(holidays, start);
    return count;
  };

  return { isWorking, nextWorking, prevWorking, addWorkingDays, workingDaysBetween };
}
