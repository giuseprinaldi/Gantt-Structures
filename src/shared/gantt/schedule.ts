import type { DependencyType, ScheduleMode } from '../types';
import type { WorkCalendar } from './calendar';
import { Plan, isStartKind } from './plan';

/**
 * Gantt scheduling: applies user edits to task dates and propagates them through
 * dependencies, parent/child rules and the working calendar.
 *
 * Dates are day numbers with an inclusive end (a one-day task has start === end).
 * A milestone occupies no time and sits at the start of its day. See plan.ts for
 * the instant model the constraints are computed on.
 *
 * Rule priority, highest first: scheduling mode, parent/child, calendar, dependencies.
 */

export interface SchedTask {
  id: string;
  start: number | null;
  end: number | null;
  mode: ScheduleMode;
  milestone?: boolean;
  /** Done tasks are never moved by automation. */
  done?: boolean;
  /** Ids of parent tasks; usually 0 or 1, but one task can sit under several parents. */
  parents: string[];
}

export interface SchedDep {
  id: string;
  source: string;
  target: string;
  type: DependencyType;
  /** Calendar days added to the requirement; negative for lead time. */
  lag: number;
  /** When true the target is pinned to the required date instead of merely not preceding it. */
  asap: boolean;
}

export interface ScheduleInput {
  tasks: SchedTask[];
  deps: SchedDep[];
  calendar: WorkCalendar;
}

export interface TaskDates {
  start: number | null;
  end: number | null;
}

export type TaskEdit =
  /** Shift the task to a new start, keeping its length; carries descendants where the mode says so. */
  | { id: string; kind: 'move'; start: number }
  /** Resize or direct date edit. */
  | { id: string; kind: 'set'; start: number | null; end: number | null };

export interface ScheduleResult {
  /** New dates for every task whose dates differ from the input (including the edited ones). */
  changes: Map<string, TaskDates>;
  /** Ids of scheduling dependencies whose constraint is not satisfied after scheduling. */
  broken: Set<string>;
  /** For manual/locked/topDown parents whose children fall outside them: the span the children would give. */
  periodWarnings: Map<string, { start: number; end: number }>;
  /** Edits refused, with a reason suitable for showing to the user. */
  rejected: { id: string; reason: string }[];
}

/** How many times dependencies may move one task in a single run; stops pathological ping-pong. */
const MAX_DEP_MOVES = 50;

const REASON_LOCKED = 'This task is locked. Change its scheduling mode to edit its dates.';
const REASON_ASAP = 'This task is pinned by an ASAP dependency and follows its predecessor.';
const REASON_ROLLUP = 'The dates of this task follow its children. Move the children or change its scheduling mode.';
const REASON_UNKNOWN = 'Task not found.';

/** Min-heap of task indexes ordered by a fixed rank; a task is queued at most once. */
class RankQueue {
  private heap: number[] = [];
  private queued: Uint8Array;

  constructor(private rank: Int32Array) {
    this.queued = new Uint8Array(rank.length);
  }

  get size(): number {
    return this.heap.length;
  }

  push(task: number): void {
    if (this.queued[task]) return;
    this.queued[task] = 1;
    const heap = this.heap;
    let i = heap.length;
    heap.push(task);
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this.rank[heap[parent]!]! <= this.rank[heap[i]!]!) break;
      [heap[parent], heap[i]] = [heap[i]!, heap[parent]!];
      i = parent;
    }
  }

  pop(): number {
    const heap = this.heap;
    const top = heap[0]!;
    const last = heap.pop()!;
    if (heap.length) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < heap.length && this.rank[heap[l]!]! < this.rank[heap[m]!]!) m = l;
        if (r < heap.length && this.rank[heap[r]!]! < this.rank[heap[m]!]!) m = r;
        if (m === i) break;
        [heap[m], heap[i]] = [heap[i]!, heap[m]!];
        i = m;
      }
    }
    this.queued[top] = 0;
    return top;
  }
}

/**
 * Processing order: a topological order of the influence graph, by each task's
 * "out" node. A task is then visited after its predecessors and after its own
 * children, so a parent's span is final before its successors are pushed, and
 * each task is normally moved once.
 */
function processingRank(p: Plan): Int32Array {
  const rank = new Int32Array(p.n);
  let max = 0;
  for (let i = 0; i < p.n; i++) max = Math.max(max, p.comp[2 * i + 1]!);
  for (let i = 0; i < p.n; i++) rank[i] = max - p.comp[2 * i + 1]!;
  return rank;
}

class Scheduler {
  readonly p: Plan;
  readonly rejected: { id: string; reason: string }[] = [];
  private readonly origStart: (number | null)[];
  private readonly origEnd: (number | null)[];
  private readonly queue: RankQueue;
  private readonly depMoves: Int32Array;
  private readonly canShiftCache = new Map<number, boolean>();
  /** While true, date changes are recorded but not propagated. */
  private quiet = false;

  constructor(input: ScheduleInput) {
    this.p = new Plan(input);
    this.origStart = [...this.p.start];
    this.origEnd = [...this.p.end];
    this.queue = new RankQueue(processingRank(this.p));
    this.depMoves = new Int32Array(this.p.n);
  }

  // -- primitives ------------------------------------------------------------

  private setDates(t: number, start: number | null, end: number | null): boolean {
    const p = this.p;
    if (p.start[t] === start && p.end[t] === end) return false;
    p.start[t] = start;
    p.end[t] = end;
    if (!this.quiet) this.queue.push(t);
    return true;
  }

  /**
   * Moves a task so it starts on `ns`, keeping its length: working days for
   * calendar-bound tasks, calendar days otherwise. A missing date stays missing.
   * `ns` must already be snapped by the caller where snapping applies.
   */
  private placeAtStart(t: number, ns: number): boolean {
    const p = this.p;
    const s0 = p.start[t];
    const e0 = p.end[t];
    if (s0 === null && e0 === null) return this.setDates(t, ns, ns);
    if (p.milestone[t]) return this.setDates(t, s0 === null ? null : ns, e0 === null ? null : ns);
    if (s0 === null) return this.setDates(t, null, ns);
    if (e0 === null) return this.setDates(t, ns, null);
    if (p.respectsCal(t)) {
      const wd = p.workDur(t);
      return this.setDates(t, ns, wd <= 1 ? ns : p.cal.addWorkingDays(ns, wd - 1));
    }
    return this.setDates(t, ns, ns + (e0! - s0!));
  }

  /** The end a calendar-bound task would have if it started on the working day `ns`. */
  private endFor(t: number, ns: number): number {
    const wd = this.p.workDur(t);
    return wd <= 1 ? ns : this.p.cal.addWorkingDays(ns, wd - 1);
  }

  /** Signed count of working days from `from` to `to`: the working days in [from, to). */
  private workShift(from: number, to: number): number {
    const cal = this.p.cal;
    return to >= from ? cal.workingDaysBetween(from, to - 1) : -cal.workingDaysBetween(to, from - 1);
  }

  /** False if [ns, ne] would stick out of a top-down parent of `t`. Parent rules outrank dependencies. */
  private withinTopDown(t: number, ns: number, ne: number): boolean {
    const p = this.p;
    for (const par of p.parents[t]!) {
      if (p.mode[par] !== 'topDown' || !p.dated(par)) continue;
      if (ns < p.s(par) || ne > p.e(par)) return false;
    }
    return true;
  }

  /**
   * Whether automation may shift the whole subtree of a bottom-up parent: every
   * dated descendant must be movable and none may be ASAP-pinned from outside the subtree.
   */
  private subtreeCanShift(t: number): boolean {
    const cached = this.canShiftCache.get(t);
    if (cached !== undefined) return cached;
    const p = this.p;
    const sub = p.subtree(t);
    const inside = new Set<number>(sub);
    inside.add(t);
    let ok = true;
    outer: for (const c of sub) {
      if (!p.dated(c)) continue;
      if (!p.movable(c)) {
        ok = false;
        break;
      }
      for (const di of p.inc[c]!) {
        const d = p.deps[di]!;
        if (d.asap && !d.cyclic && p.dated(d.s) && !inside.has(d.s)) {
          ok = false;
          break outer;
        }
      }
    }
    this.canShiftCache.set(t, ok);
    return ok;
  }

  /**
   * Whether the subtree may also be shifted earlier. Moving earlier is only clean
   * when nothing outside the subtree holds a descendant back; otherwise that
   * descendant would spring back while its siblings kept the shift.
   */
  private subtreeCanPull(t: number): boolean {
    if (!this.subtreeCanShift(t)) return false;
    const p = this.p;
    const sub = p.subtree(t);
    const inside = new Set<number>(sub);
    inside.add(t);
    for (const c of sub) {
      for (const di of p.inc[c]!) {
        const d = p.deps[di]!;
        if (p.live(d) && !inside.has(d.s)) return false;
      }
    }
    return true;
  }

  /**
   * The earliest start a task inherits from its bottom-up ancestors: a start
   * constraint on such an ancestor bears on every descendant. -Infinity if none.
   */
  private inheritedLimit(t: number): number {
    const p = this.p;
    let limit = -Infinity;
    if (p.parents[t]!.length === 0) return limit;
    for (const a of p.ancestors(t)) {
      if (!p.isRollup(a) || !p.movable(a) || p.inc[a]!.length === 0) continue;
      let lim = -Infinity;
      for (const di of p.inc[a]!) {
        const d = p.deps[di]!;
        if (!isStartKind(d.type) || !p.live(d)) continue;
        lim = Math.max(lim, p.cal.nextWorking(p.required(d)));
      }
      // A blocked subtree leaves its dependency broken rather than squeezing some children.
      if (lim !== -Infinity && this.subtreeCanShift(a)) limit = Math.max(limit, lim);
    }
    return limit;
  }

  /**
   * Shifts the descendants of `root`. Calendar-bound tasks move by `workDays`
   * working days, which keeps their layout in working time intact; tasks that
   * ignore the calendar move by `days` calendar days. Locked subtrees stay put;
   * done tasks stay put; manual tasks move only when the user initiated the move.
   * Bottom-up parents inside the subtree are left to roll up from their children.
   */
  private carry(root: number, days: number, workDays: number, userInitiated: boolean): void {
    if (days === 0 && workDays === 0) return;
    const p = this.p;
    const cal = p.cal;
    const seen = new Set<number>([root]);
    const stack = [...p.children[root]!];
    while (stack.length) {
      const c = stack.pop()!;
      if (seen.has(c)) continue;
      seen.add(c);
      if (p.mode[c] === 'locked') continue;
      if (!userInitiated && p.mode[c] === 'manual') continue;
      if (!p.done[c] && p.dated(c) && !p.isRollup(c)) {
        if (p.respectsCal(c)) {
          if (workDays !== 0) this.placeAtStart(c, cal.addWorkingDays(cal.nextWorking(p.s(c)), workDays));
        } else if (days !== 0) {
          const s0 = p.start[c];
          const e0 = p.end[c];
          this.setDates(c, s0 === null ? null : s0! + days, e0 === null ? null : e0! + days);
        }
      }
      for (const g of p.children[c]!) stack.push(g);
    }
  }

  /** Recomputes a bottom-up parent from its dated children. */
  private rollup(t: number): boolean {
    const p = this.p;
    if (!p.isRollup(t)) return false;
    let lo = Infinity;
    let hi = -Infinity;
    for (const c of p.children[t]!) {
      if (!p.dated(c)) continue;
      lo = Math.min(lo, p.s(c));
      hi = Math.max(hi, p.e(c));
    }
    return this.setDates(t, lo, hi);
  }

  /** Repositions an automation-movable child inside its top-down parent without changing its length. */
  private fitInside(c: number, par: number): void {
    const p = this.p;
    const cal = p.cal;
    if (p.mode[par] !== 'topDown' || !p.dated(par) || !p.dated(c) || !p.movable(c)) return;
    const ps = p.s(par);
    const pe = p.e(par);
    const cs = p.s(c);
    const ce = p.e(c);
    if (cs >= ps && ce <= pe) return;
    const first = cal.nextWorking(ps);

    if (p.isRollup(c)) {
      let shift = cs < ps ? this.workShift(cs, first) : this.workShift(ce, cal.prevWorking(pe));
      if (cal.addWorkingDays(cal.nextWorking(cs), shift) < first) shift = this.workShift(cs, first); // longer than the parent: align the starts
      if (shift === 0) return;
      if (shift > 0 ? !this.subtreeCanShift(c) : !this.subtreeCanPull(c)) return;
      this.carry(c, 0, shift, false);
      return;
    }

    let ns: number;
    if (cs < ps) {
      ns = first;
    } else {
      const wd = p.workDur(c);
      const ne = cal.prevWorking(pe);
      ns = wd <= 1 ? ne : cal.addWorkingDays(ne, -(wd - 1));
      if (ns < first) ns = first; // longer than the parent: align the starts
    }
    if (ns === cs) return;
    this.placeAtStart(c, ns);
    if (p.mode[c] === 'topDown') this.carry(c, ns - cs, this.workShift(cs, ns), false);
  }

  /**
   * Brings a task in line with the dependencies pointing at it. A plain dependency
   * is a minimum (push later if violated); an ASAP dependency pins the task. With
   * several dependencies the latest resulting position wins.
   */
  private enforceIncoming(t: number): void {
    const p = this.p;
    const cal = p.cal;
    if (!p.dated(t) || !p.movable(t)) return;
    const incoming = p.inc[t]!;
    if (incoming.length === 0 || this.depMoves[t]! >= MAX_DEP_MOVES) return;

    const cs = p.s(t);
    const ce = p.e(t);

    if (p.isRollup(t)) {
      // A bottom-up parent moves by shifting its whole subtree, measured in working days.
      let best = -Infinity;
      let pinned = false;
      for (const di of incoming) {
        const d = p.deps[di]!;
        if (!p.live(d)) continue;
        const req = p.required(d);
        let shift = isStartKind(d.type)
          ? this.workShift(cs, cal.nextWorking(req))
          : this.workShift(ce, cal.nextWorking(req - 1));
        if (d.asap) pinned = true;
        else if (p.position(d) >= req) shift = Math.min(shift, 0); // already satisfied: asks for nothing
        if (shift > best) best = shift;
      }
      if (best === -Infinity) return;
      let shift = pinned ? best : Math.max(best, 0);
      if (shift < 0) {
        // An ASAP pull: never past what the ancestors allow, and only if the whole subtree can follow.
        const floor = this.inheritedLimit(t);
        if (floor > cal.addWorkingDays(cal.nextWorking(cs), shift)) shift = Math.min(0, this.workShift(cs, floor));
        if (shift < 0 && !this.subtreeCanPull(t)) return;
      }
      if (shift === 0) return;
      const ns = cal.addWorkingDays(cal.nextWorking(cs), shift);
      const ne = cal.addWorkingDays(cal.prevWorking(ce), shift);
      if (!this.withinTopDown(t, ns, ne) || !this.subtreeCanShift(t)) return;
      this.depMoves[t]!++;
      this.carry(t, 0, shift, false);
      return;
    }

    const wd = p.workDur(t);
    let best = -Infinity;
    let pinned = false;
    for (const di of incoming) {
      const d = p.deps[di]!;
      if (!p.live(d)) continue;
      const req = p.required(d);
      // The start this dependency alone would give the task.
      let cand: number;
      if (isStartKind(d.type)) {
        cand = cal.nextWorking(req);
      } else {
        const ne = cal.nextWorking(p.milestone[t] ? req : req - 1);
        cand = wd <= 1 ? ne : cal.addWorkingDays(ne, -(wd - 1));
      }
      if (d.asap) pinned = true;
      else if (p.position(d) >= req) cand = Math.min(cand, cs); // already satisfied: asks for nothing
      if (cand > best) best = cand;
    }
    if (best === -Infinity) return;
    const ns = pinned ? best : Math.max(best, cs);
    if (ns === cs) return;
    if (!this.withinTopDown(t, ns, this.endFor(t, ns))) return;
    this.depMoves[t]!++;
    this.placeAtStart(t, ns);
    if (p.mode[t] === 'topDown') this.carry(t, ns - cs, this.workShift(cs, ns), false);
  }

  /**
   * A start constraint on a bottom-up ancestor bears on each descendant: none may
   * start before the ancestor is allowed to. This corrects one child the user (or
   * another rule) moved too early without shifting its siblings.
   */
  private enforceInherited(t: number): void {
    const p = this.p;
    if (!p.dated(t) || !p.movable(t) || p.isRollup(t) || p.parents[t]!.length === 0) return;
    if (this.depMoves[t]! >= MAX_DEP_MOVES) return;
    const limit = this.inheritedLimit(t);
    const cs = p.s(t);
    if (limit <= cs) return;
    if (!this.withinTopDown(t, limit, this.endFor(t, limit))) return;
    this.depMoves[t]!++;
    this.placeAtStart(t, limit);
    if (p.mode[t] === 'topDown') this.carry(t, limit - cs, this.workShift(cs, limit), false);
  }

  // -- propagation -----------------------------------------------------------

  /** Reacts to a change in task `t`'s dates. */
  private process(t: number): void {
    const p = this.p;
    if (p.dated(t)) {
      for (const par of p.parents[t]!) this.fitInside(t, par);
      this.enforceIncoming(t);
      this.enforceInherited(t);
      if (p.mode[t] === 'topDown') for (const c of p.children[t]!) this.fitInside(c, t);
      for (const di of p.out[t]!) this.enforceIncoming(p.deps[di]!.t);
    }
    for (const par of p.parents[t]!) this.rollup(par);
  }

  markDirty(t: number): void {
    this.queue.push(t);
  }

  run(): void {
    const p = this.p;
    // Generous bound; real plans settle in about one visit per task.
    let budget = 20_000 + 200 * (p.n + p.deps.length);
    while (this.queue.size > 0 && budget-- > 0) this.process(this.queue.pop());
  }

  /** Rolls every bottom-up parent up from its children, children first, without propagating further. */
  settle(): void {
    const p = this.p;
    const state = new Uint8Array(p.n);
    this.quiet = true;
    for (let root = 0; root < p.n; root++) {
      if (state[root]) continue;
      const stack = [root];
      const pos = [0];
      state[root] = 1;
      while (stack.length) {
        const v = stack[stack.length - 1]!;
        const i = pos[pos.length - 1]!;
        const kids = p.children[v]!;
        if (i < kids.length) {
          pos[pos.length - 1] = i + 1;
          const c = kids[i]!;
          if (!state[c]) {
            state[c] = 1;
            stack.push(c);
            pos.push(0);
          }
        } else {
          stack.pop();
          pos.pop();
          this.rollup(v);
        }
      }
    }
    this.quiet = false;
  }

  // -- user edits ------------------------------------------------------------

  private asapSides(t: number): { start: boolean; end: boolean } {
    const p = this.p;
    const sides = { start: false, end: false };
    if (!p.dated(t) || !p.movable(t)) return sides;
    for (const di of p.inc[t]!) {
      const d = p.deps[di]!;
      if (!d.asap || d.cyclic || !p.dated(d.s)) continue;
      if (isStartKind(d.type)) sides.start = true;
      else sides.end = true;
    }
    return sides;
  }

  applyEdit(edit: TaskEdit): void {
    const t = this.p.index.get(edit.id);
    if (t === undefined) {
      this.rejected.push({ id: edit.id, reason: REASON_UNKNOWN });
      return;
    }
    const reason =
      edit.kind === 'move' ? this.applyMove(t, edit.start) : this.applySet(t, edit.start, edit.end);
    if (reason) this.rejected.push({ id: edit.id, reason });
    this.canShiftCache.clear(); // an edit can give or take away dates, which the cache depends on
  }

  private applyMove(t: number, start: number): string | null {
    const p = this.p;
    if (!Number.isFinite(start)) return null;
    start = Math.round(start);
    if (p.mode[t] === 'locked') return REASON_LOCKED;

    if (p.isRollup(t)) {
      const from = p.s(t);
      if (start === from) return null;
      const sides = this.asapSides(t);
      if (sides.start || sides.end) return REASON_ASAP;
      this.carry(t, start - from, this.workShift(from, start), true);
      return null;
    }

    const ns = p.respectsCal(t) ? p.cal.nextWorking(start) : start;
    if (!p.dated(t)) {
      this.setDates(t, ns, ns);
      return null;
    }
    const old = p.s(t);
    if (ns === old) return null;
    const sides = this.asapSides(t);
    if (sides.start || sides.end) return REASON_ASAP;
    this.placeAtStart(t, ns);
    // An auto task moves alone; top-down and manual parents take their children along.
    if (p.mode[t] !== 'auto') this.carry(t, ns - old, this.workShift(old, ns), true);
    return null;
  }

  private applySet(t: number, start: number | null, end: number | null): string | null {
    const p = this.p;
    const cal = p.cal;
    let ns = typeof start === 'number' && Number.isFinite(start) ? Math.round(start) : null;
    let ne = typeof end === 'number' && Number.isFinite(end) ? Math.round(end) : null;
    if (p.mode[t] === 'locked') return REASON_LOCKED;

    if (p.isRollup(t)) {
      // Derived dates cannot be set, but a pure shift is a move of the whole subtree.
      if (ns !== null && ne !== null && ns - p.start[t]! === ne - p.end[t]!) return this.applyMove(t, ns);
      return REASON_ROLLUP;
    }

    const calendarBound = p.respectsCal(t);
    if (p.milestone[t]) {
      const d = ne ?? ns;
      const day = d === null ? null : calendarBound ? cal.nextWorking(d) : d;
      ns = ns === null ? null : day;
      ne = ne === null ? null : day;
    } else {
      if (calendarBound) {
        if (ns !== null) ns = cal.nextWorking(ns);
        if (ne !== null) ne = cal.prevWorking(ne);
      }
      if (ns !== null && ne !== null && ne < ns) ne = ns;
    }
    if (ns === p.start[t] && ne === p.end[t]) return null;

    const sides = this.asapSides(t);
    if ((sides.start && ns !== p.start[t]) || (sides.end && ne !== p.end[t])) return REASON_ASAP;

    // Clamp each edited side to what plain dependencies allow, rather than letting
    // propagation shift the whole task (which would also move the side the user left alone).
    if (ns !== null && ne !== null && p.movable(t)) {
      let minStart = -Infinity;
      let minEnd = -Infinity;
      for (const di of p.inc[t]!) {
        const d = p.deps[di]!;
        if (d.cyclic || !p.dated(d.s)) continue;
        const req = p.required(d);
        if (isStartKind(d.type)) minStart = Math.max(minStart, cal.nextWorking(req));
        else minEnd = Math.max(minEnd, cal.nextWorking(p.milestone[t] ? req : req - 1));
      }
      if (ns < minStart) ns = minStart;
      if (ne < minEnd) ne = minEnd;
      if (ne < ns) ne = ns;
      if (p.milestone[t]) ns = ne = Math.max(ns, ne);
    }

    this.setDates(t, ns, ne);
    return null;
  }

  // -- results ---------------------------------------------------------------

  result(): ScheduleResult {
    const p = this.p;
    const changes = new Map<string, TaskDates>();
    for (let t = 0; t < p.n; t++) {
      if (p.start[t] !== this.origStart[t] || p.end[t] !== this.origEnd[t]) {
        changes.set(p.ids[t]!, { start: p.start[t] ?? null, end: p.end[t] ?? null });
      }
    }

    const broken = new Set<string>();
    for (const d of p.deps) {
      if (d.cyclic) broken.add(d.id);
      else if (p.dated(d.s) && p.dated(d.t) && p.position(d) < p.required(d)) broken.add(d.id);
    }

    const periodWarnings = new Map<string, { start: number; end: number }>();
    for (let t = 0; t < p.n; t++) {
      const m = p.mode[t];
      if ((m !== 'manual' && m !== 'locked' && m !== 'topDown') || !p.dated(t)) continue;
      let lo = Infinity;
      let hi = -Infinity;
      for (const c of p.children[t]!) {
        if (!p.dated(c)) continue;
        lo = Math.min(lo, p.s(c));
        hi = Math.max(hi, p.e(c));
      }
      if (lo === Infinity) continue;
      if (lo < p.s(t) || hi > p.e(t)) periodWarnings.set(p.ids[t]!, { start: lo, end: hi });
    }

    return { changes, broken, periodWarnings, rejected: this.rejected };
  }
}

/**
 * Applies user edits, then propagates. With no edits it settles the plan: rolls
 * bottom-up parents up from their children and reports broken dependencies and
 * warnings without moving anything else.
 */
export function reschedule(input: ScheduleInput, edits: TaskEdit[]): ScheduleResult {
  const sch = new Scheduler(input);
  sch.settle();
  for (const edit of edits) sch.applyEdit(edit);
  sch.run();
  return sch.result();
}

/**
 * Like reschedule but enforces every dependency (and parent rule) across the whole
 * plan. Used right after a dependency is created or a mode changes to auto.
 * `focus` limits enforcement to those tasks and whatever their changes reach.
 */
export function enforce(input: ScheduleInput, focus?: string[]): ScheduleResult {
  const sch = new Scheduler(input);
  sch.settle();
  if (focus) {
    for (const id of focus) {
      const t = sch.p.index.get(id);
      if (t !== undefined) sch.markDirty(t);
    }
  } else {
    for (let t = 0; t < sch.p.n; t++) sch.markDirty(t);
  }
  sch.run();
  return sch.result();
}

/**
 * True if adding source -> target would create a loop. Parent/child containment
 * counts: a dependency between a task and its own ancestor or descendant is a loop,
 * as is any chain that returns to the source through the hierarchy.
 */
export function wouldCreateCycle(input: ScheduleInput, source: string, target: string): boolean {
  const p = new Plan(input);
  const s = p.index.get(source);
  const t = p.index.get(target);
  if (s === undefined || t === undefined) return false;
  if (s === t) return true;
  // The new edge is out(source) -> in(target); it closes a loop iff in(target) already reaches out(source).
  const adj = p.influenceGraph();
  const goal = 2 * s + 1;
  const seen = new Uint8Array(adj.length);
  const stack = [2 * t];
  seen[2 * t] = 1;
  while (stack.length) {
    const v = stack.pop()!;
    if (v === goal) return true;
    for (const w of adj[v]!) {
      if (!seen[w]) {
        seen[w] = 1;
        stack.push(w);
      }
    }
  }
  return false;
}
