import { describe, expect, it } from 'vitest';
import { toDay } from '../dates';
import type { DependencyType, ScheduleMode } from '../types';
import { makeCalendar } from './calendar';
import {
  enforce,
  reschedule,
  wouldCreateCycle,
  type SchedDep,
  type SchedTask,
  type ScheduleInput,
  type ScheduleResult,
} from './schedule';

// 2026-03-02 is a Monday. Offsets: 0 Mon, 1 Tue, 2 Wed, 3 Thu, 4 Fri, 5 Sat, 6 Sun, 7 next Mon.
const MON = toDay('2026-03-02');
const d = (offset: number | null) => (offset === null ? null : MON + offset);
const cal = makeCalendar({ workdays: [1, 2, 3, 4, 5], holidays: [] });

type TaskOpts = { mode?: ScheduleMode; milestone?: boolean; done?: boolean; parents?: string[] };

function task(id: string, start: number | null, end: number | null, opts: TaskOpts = {}): SchedTask {
  return { id, start: d(start), end: d(end), mode: opts.mode ?? 'auto', parents: opts.parents ?? [], ...opts };
}

function dep(
  id: string,
  source: string,
  target: string,
  type: DependencyType = 'FS',
  lag = 0,
  asap = false,
): SchedDep {
  return { id, source, target, type, lag, asap };
}

function plan(tasks: SchedTask[], deps: SchedDep[] = [], calendar = cal): ScheduleInput {
  return { tasks, deps, calendar };
}

/** Dates of a task after a result, as offsets from the anchor Monday. */
function at(input: ScheduleInput, res: ScheduleResult, id: string): [number | null, number | null] {
  const change = res.changes.get(id);
  const t = input.tasks.find((x) => x.id === id)!;
  const start = change ? change.start : t.start;
  const end = change ? change.end : t.end;
  return [start === null ? null : start - MON, end === null ? null : end - MON];
}

/** The input with a result's changes folded in, for multi-step scenarios. */
function applied(input: ScheduleInput, res: ScheduleResult): ScheduleInput {
  return {
    ...input,
    tasks: input.tasks.map((t) => {
      const change = res.changes.get(t.id);
      return change ? { ...t, start: change.start, end: change.end } : t;
    }),
  };
}

const move = (id: string, start: number) => ({ id, kind: 'move' as const, start: MON + start });
const set = (id: string, start: number | null, end: number | null) => ({
  id,
  kind: 'set' as const,
  start: d(start),
  end: d(end),
});

describe('finish-to-start', () => {
  it('pushes the successor when the predecessor moves later', () => {
    const input = plan([task('A', 0, 1), task('B', 2, 3)], [dep('d', 'A', 'B')]);
    const res = reschedule(input, [move('A', 2)]);
    expect(at(input, res, 'A')).toEqual([2, 3]);
    expect(at(input, res, 'B')).toEqual([4, 7]); // two working days: Fri and Mon
    expect(res.broken.size).toBe(0);
    expect(res.rejected).toEqual([]);
  });

  it('leaves the successor alone when the predecessor moves earlier', () => {
    const input = plan([task('A', 2, 3), task('B', 4, 7)], [dep('d', 'A', 'B')]);
    const res = reschedule(input, [move('A', 0)]);
    expect(at(input, res, 'A')).toEqual([0, 1]);
    expect(res.changes.has('B')).toBe(false);
  });

  it('corrects a successor dragged before its predecessor ends', () => {
    const input = plan([task('A', 0, 1), task('B', 3, 4)], [dep('d', 'A', 'B')]);
    const res = reschedule(input, [move('B', 0)]);
    expect(at(input, res, 'B')).toEqual([2, 3]);
    expect(res.broken.size).toBe(0);
  });

  it('carries the successor over a weekend', () => {
    const input = plan([task('A', 3, 4), task('B', 0, 0)], [dep('d', 'A', 'B')]);
    const res = enforce(input);
    expect(at(input, res, 'B')).toEqual([7, 7]);
  });

  it('counts lag in calendar days but lands on a working day', () => {
    // Finish Wednesday + 3 days lag = Sunday, so the successor starts Monday: a 4-day gap.
    const input = plan([task('A', 2, 2), task('B', 3, 3)], [dep('d', 'A', 'B', 'FS', 3)]);
    const res = enforce(input);
    expect(at(input, res, 'B')).toEqual([7, 7]);
  });

  it('applies negative lag as lead time', () => {
    const input = plan([task('A', 0, 4), task('B', 0, 0)], [dep('d', 'A', 'B', 'FS', -2)]);
    const res = enforce(input);
    expect(at(input, res, 'B')).toEqual([3, 3]);
  });

  it('skips holidays', () => {
    const withHoliday = makeCalendar({ workdays: [1, 2, 3, 4, 5], holidays: ['2026-03-06'] });
    const input = plan([task('A', 2, 3), task('B', 0, 1)], [dep('d', 'A', 'B')], withHoliday);
    const res = enforce(input);
    expect(at(input, res, 'B')).toEqual([7, 8]);
  });

  it('propagates down a chain', () => {
    const input = plan(
      [task('A', 0, 0), task('B', 1, 1), task('C', 2, 2), task('D', 3, 3)],
      [dep('ab', 'A', 'B'), dep('bc', 'B', 'C'), dep('cd', 'C', 'D')],
    );
    const res = reschedule(input, [move('A', 2)]);
    expect(at(input, res, 'A')).toEqual([2, 2]);
    expect(at(input, res, 'B')).toEqual([3, 3]);
    expect(at(input, res, 'C')).toEqual([4, 4]);
    expect(at(input, res, 'D')).toEqual([7, 7]);
  });

  it('lets the latest of several predecessors win', () => {
    const input = plan(
      [task('A', 0, 1), task('C', 0, 3), task('B', 0, 0)],
      [dep('ab', 'A', 'B'), dep('cb', 'C', 'B')],
    );
    const res = enforce(input);
    expect(at(input, res, 'B')).toEqual([4, 4]);
  });
});

describe('start-to-start', () => {
  it.each([
    [0, 2],
    [1, 3],
    [-1, 1],
  ])('with lag %i the successor starts on offset %i', (lag, expected) => {
    const input = plan([task('A', 2, 4), task('B', 0, 1)], [dep('d', 'A', 'B', 'SS', lag)]);
    const res = enforce(input);
    expect(at(input, res, 'B')).toEqual([expected, expected + 1]);
  });

  it('does not move a successor that already starts late enough', () => {
    const input = plan([task('A', 0, 4), task('B', 2, 3)], [dep('d', 'A', 'B', 'SS')]);
    expect(enforce(input).changes.size).toBe(0);
  });
});

describe('finish-to-finish', () => {
  it.each([
    [0, [3, 4]],
    [1, [4, 7]], // must end Saturday at the earliest, so it ends Monday
    [-1, [2, 3]],
  ])('with lag %i the successor lands on %j', (lag, expected) => {
    const input = plan([task('A', 0, 4), task('B', 0, 1)], [dep('d', 'A', 'B', 'FF', lag)]);
    const res = enforce(input);
    expect(at(input, res, 'B')).toEqual(expected);
  });

  it('does not move a successor that already ends late enough', () => {
    const input = plan([task('A', 0, 2), task('B', 1, 3)], [dep('d', 'A', 'B', 'FF')]);
    expect(enforce(input).changes.size).toBe(0);
  });
});

describe('start-to-finish', () => {
  it.each([
    [0, [0, 1]], // ends the day before the source starts
    [2, [2, 3]],
    [-1, [-3, 0]], // must end by Monday; two working days back is the previous Friday
  ])('with lag %i the successor lands on %j', (lag, expected) => {
    const input = plan([task('A', 2, 3), task('B', -7, -6)], [dep('d', 'A', 'B', 'SF', lag)]);
    const res = enforce(input);
    expect(at(input, res, 'B')).toEqual(expected);
  });
});

describe('ASAP dependencies', () => {
  const base = plan([task('A', 0, 1), task('B', 7, 8)], [dep('d', 'A', 'B', 'FS', 0, true)]);

  it('pulls the target back to its predecessor', () => {
    const res = enforce(base);
    expect(at(base, res, 'B')).toEqual([2, 3]);
  });

  it('follows the source in both directions', () => {
    const settled = applied(base, enforce(base));
    const later = reschedule(settled, [move('A', 3)]);
    expect(at(settled, later, 'A')).toEqual([3, 4]);
    expect(at(settled, later, 'B')).toEqual([7, 8]);

    const moved = applied(settled, later);
    const earlier = reschedule(moved, [move('A', 0)]);
    expect(at(moved, earlier, 'A')).toEqual([0, 1]);
    expect(at(moved, earlier, 'B')).toEqual([2, 3]);
  });

  it('rejects a user move of the pinned target', () => {
    const settled = applied(base, enforce(base));
    const res = reschedule(settled, [move('B', 7)]);
    expect(res.changes.size).toBe(0);
    expect(res.rejected).toHaveLength(1);
    expect(res.rejected[0]!.id).toBe('B');
    expect(res.rejected[0]!.reason).toMatch(/ASAP/);
  });

  it('allows resizing the side that is not pinned', () => {
    const settled = applied(base, enforce(base));
    const ok = reschedule(settled, [set('B', 2, 4)]);
    expect(ok.rejected).toEqual([]);
    expect(at(settled, ok, 'B')).toEqual([2, 4]);
    const refused = reschedule(settled, [set('B', 3, 4)]);
    expect(refused.rejected).toHaveLength(1);
    expect(refused.changes.size).toBe(0);
  });

  it('respects lag, and yields to a later plain dependency', () => {
    const input = plan(
      [task('A', 0, 1), task('C', 0, 3), task('B', 9, 9)],
      [dep('ab', 'A', 'B', 'FS', 1, true), dep('cb', 'C', 'B')],
    );
    const res = enforce(input);
    expect(at(input, res, 'B')).toEqual([4, 4]); // ASAP alone would say Thursday; C ends Thursday
    expect(res.broken.size).toBe(0);
  });

  it('pins to the ASAP date when other predecessors are already satisfied', () => {
    const input = plan(
      [task('A', 0, 1), task('C', 0, 0), task('B', 9, 9)],
      [dep('ab', 'A', 'B', 'FS', 0, true), dep('cb', 'C', 'B')],
    );
    const res = enforce(input);
    expect(at(input, res, 'B')).toEqual([2, 2]);
  });

  it('pins the end for ASAP finish-to-finish', () => {
    const input = plan([task('A', 0, 2), task('B', 7, 8)], [dep('d', 'A', 'B', 'FF', 0, true)]);
    const res = enforce(input);
    expect(at(input, res, 'B')).toEqual([1, 2]);
  });
});

describe('targets that automation may not move', () => {
  it.each(['manual', 'locked'] as const)('leaves a %s target and reports the dependency broken', (mode) => {
    const input = plan([task('A', 0, 3), task('B', 1, 2, { mode })], [dep('d', 'A', 'B')]);
    const res = enforce(input);
    expect(res.changes.size).toBe(0);
    expect([...res.broken]).toEqual(['d']);
  });

  it('leaves a done target and reports the dependency broken', () => {
    const input = plan([task('A', 0, 3), task('B', 1, 2, { done: true })], [dep('d', 'A', 'B')]);
    const res = enforce(input);
    expect(res.changes.size).toBe(0);
    expect([...res.broken]).toEqual(['d']);
  });

  it('lets a manual task be dragged into violation, and still pushes its own successors', () => {
    const input = plan(
      [task('A', 0, 1), task('B', 2, 3, { mode: 'manual' }), task('C', 4, 4)],
      [dep('ab', 'A', 'B'), dep('bc', 'B', 'C')],
    );
    const early = reschedule(input, [move('B', 0)]);
    expect(at(input, early, 'B')).toEqual([0, 1]);
    expect([...early.broken]).toEqual(['ab']);

    const late = reschedule(input, [move('B', 5)]); // Saturday: manual tasks ignore the calendar
    expect(at(input, late, 'B')).toEqual([5, 6]);
    expect(at(input, late, 'C')).toEqual([7, 7]);
  });

  it('rejects edits to a locked task', () => {
    const input = plan([task('A', 0, 1, { mode: 'locked' })]);
    const moved = reschedule(input, [move('A', 3)]);
    expect(moved.changes.size).toBe(0);
    expect(moved.rejected[0]!.reason).toMatch(/locked/);
    const resized = reschedule(input, [set('A', 0, 4)]);
    expect(resized.changes.size).toBe(0);
    expect(resized.rejected).toHaveLength(1);
  });

  it('rejects an edit for an unknown task', () => {
    const res = reschedule(plan([task('A', 0, 1)]), [move('nope', 3)]);
    expect(res.rejected).toEqual([{ id: 'nope', reason: 'Task not found.' }]);
  });
});

describe('bottom-up parents', () => {
  const family = () => [
    task('P', 9, 9, { mode: 'bottomUp' }),
    task('C1', 0, 1, { parents: ['P'] }),
    task('C2', 2, 4, { parents: ['P'] }),
  ];

  it('span their children when the plan is settled', () => {
    const input = plan(family());
    const res = reschedule(input, []);
    expect(at(input, res, 'P')).toEqual([0, 4]);
    expect([...res.changes.keys()]).toEqual(['P']);
  });

  it('follow a child that moves', () => {
    const input = plan(family());
    const res = reschedule(input, [move('C2', 7)]);
    expect(at(input, res, 'C2')).toEqual([7, 9]);
    expect(at(input, res, 'P')).toEqual([0, 9]);
  });

  it('roll up through several levels', () => {
    const input = plan([
      task('G', null, null, { mode: 'bottomUp' }),
      task('P', null, null, { mode: 'bottomUp', parents: ['G'] }),
      task('C1', 0, 1, { parents: ['P'] }),
      task('C2', 2, 3, { parents: ['P'] }),
      task('Q', 8, 9, { parents: ['G'] }),
    ]);
    const settled = reschedule(input, []);
    expect(at(input, settled, 'P')).toEqual([0, 3]);
    expect(at(input, settled, 'G')).toEqual([0, 9]);

    const moved = reschedule(input, [move('Q', 14)]);
    expect(at(input, moved, 'G')).toEqual([0, 15]);
  });

  it('ignore non-working days themselves', () => {
    const input = plan([
      task('P', 0, 0, { mode: 'bottomUp' }),
      task('C', 5, 6, { mode: 'manual', parents: ['P'] }),
    ]);
    const res = reschedule(input, []);
    expect(at(input, res, 'P')).toEqual([5, 6]);
  });

  it('take their children along when moved', () => {
    const input = plan(family());
    const res = reschedule(input, [move('P', 7)]);
    expect(at(input, res, 'C1')).toEqual([7, 8]);
    expect(at(input, res, 'C2')).toEqual([9, 11]);
    expect(at(input, res, 'P')).toEqual([7, 11]);
  });

  it('refuse a resize but accept a pure shift through a date edit', () => {
    const input = plan(family());
    const resized = reschedule(input, [set('P', 0, 9)]);
    expect(resized.rejected).toHaveLength(1);
    expect(at(input, resized, 'P')).toEqual([0, 4]);

    const shifted = reschedule(input, [set('P', 7, 11)]);
    expect(shifted.rejected).toEqual([]);
    expect(at(input, shifted, 'P')).toEqual([7, 11]);
    expect(at(input, shifted, 'C1')).toEqual([7, 8]);
  });

  it('shift as a whole subtree when a dependency pushes them', () => {
    const input = plan(
      [
        task('X', 0, 1),
        task('P', 0, 3, { mode: 'bottomUp' }),
        task('C1', 0, 1, { parents: ['P'] }),
        task('C2', 2, 3, { parents: ['P'] }),
      ],
      [dep('d', 'X', 'P')],
    );
    const res = enforce(input);
    expect(at(input, res, 'C1')).toEqual([2, 3]);
    expect(at(input, res, 'C2')).toEqual([4, 7]);
    expect(at(input, res, 'P')).toEqual([2, 7]);
    expect(res.broken.size).toBe(0);
  });

  it('follow a predecessor that is dragged later', () => {
    const input = plan(
      [
        task('X', 0, 1),
        task('P', 2, 4, { mode: 'bottomUp' }),
        task('C1', 2, 2, { parents: ['P'] }),
        task('C2', 3, 4, { parents: ['P'] }),
        task('After', 7, 7),
      ],
      [dep('xp', 'X', 'P'), dep('pa', 'P', 'After')],
    );
    const res = reschedule(input, [move('X', 2)]);
    expect(at(input, res, 'X')).toEqual([2, 3]);
    expect(at(input, res, 'C1')).toEqual([4, 4]);
    expect(at(input, res, 'P')[0]).toBe(4);
    // The parent's own successor follows the parent's new end.
    const pEnd = at(input, res, 'P')[1]!;
    expect(at(input, res, 'After')[0]).toBeGreaterThan(pEnd);
    expect(res.broken.size).toBe(0);
  });

  it('report the dependency broken when a child cannot move', () => {
    const input = plan(
      [
        task('X', 0, 1),
        task('P', 0, 3, { mode: 'bottomUp' }),
        task('C1', 0, 1, { mode: 'manual', parents: ['P'] }),
        task('C2', 2, 3, { parents: ['P'] }),
      ],
      [dep('d', 'X', 'P')],
    );
    const res = enforce(input);
    expect(res.changes.size).toBe(0);
    expect([...res.broken]).toEqual(['d']);
  });

  it('hold back one child dragged before the parent may start, without shifting its siblings', () => {
    const input = plan(
      [
        task('X', 0, 1),
        task('P', 2, 7, { mode: 'bottomUp' }),
        task('C1', 2, 3, { parents: ['P'] }),
        task('C2', 4, 7, { parents: ['P'] }),
      ],
      [dep('d', 'X', 'P')],
    );
    const res = reschedule(input, [move('C2', 0)]);
    expect(at(input, res, 'C2')).toEqual([2, 3]);
    expect(res.changes.has('C1')).toBe(false);
    expect(at(input, res, 'P')).toEqual([2, 3]);
    expect(res.broken.size).toBe(0);
  });

  it('act as plain auto tasks while no child has dates', () => {
    const input = plan(
      [task('A', 0, 1), task('P', 0, 0, { mode: 'bottomUp' }), task('C', null, null, { parents: ['P'] })],
      [dep('d', 'A', 'P')],
    );
    const res = enforce(input);
    expect(at(input, res, 'P')).toEqual([2, 2]);
  });

  it('update every parent of a task that sits under two', () => {
    const input = plan([
      task('P1', 0, 1, { mode: 'bottomUp' }),
      task('P2', 0, 1, { mode: 'bottomUp' }),
      task('C', 0, 1, { parents: ['P1', 'P2'] }),
    ]);
    const res = reschedule(input, [move('C', 3)]);
    expect(at(input, res, 'C')).toEqual([3, 4]);
    expect(at(input, res, 'P1')).toEqual([3, 4]);
    expect(at(input, res, 'P2')).toEqual([3, 4]);
  });

  it('carry a doubly-parented task only once', () => {
    const input = plan([
      task('G', 0, 4, { mode: 'manual' }),
      task('P1', 0, 1, { mode: 'bottomUp', parents: ['G'] }),
      task('P2', 0, 1, { mode: 'bottomUp', parents: ['G'] }),
      task('C', 0, 1, { parents: ['P1', 'P2'] }),
    ]);
    const res = reschedule(input, [move('G', 7)]);
    expect(at(input, res, 'C')).toEqual([7, 8]);
    expect(at(input, res, 'P1')).toEqual([7, 8]);
    expect(at(input, res, 'P2')).toEqual([7, 8]);
  });
});

describe('top-down parents', () => {
  it('take their children along when moved', () => {
    const input = plan([task('P', 0, 9, { mode: 'topDown' }), task('C', 2, 3, { parents: ['P'] })]);
    const res = reschedule(input, [move('P', 7)]);
    expect(at(input, res, 'P')).toEqual([7, 16]);
    expect(at(input, res, 'C')).toEqual([9, 10]);
  });

  it('pull a child that starts too early up to their start', () => {
    const input = plan([task('P', 0, 9, { mode: 'topDown' }), task('C', 0, 1, { parents: ['P'] })]);
    const res = reschedule(input, [set('P', 2, 4)]);
    expect(at(input, res, 'P')).toEqual([2, 4]);
    expect(at(input, res, 'C')).toEqual([2, 3]);
  });

  it('pull a child that ends too late back to their end', () => {
    const input = plan([task('P', 0, 4, { mode: 'topDown' }), task('C', 3, 4, { parents: ['P'] })]);
    const res = reschedule(input, [set('P', 0, 2)]);
    expect(at(input, res, 'C')).toEqual([1, 2]);
  });

  it('align starts when the child is longer, never changing its length', () => {
    const input = plan([task('P', 0, 9, { mode: 'topDown' }), task('C', 0, 4, { parents: ['P'] })]);
    const res = reschedule(input, [set('P', 2, 3)]);
    expect(at(input, res, 'C')).toEqual([2, 8]); // still five working days
    expect(res.periodWarnings.get('P')).toEqual({ start: MON + 2, end: MON + 8 });
  });

  it('leave manual and locked children where they are', () => {
    const input = plan([
      task('P', 0, 9, { mode: 'topDown' }),
      task('M', 0, 1, { mode: 'manual', parents: ['P'] }),
      task('L', 8, 9, { mode: 'locked', parents: ['P'] }),
    ]);
    const res = reschedule(input, [set('P', 2, 4)]);
    expect(res.changes.has('M')).toBe(false);
    expect(res.changes.has('L')).toBe(false);
    expect(res.periodWarnings.get('P')).toEqual({ start: MON, end: MON + 9 });
  });

  it('snap a child dragged outside back inside', () => {
    const input = plan([task('P', 0, 4, { mode: 'topDown' }), task('C', 0, 1, { parents: ['P'] })]);
    const res = reschedule(input, [move('C', 7)]);
    expect(at(input, res, 'C')).toEqual([3, 4]);
  });

  it('outrank a dependency that would push a child out', () => {
    const input = plan(
      [task('X', 0, 4), task('P', 0, 4, { mode: 'topDown' }), task('C', 0, 1, { parents: ['P'] })],
      [dep('d', 'X', 'C')],
    );
    const res = enforce(input);
    expect(res.changes.has('C')).toBe(false);
    expect([...res.broken]).toEqual(['d']);
  });

  it('move with their children when a dependency pushes them', () => {
    const input = plan(
      [task('X', 0, 1), task('P', 0, 4, { mode: 'topDown' }), task('C', 1, 2, { parents: ['P'] })],
      [dep('d', 'X', 'P')],
    );
    const res = enforce(input);
    expect(at(input, res, 'P')).toEqual([2, 8]);
    expect(at(input, res, 'C')).toEqual([3, 4]);
  });

  it('shift a bottom-up child subtree to fit', () => {
    const input = plan([
      task('P', 0, 9, { mode: 'topDown' }),
      task('B', 0, 3, { mode: 'bottomUp', parents: ['P'] }),
      task('L1', 0, 1, { parents: ['B'] }),
      task('L2', 2, 3, { parents: ['B'] }),
    ]);
    const res = reschedule(input, [set('P', 7, 11)]);
    expect(at(input, res, 'L1')).toEqual([7, 8]);
    expect(at(input, res, 'L2')).toEqual([9, 10]);
    expect(at(input, res, 'B')).toEqual([7, 10]);
  });
});

describe('manual and auto parents', () => {
  it('a manual parent carries every child, manual ones included, but not done or locked ones', () => {
    const input = plan([
      task('P', 0, 4, { mode: 'manual' }),
      task('A', 0, 1, { parents: ['P'] }),
      task('M', 5, 6, { mode: 'manual', parents: ['P'] }),
      task('D', 0, 1, { done: true, parents: ['P'] }),
      task('L', 2, 3, { mode: 'locked', parents: ['P'] }),
      task('LC', 2, 3, { parents: ['L'] }),
    ]);
    const res = reschedule(input, [move('P', 7)]);
    expect(at(input, res, 'P')).toEqual([7, 11]);
    expect(at(input, res, 'A')).toEqual([7, 8]);
    expect(at(input, res, 'M')).toEqual([12, 13]);
    expect(res.changes.has('D')).toBe(false);
    expect(res.changes.has('L')).toBe(false);
    expect(res.changes.has('LC')).toBe(false);
  });

  it('a manual parent is not resized by its children; a period warning shows their span', () => {
    const input = plan([task('P', 0, 4, { mode: 'manual' }), task('C', 0, 1, { parents: ['P'] })]);
    const res = reschedule(input, [move('C', 7)]);
    expect(res.changes.has('P')).toBe(false);
    expect(res.periodWarnings.get('P')).toEqual({ start: MON + 7, end: MON + 8 });
  });

  it('no period warning while children fit', () => {
    const input = plan([task('P', 0, 4, { mode: 'manual' }), task('C', 1, 2, { parents: ['P'] })]);
    expect(reschedule(input, []).periodWarnings.size).toBe(0);
  });

  it('an auto parent moves alone', () => {
    const input = plan([task('P', 0, 4), task('C', 0, 1, { parents: ['P'] })]);
    const res = reschedule(input, [move('P', 7)]);
    expect(at(input, res, 'P')).toEqual([7, 11]);
    expect(res.changes.has('C')).toBe(false);
  });
});

describe('calendar handling', () => {
  it('snaps an auto task dropped on a weekend to Monday and keeps its working length', () => {
    const input = plan([task('A', 0, 2)]);
    const res = reschedule(input, [move('A', 5)]);
    expect(at(input, res, 'A')).toEqual([7, 9]);
  });

  it('keeps working length across a weekend', () => {
    const input = plan([task('A', 0, 2)]);
    const res = reschedule(input, [move('A', 3)]);
    expect(at(input, res, 'A')).toEqual([3, 7]);
  });

  it('keeps calendar length for a manual task and does not snap it', () => {
    const input = plan([task('A', 0, 2, { mode: 'manual' })]);
    const res = reschedule(input, [move('A', 5)]);
    expect(at(input, res, 'A')).toEqual([5, 7]);
  });

  it('snaps a resized end back to the last working day for auto tasks only', () => {
    const auto = plan([task('A', 0, 1)]);
    expect(at(auto, reschedule(auto, [set('A', 0, 5)]), 'A')).toEqual([0, 4]);
    const manual = plan([task('A', 0, 1, { mode: 'manual' })]);
    expect(at(manual, reschedule(manual, [set('A', 0, 5)]), 'A')).toEqual([0, 5]);
  });

  it('never lets a resize produce an end before the start', () => {
    const input = plan([task('A', 0, 4)]);
    expect(at(input, reschedule(input, [set('A', 3, 1)]), 'A')).toEqual([3, 3]);
  });
});

describe('date edits against dependencies', () => {
  it('clamps only the edited side', () => {
    const input = plan([task('A', 0, 1), task('B', 3, 4)], [dep('d', 'A', 'B')]);
    const res = reschedule(input, [set('B', 0, 4)]);
    expect(at(input, res, 'B')).toEqual([2, 4]);
    expect(res.broken.size).toBe(0);
  });

  it('clamps the end for finish-to-finish', () => {
    const input = plan([task('A', 0, 4), task('B', 3, 4)], [dep('d', 'A', 'B', 'FF')]);
    const res = reschedule(input, [set('B', 3, 3)]);
    expect(res.changes.has('B')).toBe(false);
  });

  it('pushes successors when a task is lengthened', () => {
    const input = plan([task('A', 0, 1), task('B', 2, 3)], [dep('d', 'A', 'B')]);
    const res = reschedule(input, [set('A', 0, 3)]);
    expect(at(input, res, 'B')).toEqual([4, 7]);
  });
});

describe('milestones', () => {
  it('lets a successor start on the milestone day', () => {
    const input = plan([task('M', 2, 2, { milestone: true }), task('B', 0, 1)], [dep('d', 'M', 'B')]);
    const res = enforce(input);
    expect(at(input, res, 'B')).toEqual([2, 3]);
  });

  it('places a milestone target on the day after its predecessor ends', () => {
    const input = plan([task('A', 0, 1), task('M', 0, 0, { milestone: true })], [dep('d', 'A', 'M')]);
    const res = enforce(input);
    expect(at(input, res, 'M')).toEqual([2, 2]);
  });

  it('carries a milestone target over the weekend', () => {
    const input = plan([task('A', 3, 4), task('M', 0, 0, { milestone: true })], [dep('d', 'A', 'M')]);
    const res = enforce(input);
    expect(at(input, res, 'M')).toEqual([7, 7]);
  });

  it('keeps a milestone on a single day when moved or edited', () => {
    const input = plan([task('M', 2, 2, { milestone: true })]);
    expect(at(input, reschedule(input, [move('M', 5)]), 'M')).toEqual([7, 7]);
    expect(at(input, reschedule(input, [set('M', 3, 4)]), 'M')).toEqual([4, 4]);
  });

  it('chains through a milestone without adding a day', () => {
    const input = plan(
      [task('A', 0, 1), task('M', 0, 0, { milestone: true }), task('B', 0, 0)],
      [dep('am', 'A', 'M'), dep('mb', 'M', 'B')],
    );
    const res = enforce(input);
    expect(at(input, res, 'M')).toEqual([2, 2]);
    expect(at(input, res, 'B')).toEqual([2, 2]);
  });
});

describe('done tasks', () => {
  it('still push their successors', () => {
    const input = plan([task('A', 0, 3, { done: true }), task('B', 1, 2)], [dep('d', 'A', 'B')]);
    const res = enforce(input);
    expect(at(input, res, 'B')).toEqual([4, 7]);
  });

  it('are not rolled up as bottom-up parents', () => {
    const input = plan([
      task('P', 0, 1, { mode: 'bottomUp', done: true }),
      task('C', 3, 4, { parents: ['P'] }),
    ]);
    expect(reschedule(input, []).changes.size).toBe(0);
  });

  it('can still be edited directly', () => {
    const input = plan([task('A', 0, 1, { done: true })]);
    expect(at(input, reschedule(input, [move('A', 2)]), 'A')).toEqual([2, 3]);
  });
});

describe('partly dated and undated tasks', () => {
  it('treats a one-date task as a one-day task and leaves the missing date missing', () => {
    const input = plan([task('A', null, 1), task('B', 0, null)], [dep('d', 'A', 'B')]);
    const res = enforce(input);
    expect(at(input, res, 'B')).toEqual([2, null]);
    expect(res.changes.has('A')).toBe(false);
  });

  it('moves the single date of an end-only target', () => {
    const input = plan([task('A', 0, 1), task('B', null, 0)], [dep('d', 'A', 'B')]);
    const res = enforce(input);
    expect(at(input, res, 'B')).toEqual([null, 2]);
  });

  it('leaves undated tasks out of scheduling', () => {
    const input = plan(
      [task('A', 0, 1), task('U', null, null), task('C', 0, 0)],
      [dep('au', 'A', 'U'), dep('uc', 'U', 'C')],
    );
    const res = enforce(input);
    expect(res.changes.size).toBe(0);
    expect(res.broken.size).toBe(0);
  });

  it('gives an undated task one day when it is first placed', () => {
    const input = plan([task('U', null, null)]);
    expect(at(input, reschedule(input, [move('U', 5)]), 'U')).toEqual([7, 7]);
    expect(at(input, reschedule(input, [set('U', 1, 3)]), 'U')).toEqual([1, 3]);
  });

  it('clears dates, and the parent follows its remaining children', () => {
    const input = plan([
      task('P', 0, 4, { mode: 'bottomUp' }),
      task('C1', 0, 1, { parents: ['P'] }),
      task('C2', 3, 4, { parents: ['P'] }),
    ]);
    const res = reschedule(input, [set('C2', null, null)]);
    expect(at(input, res, 'C2')).toEqual([null, null]);
    expect(at(input, res, 'P')).toEqual([0, 1]);
  });

  it('keeps a bottom-up parent\'s own dates when its last dated child loses its dates', () => {
    const input = plan([task('P', 0, 1, { mode: 'bottomUp' }), task('C', 0, 1, { parents: ['P'] })]);
    const res = reschedule(input, [set('C', null, null)]);
    expect(res.changes.has('P')).toBe(false);
  });
});

describe('settling and focus', () => {
  it('reschedule with no edits reports broken dependencies without moving their targets', () => {
    const input = plan(
      [
        task('A', 0, 1),
        task('B', 0, 1),
        task('P', 9, 9, { mode: 'bottomUp' }),
        task('C', 2, 3, { parents: ['P'] }),
      ],
      [dep('d', 'A', 'B')],
    );
    const res = reschedule(input, []);
    expect([...res.changes.keys()]).toEqual(['P']);
    expect([...res.broken]).toEqual(['d']);
  });

  it('enforce with focus only touches what the focus reaches', () => {
    const input = plan(
      [task('A', 0, 1), task('B', 0, 1), task('C', 0, 1), task('D', 0, 1)],
      [dep('ab', 'A', 'B'), dep('cd', 'C', 'D')],
    );
    const res = enforce(input, ['A']);
    expect(at(input, res, 'B')).toEqual([2, 3]);
    expect(res.changes.has('D')).toBe(false);
    expect([...res.broken]).toEqual(['cd']);
  });

  it('enforce with the target as focus satisfies its incoming dependencies', () => {
    const input = plan([task('A', 0, 1), task('B', 0, 1)], [dep('ab', 'A', 'B')]);
    expect(at(input, enforce(input, ['B']), 'B')).toEqual([2, 3]);
  });

  it('ignores dependencies whose ends are not in the plan', () => {
    const input = plan([task('A', 0, 1)], [dep('x', 'A', 'ghost'), dep('y', 'ghost', 'A')]);
    const res = enforce(input);
    expect(res.changes.size).toBe(0);
    expect(res.broken.size).toBe(0);
  });
});

describe('wouldCreateCycle', () => {
  it('detects direct and indirect loops', () => {
    const input = plan(
      [task('A', 0, 0), task('B', 1, 1), task('C', 2, 2), task('D', 3, 3)],
      [dep('ab', 'A', 'B'), dep('bc', 'B', 'C')],
    );
    expect(wouldCreateCycle(input, 'B', 'A')).toBe(true);
    expect(wouldCreateCycle(input, 'C', 'A')).toBe(true);
    expect(wouldCreateCycle(input, 'A', 'C')).toBe(false);
    expect(wouldCreateCycle(input, 'C', 'D')).toBe(false);
    expect(wouldCreateCycle(input, 'D', 'A')).toBe(false);
    expect(wouldCreateCycle(input, 'A', 'A')).toBe(true);
  });

  it('treats a dependency between a task and its ancestor or descendant as a loop', () => {
    const input = plan([
      task('G', 0, 9, { mode: 'bottomUp' }),
      task('P', 0, 4, { mode: 'bottomUp', parents: ['G'] }),
      task('C', 0, 1, { parents: ['P'] }),
      task('S', 2, 3, { parents: ['P'] }),
      task('X', 5, 6),
    ]);
    expect(wouldCreateCycle(input, 'C', 'P')).toBe(true);
    expect(wouldCreateCycle(input, 'P', 'C')).toBe(true);
    expect(wouldCreateCycle(input, 'C', 'G')).toBe(true);
    expect(wouldCreateCycle(input, 'G', 'C')).toBe(true);
    expect(wouldCreateCycle(input, 'C', 'S')).toBe(false); // siblings
    expect(wouldCreateCycle(input, 'P', 'X')).toBe(false);
    expect(wouldCreateCycle(input, 'X', 'P')).toBe(false);
  });

  it('detects loops that pass through the hierarchy', () => {
    const input = plan(
      [
        task('P', 0, 4, { mode: 'bottomUp' }),
        task('A', 0, 1, { parents: ['P'] }),
        task('B', 5, 6),
      ],
      [dep('pb', 'P', 'B')],
    );
    // B must follow all of P, and A is part of P, so A cannot follow B.
    expect(wouldCreateCycle(input, 'B', 'A')).toBe(true);
    expect(wouldCreateCycle(input, 'A', 'B')).toBe(false);
  });

  it('answers false for unknown tasks', () => {
    const input = plan([task('A', 0, 0)]);
    expect(wouldCreateCycle(input, 'A', 'nope')).toBe(false);
    expect(wouldCreateCycle(input, 'nope', 'A')).toBe(false);
  });
});

describe('malformed input', () => {
  it('reports a dependency loop as broken and moves nothing', () => {
    const input = plan(
      [task('A', 0, 1), task('B', 2, 3), task('C', 4, 4)],
      [dep('ab', 'A', 'B'), dep('ba', 'B', 'A'), dep('bc', 'B', 'C')],
    );
    const res = enforce(input);
    expect(res.changes.size).toBe(0);
    expect([...res.broken].sort()).toEqual(['ab', 'ba']);
    const moved = reschedule(input, [move('A', 7)]);
    expect(at(input, moved, 'A')).toEqual([7, 8]);
    expect(moved.changes.has('B')).toBe(false);
  });

  it('reports a self-dependency as broken', () => {
    const input = plan([task('A', 0, 1)], [dep('aa', 'A', 'A')]);
    const res = enforce(input);
    expect(res.changes.size).toBe(0);
    expect([...res.broken]).toEqual(['aa']);
  });

  it('reports a dependency from a child onto its own bottom-up parent as broken', () => {
    const input = plan(
      [task('P', 0, 1, { mode: 'bottomUp' }), task('C', 0, 1, { parents: ['P'] })],
      [dep('cp', 'C', 'P')],
    );
    const res = enforce(input);
    expect(res.changes.size).toBe(0);
    expect([...res.broken]).toEqual(['cp']);
  });

  it('terminates on a cyclic hierarchy', () => {
    const input = plan(
      [
        task('A', 0, 1, { mode: 'bottomUp', parents: ['B'] }),
        task('B', 2, 5, { mode: 'bottomUp', parents: ['A'] }),
        task('C', 0, 0, { mode: 'topDown', parents: ['C'] }),
      ],
      [dep('ab', 'A', 'B')],
    );
    expect(() => reschedule(input, [])).not.toThrow();
    expect(() => reschedule(input, [move('A', 7), move('B', 3)])).not.toThrow();
    expect(() => enforce(input)).not.toThrow();
    expect(enforce(input).broken.has('ab')).toBe(true);
  });

  it('keeps the first definition of a repeated task id and tolerates bad numbers', () => {
    const input = plan(
      [task('A', 0, 1), { ...task('A', 5, 6) }, { ...task('B', 0, 0), start: Number.NaN }],
      [{ ...dep('ab', 'A', 'B'), lag: Number.NaN }],
    );
    const res = enforce(input);
    expect(at(input, res, 'B')).toEqual([null, 2]);
  });
});

describe('performance', () => {
  it('reschedules a 2,000-task chain quickly', () => {
    const n = 2000;
    const tasks: SchedTask[] = [];
    const deps: SchedDep[] = [];
    for (let i = 0; i < n; i++) {
      tasks.push({ id: `T${i}`, start: MON, end: MON, mode: 'auto', parents: [] });
      if (i > 0) deps.push(dep(`D${i}`, `T${i - 1}`, `T${i}`));
    }
    const input = plan(tasks, deps);

    const t0 = performance.now();
    const laidOut = enforce(input);
    const elapsedEnforce = performance.now() - t0;
    expect(laidOut.changes.get(`T${n - 1}`)!.start).toBe(cal.addWorkingDays(MON, n - 1));
    expect(laidOut.broken.size).toBe(0);

    const chain = applied(input, laidOut);
    const t1 = performance.now();
    const shifted = reschedule(chain, [move('T0', 7)]);
    const elapsedMove = performance.now() - t1;
    expect(shifted.changes.size).toBe(n);
    expect(shifted.changes.get(`T${n - 1}`)!.start).toBe(cal.addWorkingDays(MON, n - 1 + 5));

    expect(elapsedEnforce).toBeLessThan(1000);
    expect(elapsedMove).toBeLessThan(1000);
  });

  it('handles a wide plan with hierarchy quickly', () => {
    const tasks: SchedTask[] = [];
    const deps: SchedDep[] = [];
    const epics = 100;
    for (let e = 0; e < epics; e++) {
      tasks.push({ id: `E${e}`, start: null, end: null, mode: 'bottomUp', parents: [] });
      for (let s = 0; s < 20; s++) {
        tasks.push({ id: `E${e}S${s}`, start: MON + s, end: MON + s + 2, mode: 'auto', parents: [`E${e}`] });
        if (s > 0) deps.push(dep(`E${e}D${s}`, `E${e}S${s - 1}`, `E${e}S${s}`));
      }
      if (e > 0) deps.push(dep(`ED${e}`, `E${e - 1}`, `E${e}`));
    }
    const input = plan(tasks, deps);
    const t0 = performance.now();
    const res = enforce(input);
    expect(performance.now() - t0).toBeLessThan(3000);
    expect(res.broken.size).toBe(0);

    // Every epic keeps the same internal layout in working time, and follows the one before it.
    const span = (e: number) => res.changes.get(`E${e}`)!;
    const workLength = cal.workingDaysBetween(span(0).start!, span(0).end!);
    for (let e = 1; e < epics; e++) {
      expect(span(e).start).toBe(cal.nextWorking(span(e - 1).end! + 1));
      expect(cal.workingDaysBetween(span(e).start!, span(e).end!)).toBe(workLength);
    }
  });
});

describe('bottom-up parents under ASAP and finish constraints', () => {
  const tree = (cStart: number) => [
    task('X', 0, 1),
    task('P', null, null, { mode: 'bottomUp' }),
    task('C1', cStart, cStart + 1, { parents: ['P'] }),
    task('C2', cStart + 2, cStart + 3, { parents: ['P'] }),
  ];

  it('are pulled back as a whole subtree by an ASAP dependency', () => {
    const input = plan(tree(7), [dep('d', 'X', 'P', 'FS', 0, true)]);
    const res = enforce(input);
    expect(at(input, res, 'C1')).toEqual([2, 3]);
    expect(at(input, res, 'C2')).toEqual([4, 7]);
    expect(at(input, res, 'P')).toEqual([2, 7]);
    expect(enforce(applied(input, res)).changes.size).toBe(0);
  });

  it('are not pulled back when something outside holds a child in place', () => {
    const input = plan(
      [...tree(7), task('Y', 7, 8)],
      [dep('d', 'X', 'P', 'FS', 0, true), dep('y', 'Y', 'C2')],
    );
    const res = enforce(input);
    expect(res.changes.has('C1')).toBe(false);
    expect(res.changes.has('C2')).toBe(false);
    expect(res.broken.size).toBe(0); // later than required is not a violation
  });

  it('reject a user move while ASAP-pinned', () => {
    const input = applied(
      plan(tree(7), [dep('d', 'X', 'P', 'FS', 0, true)]),
      enforce(plan(tree(7), [dep('d', 'X', 'P', 'FS', 0, true)])),
    );
    const res = reschedule(input, [move('P', 14)]);
    expect(res.rejected).toHaveLength(1);
    expect(res.changes.size).toBe(0);
  });

  it('report the dependency broken when a child is ASAP-pinned from outside', () => {
    const input = plan(
      [...tree(0), task('Y', -7, -6), task('X2', 0, 4)],
      [dep('yc', 'Y', 'C1', 'SS', 7, true), dep('d', 'X2', 'P')],
    );
    const res = enforce(input);
    expect(res.changes.has('C1')).toBe(false);
    expect(res.broken.has('d')).toBe(true);
  });

  it('shift so that their end satisfies finish-to-finish', () => {
    const input = plan([task('X', 0, 9), ...tree(0).slice(1)], [dep('d', 'X', 'P', 'FF')]);
    const res = enforce(input);
    expect(at(input, res, 'P')).toEqual([4, 9]);
    expect(at(input, res, 'C1')).toEqual([4, 7]);
    expect(at(input, res, 'C2')).toEqual([8, 9]);
  });

  it('keep sibling order when pushed repeatedly', () => {
    let input = plan(tree(2), [dep('d', 'X', 'P'), dep('c', 'C1', 'C2')]);
    for (const start of [1, 2, 3, 4, 7, 8]) {
      const res = reschedule(input, [move('X', start)]);
      input = applied(input, res);
      const [c1s, c1e] = at(input, reschedule(input, []), 'C1');
      const [c2s] = at(input, reschedule(input, []), 'C2');
      expect(cal.workingDaysBetween(MON + c1s!, MON + c1e!)).toBe(2);
      expect(MON + c2s!).toBe(cal.nextWorking(MON + c1e! + 1)); // still back to back
      expect(res.broken.size).toBe(0);
    }
  });
});

describe('randomized plans', () => {
  // Small deterministic generator so failures reproduce.
  function rng(seed: number) {
    let x = seed >>> 0 || 1;
    return () => {
      x ^= x << 13;
      x >>>= 0;
      x ^= x >>> 17;
      x ^= x << 5;
      x >>>= 0;
      return x / 0x100000000;
    };
  }
  const TYPES: DependencyType[] = ['FS', 'SS', 'FF', 'SF'];

  it('flat auto plans: every dependency ends up satisfied, and enforcing again changes nothing', () => {
    for (let seed = 1; seed <= 150; seed++) {
      const rand = rng(seed);
      const n = 3 + Math.floor(rand() * 25);
      const tasks: SchedTask[] = [];
      for (let i = 0; i < n; i++) {
        const start = Math.floor(rand() * 30);
        const milestone = rand() < 0.1;
        const len = milestone ? 0 : Math.floor(rand() * 6);
        const st = cal.nextWorking(MON + start);
        tasks.push({
          id: `T${i}`,
          start: st,
          end: milestone ? st : cal.addWorkingDays(st, len),
          mode: 'auto',
          milestone,
          parents: [],
        });
      }
      const deps: SchedDep[] = [];
      const m = Math.floor(rand() * n * 1.5);
      for (let k = 0; k < m; k++) {
        const a = Math.floor(rand() * n);
        const b = Math.floor(rand() * n);
        if (a === b) continue;
        const [s, t] = a < b ? [a, b] : [b, a]; // forward edges only: no loops
        deps.push({
          id: `D${k}`,
          source: `T${s}`,
          target: `T${t}`,
          type: TYPES[Math.floor(rand() * 4)]!,
          lag: Math.floor(rand() * 7) - 2,
          asap: rand() < 0.25,
        });
      }
      const input = plan(tasks, deps);
      const res = enforce(input);
      expect([...res.broken], `seed ${seed}`).toEqual([]);
      const again = enforce(applied(input, res));
      expect([...again.changes.keys()], `seed ${seed} idempotence`).toEqual([]);
      // Auto tasks always sit on working days and keep their working length.
      for (const t of applied(input, res).tasks) {
        const before = tasks.find((x) => x.id === t.id)!;
        expect(cal.isWorking(t.start!)).toBe(true);
        expect(cal.isWorking(t.end!)).toBe(true);
        expect(cal.workingDaysBetween(t.start!, t.end!)).toBe(cal.workingDaysBetween(before.start!, before.end!));
      }
    }
  });

  it('hierarchical plans with mixed modes: terminate, settle, and are stable when enforced again', () => {
    const MODES: ScheduleMode[] = ['auto', 'auto', 'auto', 'manual', 'locked'];
    const PARENT_MODES: ScheduleMode[] = ['bottomUp', 'bottomUp', 'topDown', 'manual', 'auto'];
    for (let seed = 1; seed <= 150; seed++) {
      const rand = rng(seed * 7919);
      const tasks: SchedTask[] = [];
      const parentsCount = 1 + Math.floor(rand() * 5);
      for (let i = 0; i < parentsCount; i++) {
        const st = cal.nextWorking(MON + Math.floor(rand() * 20));
        tasks.push({
          id: `P${i}`,
          start: st,
          end: cal.addWorkingDays(st, 3 + Math.floor(rand() * 10)),
          mode: PARENT_MODES[Math.floor(rand() * PARENT_MODES.length)]!,
          // Sometimes nest under an earlier parent.
          parents: i > 0 && rand() < 0.4 ? [`P${Math.floor(rand() * i)}`] : [],
        });
      }
      const leaves = 4 + Math.floor(rand() * 20);
      for (let i = 0; i < leaves; i++) {
        const undated = rand() < 0.08;
        const st = cal.nextWorking(MON + Math.floor(rand() * 30));
        tasks.push({
          id: `L${i}`,
          start: undated ? null : st,
          end: undated ? null : cal.addWorkingDays(st, Math.floor(rand() * 5)),
          mode: MODES[Math.floor(rand() * MODES.length)]!,
          done: rand() < 0.1,
          parents: rand() < 0.8 ? [`P${Math.floor(rand() * parentsCount)}`] : [],
        });
      }
      const deps: SchedDep[] = [];
      const base = plan(tasks, deps);
      const m = Math.floor(rand() * tasks.length);
      for (let k = 0; k < m; k++) {
        const s = tasks[Math.floor(rand() * tasks.length)]!.id;
        const t = tasks[Math.floor(rand() * tasks.length)]!.id;
        if (wouldCreateCycle({ ...base, deps }, s, t)) continue;
        deps.push({
          id: `D${k}`,
          source: s,
          target: t,
          type: TYPES[Math.floor(rand() * 4)]!,
          lag: Math.floor(rand() * 5) - 1,
          asap: rand() < 0.2,
        });
      }
      const input = plan(tasks, deps);
      const res = enforce(input);
      const settled = applied(input, res);
      const again = enforce(settled);
      expect([...again.changes.keys()], `seed ${seed} idempotence`).toEqual([]);
      expect([...again.broken].sort(), `seed ${seed} broken stable`).toEqual([...res.broken].sort());

      // Tasks automation must not touch are untouched.
      for (const t of tasks) {
        if (t.mode === 'manual' || t.mode === 'locked' || t.done) {
          expect(res.changes.has(t.id), `seed ${seed} ${t.id}`).toBe(false);
        }
      }
      // A random user drag on the settled plan terminates and never moves a locked task.
      const victim = tasks[Math.floor(rand() * tasks.length)]!;
      const dragged = reschedule(settled, [{ id: victim.id, kind: 'move', start: MON + Math.floor(rand() * 40) }]);
      for (const t of tasks) if (t.mode === 'locked') expect(dragged.changes.has(t.id)).toBe(false);
    }
  });
});
