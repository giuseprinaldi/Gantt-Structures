import { describe, expect, it } from 'vitest';
import { toDay, weekday } from '../dates';
import { makeCalendar } from './calendar';

// 2026-03-02 is a Monday. Offsets: 0 Mon, 4 Fri, 5 Sat, 6 Sun, 7 next Mon.
const MON = toDay('2026-03-02');
const d = (offset: number) => MON + offset;

describe('makeCalendar', () => {
  const cal = makeCalendar({ workdays: [1, 2, 3, 4, 5], holidays: [] });

  it('anchors the test week on a Monday', () => {
    expect(weekday(MON)).toBe(1);
  });

  it('knows working days from weekends', () => {
    expect(cal.isWorking(d(0))).toBe(true);
    expect(cal.isWorking(d(4))).toBe(true);
    expect(cal.isWorking(d(5))).toBe(false);
    expect(cal.isWorking(d(6))).toBe(false);
    expect(cal.isWorking(d(7))).toBe(true);
  });

  it('snaps forward and backward to working days', () => {
    expect(cal.nextWorking(d(2))).toBe(d(2));
    expect(cal.nextWorking(d(5))).toBe(d(7));
    expect(cal.nextWorking(d(6))).toBe(d(7));
    expect(cal.prevWorking(d(2))).toBe(d(2));
    expect(cal.prevWorking(d(5))).toBe(d(4));
    expect(cal.prevWorking(d(6))).toBe(d(4));
  });

  it('adds working days across weekends', () => {
    expect(cal.addWorkingDays(d(0), 0)).toBe(d(0));
    expect(cal.addWorkingDays(d(0), 4)).toBe(d(4));
    expect(cal.addWorkingDays(d(0), 5)).toBe(d(7));
    expect(cal.addWorkingDays(d(4), 1)).toBe(d(7));
    expect(cal.addWorkingDays(d(3), 10)).toBe(d(17));
  });

  it('subtracts working days across weekends', () => {
    expect(cal.addWorkingDays(d(7), -1)).toBe(d(4));
    expect(cal.addWorkingDays(d(7), -5)).toBe(d(0));
    expect(cal.addWorkingDays(d(8), -6)).toBe(d(0));
  });

  it('snaps a non-working origin in the direction of travel', () => {
    expect(cal.addWorkingDays(d(5), 0)).toBe(d(7));
    expect(cal.addWorkingDays(d(5), 1)).toBe(d(8));
    expect(cal.addWorkingDays(d(5), -1)).toBe(d(3));
  });

  it('counts working days inclusively', () => {
    expect(cal.workingDaysBetween(d(0), d(0))).toBe(1);
    expect(cal.workingDaysBetween(d(0), d(4))).toBe(5);
    expect(cal.workingDaysBetween(d(0), d(6))).toBe(5);
    expect(cal.workingDaysBetween(d(0), d(7))).toBe(6);
    expect(cal.workingDaysBetween(d(4), d(7))).toBe(2);
    expect(cal.workingDaysBetween(d(5), d(6))).toBe(0);
    expect(cal.workingDaysBetween(d(0), d(27))).toBe(20);
    expect(cal.workingDaysBetween(d(3), d(2))).toBe(0);
  });

  it('agrees with a day-by-day count over a long range', () => {
    const withHolidays = makeCalendar({
      workdays: [1, 2, 3, 4, 6],
      holidays: ['2026-03-04', '2026-03-07', '2026-03-08', '2026-04-01', '2026-05-25'],
    });
    for (const [from, to] of [
      [0, 100],
      [3, 59],
      [-40, 12],
      [5, 5],
    ] as const) {
      let expected = 0;
      for (let day = d(from); day <= d(to); day++) if (withHolidays.isWorking(day)) expected++;
      expect(withHolidays.workingDaysBetween(d(from), d(to))).toBe(expected);
    }
  });

  it('treats holidays as non-working', () => {
    const h = makeCalendar({ workdays: [1, 2, 3, 4, 5], holidays: ['2026-03-06', '2026-03-09'] });
    expect(h.isWorking(d(4))).toBe(false);
    expect(h.nextWorking(d(4))).toBe(d(8)); // Fri and Mon are holidays
    expect(h.prevWorking(d(7))).toBe(d(3));
    expect(h.addWorkingDays(d(3), 1)).toBe(d(8));
    expect(h.addWorkingDays(d(8), -1)).toBe(d(3));
    expect(h.workingDaysBetween(d(0), d(8))).toBe(5);
  });

  it('ignores holidays that fall on a weekend anyway, and malformed entries', () => {
    const h = makeCalendar({ workdays: [1, 2, 3, 4, 5], holidays: ['2026-03-07', 'not-a-date', ''] });
    expect(h.workingDaysBetween(d(0), d(13))).toBe(10);
  });

  it('supports other working weeks', () => {
    const sixDay = makeCalendar({ workdays: [1, 2, 3, 4, 5, 6], holidays: [] });
    expect(sixDay.isWorking(d(5))).toBe(true);
    expect(sixDay.addWorkingDays(d(0), 6)).toBe(d(7));
    expect(sixDay.workingDaysBetween(d(0), d(6))).toBe(6);
  });

  it('treats every day as working when no workdays are configured', () => {
    const none = makeCalendar({ workdays: [], holidays: [] });
    expect(none.isWorking(d(5))).toBe(true);
    expect(none.nextWorking(d(6))).toBe(d(6));
    expect(none.addWorkingDays(d(0), 10)).toBe(d(10));
    expect(none.workingDaysBetween(d(0), d(13))).toBe(14);
  });

  it('ignores out-of-range workday values', () => {
    const odd = makeCalendar({ workdays: [0, 8, 1.5, 3], holidays: [] });
    expect(odd.isWorking(d(2))).toBe(true); // Wednesday
    expect(odd.isWorking(d(0))).toBe(false);
    expect(odd.nextWorking(d(3))).toBe(d(9));
  });
});
