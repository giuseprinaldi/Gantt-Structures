/**
 * The time axis: which units the two header rows show at a given zoom, and
 * where their boundaries fall.
 */
import { dayOf, dayParts, isoWeek, monthName, weekday } from '../../shared/dates';

export type Unit = 'day' | 'week' | 'month' | 'quarter' | 'year';

export interface Tick {
  /** First day of the period. */
  start: number;
  /** First day after the period. */
  end: number;
  label: string;
}

export const ZOOM_PRESETS: { name: string; zoom: number }[] = [
  { name: 'Days', zoom: 34 },
  { name: 'Weeks', zoom: 14 },
  { name: 'Months', zoom: 4.5 },
  { name: 'Quarters', zoom: 1.6 },
  { name: 'Years', zoom: 0.6 },
];

export const MIN_ZOOM = 0.3;
export const MAX_ZOOM = 60;

export function scaleFor(zoom: number): { top: Unit; bottom: Unit } {
  if (zoom >= 22) return { top: 'month', bottom: 'day' };
  if (zoom >= 7) return { top: 'month', bottom: 'week' };
  if (zoom >= 2.2) return { top: 'quarter', bottom: 'month' };
  if (zoom >= 0.9) return { top: 'year', bottom: 'quarter' };
  return { top: 'year', bottom: 'year' };
}

function startOf(unit: Unit, day: number): number {
  const { year, month } = dayParts(day);
  switch (unit) {
    case 'day':
      return day;
    case 'week':
      return day - (weekday(day) - 1);
    case 'month':
      return dayOf(year, month, 1);
    case 'quarter':
      return dayOf(year, month - ((month - 1) % 3), 1);
    case 'year':
      return dayOf(year, 1, 1);
  }
}

function next(unit: Unit, start: number): number {
  const { year, month } = dayParts(start);
  switch (unit) {
    case 'day':
      return start + 1;
    case 'week':
      return start + 7;
    case 'month':
      return dayOf(year, month + 1, 1);
    case 'quarter':
      return dayOf(year, month + 3, 1);
    case 'year':
      return dayOf(year + 1, 1, 1);
  }
}

const WEEKDAY_LETTERS = ['M', 'T', 'W', 'T', 'F', 'S', 'S'];

function label(unit: Unit, start: number, tier: 'top' | 'bottom', zoom: number): string {
  const { year, month, date } = dayParts(start);
  switch (unit) {
    case 'day':
      return zoom >= 30 ? `${WEEKDAY_LETTERS[weekday(start) - 1]} ${date}` : String(date);
    case 'week':
      return zoom * 7 >= 84 ? `${date} ${monthName(month)}` : zoom * 7 >= 52 ? `W${isoWeek(start)}` : String(date);
    case 'month':
      return tier === 'top' ? `${monthName(month)} ${year}` : zoom * 30 >= 84 ? monthName(month) : monthName(month).slice(0, 1);
    case 'quarter':
      return tier === 'top' ? `Q${Math.floor((month - 1) / 3) + 1} ${year}` : `Q${Math.floor((month - 1) / 3) + 1}`;
    case 'year':
      return String(year);
  }
}

/** The periods of `unit` that overlap the inclusive day range. */
export function ticks(unit: Unit, from: number, to: number, tier: 'top' | 'bottom', zoom: number): Tick[] {
  const out: Tick[] = [];
  let start = startOf(unit, from);
  // A guard on count keeps a mistaken range from freezing the page.
  while (start <= to && out.length < 2000) {
    const end = next(unit, start);
    out.push({ start, end, label: label(unit, start, tier, zoom) });
    start = end;
  }
  return out;
}

/** The periods used to total workload at a zoom level. */
export function bucketUnit(zoom: number): Unit {
  return zoom >= 18 ? 'day' : zoom >= 2.2 ? 'week' : 'month';
}
