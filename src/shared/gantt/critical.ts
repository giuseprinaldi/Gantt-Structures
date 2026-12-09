import { Plan, isStartKind, type DepRec } from './plan';
import type { ScheduleInput } from './schedule';

/**
 * Critical path: the chain(s) of tasks that determine when the plan ends.
 *
 * Starting from the last-ending task(s), walk backwards along scheduling
 * dependencies that are "driving": there is no working day between what the
 * dependency requires and where its target actually sits. Lag is part of the
 * requirement, and non-working days in between do not break the chain.
 *
 * Hierarchy: a parent on the path puts on the path its children that end on its
 * end date, and a task also follows driving dependencies into its ancestors when
 * it sits on the constrained edge of that ancestor.
 *
 * Uses the dates as given; it does not reschedule.
 */
export function criticalPath(input: ScheduleInput): { tasks: Set<string>; deps: Set<string> } {
  const p = new Plan(input);
  const tasks = new Set<string>();
  const deps = new Set<string>();

  let last = -Infinity;
  for (let t = 0; t < p.n; t++) if (p.dated(t)) last = Math.max(last, p.e(t));
  if (last === -Infinity) return { tasks, deps };

  /** No working day lies idle between the dependency's requirement and its target. */
  const driving = (d: DepRec): boolean => {
    if (!p.live(d)) return false;
    const req = p.required(d);
    const at = p.position(d);
    return at <= req || p.cal.workingDaysBetween(req, at - 1) === 0;
  };

  /** Task `t` sits on the edge of ancestor `a` that a dependency of this kind constrains. */
  const onEdge = (t: number, a: number, startKind: boolean): boolean => {
    if (startKind) {
      const gapFrom = p.s(a);
      const gapTo = p.s(t) - 1;
      return gapTo < gapFrom || p.cal.workingDaysBetween(gapFrom, gapTo) === 0;
    }
    const gapFrom = p.e(t) + 1;
    const gapTo = p.e(a);
    return gapTo < gapFrom || p.cal.workingDaysBetween(gapFrom, gapTo) === 0;
  };

  const visited = new Uint8Array(p.n);
  const stack: number[] = [];
  for (let t = 0; t < p.n; t++) if (p.dated(t) && p.e(t) === last) stack.push(t);

  while (stack.length) {
    const t = stack.pop()!;
    if (visited[t]) continue;
    visited[t] = 1;
    tasks.add(p.ids[t]!);

    for (const di of p.inc[t]!) {
      const d = p.deps[di]!;
      if (!driving(d)) continue;
      deps.add(d.id);
      stack.push(d.s);
    }

    for (const c of p.children[t]!) {
      if (p.dated(c) && p.e(c) === p.e(t)) stack.push(c);
    }

    for (const a of p.ancestors(t)) {
      if (!p.dated(a)) continue;
      for (const di of p.inc[a]!) {
        const d = p.deps[di]!;
        if (!driving(d) || !onEdge(t, a, isStartKind(d.type))) continue;
        deps.add(d.id);
        tasks.add(p.ids[a]!);
        stack.push(d.s);
      }
    }
  }

  return { tasks, deps };
}
