import { describe, expect, it } from 'vitest';
import { toDay } from '../dates';
import type { DependencyType, ScheduleMode } from '../types';
import { makeCalendar } from './calendar';
import { criticalPath } from './critical';
import type { SchedDep, SchedTask, ScheduleInput } from './schedule';

// 2026-03-02 is a Monday. Offsets: 0 Mon ... 4 Fri, 5 Sat, 6 Sun, 7 next Mon.
const MON = toDay('2026-03-02');
const cal = makeCalendar({ workdays: [1, 2, 3, 4, 5], holidays: [] });

function task(
  id: string,
  start: number | null,
  end: number | null,
  opts: { mode?: ScheduleMode; milestone?: boolean; parents?: string[] } = {},
): SchedTask {
  return {
    id,
    start: start === null ? null : MON + start,
    end: end === null ? null : MON + end,
    mode: opts.mode ?? 'auto',
    parents: opts.parents ?? [],
    milestone: opts.milestone,
  };
}

function dep(id: string, source: string, target: string, type: DependencyType = 'FS', lag = 0): SchedDep {
  return { id, source, target, type, lag, asap: false };
}

function path(tasks: SchedTask[], deps: SchedDep[] = []) {
  const input: ScheduleInput = { tasks, deps, calendar: cal };
  const res = criticalPath(input);
  return { tasks: [...res.tasks].sort(), deps: [...res.deps].sort() };
}

describe('criticalPath', () => {
  it('is empty for an empty or undated plan', () => {
    expect(path([])).toEqual({ tasks: [], deps: [] });
    expect(path([task('A', null, null)])).toEqual({ tasks: [], deps: [] });
  });

  it('follows the driving chain back from the last task and leaves slack tasks out', () => {
    const res = path(
      [task('A', 0, 1), task('B', 2, 3), task('C', 4, 7), task('D', 0, 0), task('E', 0, 2)],
      [dep('ab', 'A', 'B'), dep('bc', 'B', 'C'), dep('dc', 'D', 'C')],
    );
    expect(res.tasks).toEqual(['A', 'B', 'C']);
    expect(res.deps).toEqual(['ab', 'bc']);
  });

  it('does not let a weekend break the chain', () => {
    const res = path([task('A', 3, 4), task('B', 7, 8)], [dep('ab', 'A', 'B')]);
    expect(res.tasks).toEqual(['A', 'B']);
    expect(res.deps).toEqual(['ab']);
  });

  it('stops at a gap of working time', () => {
    const res = path([task('A', 1, 2), task('B', 4, 4)], [dep('ab', 'A', 'B')]);
    expect(res.tasks).toEqual(['B']);
    expect(res.deps).toEqual([]);
  });

  it('counts lag as part of the requirement', () => {
    const res = path([task('A', 0, 0), task('B', 3, 3)], [dep('ab', 'A', 'B', 'FS', 2)]);
    expect(res.tasks).toEqual(['A', 'B']);
  });

  it('includes every task that ends last', () => {
    const res = path([task('A', 0, 4), task('B', 2, 4), task('C', 0, 1)]);
    expect(res.tasks).toEqual(['A', 'B']);
  });

  it('follows start-to-start and finish-to-finish dependencies when they drive', () => {
    const ss = path([task('A', 0, 1), task('B', 0, 4)], [dep('ab', 'A', 'B', 'SS')]);
    expect(ss.tasks).toEqual(['A', 'B']);
    const ff = path([task('A', 0, 4), task('B', 3, 4)], [dep('ab', 'A', 'B', 'FF')]);
    expect(ff.tasks).toEqual(['A', 'B']);
    const slack = path([task('A', 0, 1), task('B', 2, 4)], [dep('ab', 'A', 'B', 'SS')]);
    expect(slack.tasks).toEqual(['B']);
  });

  it('follows a chain through a milestone', () => {
    const res = path(
      [task('A', 0, 1), task('M', 2, 2, { milestone: true }), task('B', 2, 3)],
      [dep('am', 'A', 'M'), dep('mb', 'M', 'B')],
    );
    expect(res.tasks).toEqual(['A', 'B', 'M']);
    expect(res.deps).toEqual(['am', 'mb']);
  });

  it('puts the children that end with a critical parent on the path', () => {
    const res = path([
      task('P', 0, 7, { mode: 'bottomUp' }),
      task('C1', 0, 1, { parents: ['P'] }),
      task('C2', 4, 7, { parents: ['P'] }),
    ]);
    expect(res.tasks).toEqual(['C2', 'P']);
  });

  it('descends into a parent reached as a predecessor', () => {
    const res = path(
      [
        task('P', 0, 3, { mode: 'bottomUp' }),
        task('C1', 0, 1, { parents: ['P'] }),
        task('C2', 2, 3, { parents: ['P'] }),
        task('L', 4, 4),
      ],
      [dep('pl', 'P', 'L'), dep('c12', 'C1', 'C2')],
    );
    expect(res.tasks).toEqual(['C1', 'C2', 'L', 'P']);
    expect(res.deps).toEqual(['c12', 'pl']);
  });

  it('continues from a child to a dependency driving its ancestor, only from the constrained edge', () => {
    const tasks = [
      task('Y', -7, -3),
      task('P', 0, 3, { mode: 'bottomUp' }),
      task('C1', 0, 1, { parents: ['P'] }),
      task('C2', 2, 3, { parents: ['P'] }),
      task('L', 4, 4),
    ];
    // Only C2 is on the path, and it does not sit at P's start: Y -> P does not drive it.
    const withoutLink = path(tasks, [dep('yp', 'Y', 'P'), dep('c2l', 'C2', 'L')]);
    expect(withoutLink.tasks).toEqual(['C2', 'L']);
    expect(withoutLink.deps).toEqual(['c2l']);

    // With C1 -> C2 driving, C1 is on the path and sits at P's start, so Y -> P joins it.
    const withLink = path(tasks, [dep('yp', 'Y', 'P'), dep('c2l', 'C2', 'L'), dep('c12', 'C1', 'C2')]);
    expect(withLink.tasks).toEqual(['C1', 'C2', 'L', 'P', 'Y']);
    expect(withLink.deps).toEqual(['c12', 'c2l', 'yp']);
  });

  it('ignores dependency loops instead of hanging', () => {
    const res = path([task('A', 0, 1), task('B', 2, 3)], [dep('ab', 'A', 'B'), dep('ba', 'B', 'A')]);
    expect(res.tasks).toEqual(['B']);
    expect(res.deps).toEqual([]);
  });

  it('treats a one-date task as a one-day task', () => {
    const res = path([task('A', null, 1), task('B', 2, null)], [dep('ab', 'A', 'B')]);
    expect(res.tasks).toEqual(['A', 'B']);
  });
});
