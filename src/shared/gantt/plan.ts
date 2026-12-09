import type { DependencyType, ScheduleMode } from '../types';
import type { WorkCalendar } from './calendar';
import type { ScheduleInput } from './schedule';

/**
 * Internal, index-based model of a schedule shared by the scheduler and the
 * critical-path walk. Not part of the public API.
 *
 * Time model: a day number names a whole day, and constraints are computed on
 * "instants" (day boundaries). A task starting on day S starts at instant S; a
 * task ending on day E finishes at instant E + 1. A milestone occupies no time
 * and sits at the start of its day, so it both starts and finishes at instant D.
 */

export interface DepRec {
  id: string;
  /** Source task index. */
  s: number;
  /** Target task index. */
  t: number;
  type: DependencyType;
  lag: number;
  asap: boolean;
  /** Part of a loop (through dependencies and/or the hierarchy); never enforced, always reported broken. */
  cyclic: boolean;
}

export function isStartKind(type: DependencyType): boolean {
  return type === 'FS' || type === 'SS';
}

function cleanDay(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : null;
}

export class Plan {
  readonly n: number;
  readonly ids: string[] = [];
  readonly index = new Map<string, number>();
  readonly start: (number | null)[] = [];
  readonly end: (number | null)[] = [];
  readonly mode: ScheduleMode[] = [];
  readonly milestone: boolean[] = [];
  readonly done: boolean[] = [];
  readonly parents: number[][] = [];
  readonly children: number[][] = [];
  readonly deps: DepRec[] = [];
  /** Dependency indexes by target task. */
  readonly inc: number[][] = [];
  /** Dependency indexes by source task. */
  readonly out: number[][] = [];
  readonly cal: WorkCalendar;
  /**
   * Strongly connected component of each influence-graph node (see influenceGraph).
   * Numbered so that for an edge u -> v between components, comp[v] < comp[u].
   */
  readonly comp: Int32Array;

  constructor(input: ScheduleInput) {
    this.cal = input.calendar;
    for (const task of input.tasks) {
      if (this.index.has(task.id)) continue; // a repeated id keeps its first definition
      this.index.set(task.id, this.ids.length);
      this.ids.push(task.id);
      this.start.push(cleanDay(task.start));
      this.end.push(cleanDay(task.end));
      this.mode.push(task.mode);
      this.milestone.push(task.milestone === true);
      this.done.push(task.done === true);
      this.parents.push([]);
      this.children.push([]);
      this.inc.push([]);
      this.out.push([]);
    }
    this.n = this.ids.length;

    const seenTask = new Set<string>();
    for (const task of input.tasks) {
      if (seenTask.has(task.id)) continue;
      seenTask.add(task.id);
      const i = this.index.get(task.id)!;
      for (const pid of task.parents ?? []) {
        const p = this.index.get(pid);
        if (p === undefined || p === i || this.parents[i]!.includes(p)) continue;
        this.parents[i]!.push(p);
        this.children[p]!.push(i);
      }
    }

    for (const dep of input.deps) {
      const s = this.index.get(dep.source);
      const t = this.index.get(dep.target);
      if (s === undefined || t === undefined) continue; // an end outside the plan: nothing to schedule
      const di = this.deps.length;
      this.deps.push({
        id: dep.id,
        s,
        t,
        type: dep.type,
        lag: Number.isFinite(dep.lag) ? Math.round(dep.lag) : 0,
        asap: dep.asap === true,
        cyclic: false,
      });
      this.out[s]!.push(di);
      this.inc[t]!.push(di);
    }

    this.comp = stronglyConnected(this.influenceGraph());
    for (const d of this.deps) d.cyclic = this.comp[2 * d.s + 1] === this.comp[2 * d.t];
  }

  /**
   * Who can move whom, as a directed graph with two nodes per task: `2i` is
   * "something constrains task i" and `2i + 1` is "task i's dates constrain something".
   *   in(i)  -> out(i)             a task that is pushed pushes its successors
   *   in(p)  -> in(child)          a constraint on a parent bears on its children
   *   out(c) -> out(parent)        a child's dates determine its parent's span
   *   out(s) -> in(t)              a dependency
   * A cycle in this graph is a scheduling loop, including loops through the hierarchy.
   */
  influenceGraph(): number[][] {
    const adj: number[][] = new Array(2 * this.n);
    for (let i = 0; i < this.n; i++) {
      adj[2 * i] = [2 * i + 1, ...this.children[i]!.map((c) => 2 * c)];
      adj[2 * i + 1] = this.parents[i]!.map((p) => 2 * p + 1);
    }
    for (const d of this.deps) adj[2 * d.s + 1]!.push(2 * d.t);
    return adj;
  }

  dated(t: number): boolean {
    return this.start[t] !== null || this.end[t] !== null;
  }

  /** Effective start day. Only meaningful for dated tasks. A milestone sits on its end date when it has one. */
  s(t: number): number {
    if (this.milestone[t]) return (this.end[t] ?? this.start[t]) as number;
    return (this.start[t] ?? this.end[t]) as number;
  }

  /** Effective (inclusive) end day. Only meaningful for dated tasks. */
  e(t: number): number {
    return (this.end[t] ?? this.start[t]) as number;
  }

  /** Finish instant: the first instant after the task's work. */
  fin(t: number): number {
    return this.milestone[t] ? this.e(t) : this.e(t) + 1;
  }

  hasDatedChild(t: number): boolean {
    for (const c of this.children[t]!) if (this.dated(c)) return true;
    return false;
  }

  /** A bottom-up parent whose dates are currently derived from its children. */
  isRollup(t: number): boolean {
    return this.mode[t] === 'bottomUp' && !this.done[t] && this.hasDatedChild(t);
  }

  /** Whether automation (dependencies, parent rules) may move this task. */
  movable(t: number): boolean {
    if (this.done[t]) return false;
    const m = this.mode[t];
    return m === 'auto' || m === 'bottomUp' || m === 'topDown';
  }

  /** Whether the task's own dates snap to working days. A bottom-up task with nothing to roll up acts as auto. */
  respectsCal(t: number): boolean {
    const m = this.mode[t];
    return m === 'auto' || m === 'topDown' || (m === 'bottomUp' && !this.isRollup(t));
  }

  /** Length in working days, at least 1. */
  workDur(t: number): number {
    if (this.milestone[t] || this.start[t] === null || this.end[t] === null) return 1;
    return Math.max(1, this.cal.workingDaysBetween(this.start[t]!, this.end[t]!));
  }

  /** The instant the dependency requires of its target: a start instant for FS/SS, a finish instant for FF/SF. */
  required(d: DepRec): number {
    const base = d.type === 'FS' || d.type === 'FF' ? this.fin(d.s) : this.s(d.s);
    return base + d.lag;
  }

  /** Where the target currently stands on the side the dependency constrains. */
  position(d: DepRec): number {
    return isStartKind(d.type) ? this.s(d.t) : this.fin(d.t);
  }

  /** Whether a dependency takes part in scheduling right now. */
  live(d: DepRec): boolean {
    return !d.cyclic && this.dated(d.s) && this.dated(d.t);
  }

  /** All descendants of `t`, excluding `t`; safe on malformed (cyclic) hierarchies. */
  subtree(t: number): number[] {
    const seen = new Set<number>([t]);
    const result: number[] = [];
    const stack = [...this.children[t]!];
    while (stack.length) {
      const c = stack.pop()!;
      if (seen.has(c)) continue;
      seen.add(c);
      result.push(c);
      for (const g of this.children[c]!) stack.push(g);
    }
    return result;
  }

  /** All ancestors of `t`, excluding `t`; safe on malformed hierarchies. */
  ancestors(t: number): number[] {
    const seen = new Set<number>([t]);
    const result: number[] = [];
    const stack = [...this.parents[t]!];
    while (stack.length) {
      const p = stack.pop()!;
      if (seen.has(p)) continue;
      seen.add(p);
      result.push(p);
      for (const g of this.parents[p]!) stack.push(g);
    }
    return result;
  }
}

/**
 * Tarjan's algorithm, iterative. Returns a component number per node; components
 * are numbered in reverse topological order (a component is numbered after
 * everything it can reach).
 */
export function stronglyConnected(adj: number[][]): Int32Array {
  const n = adj.length;
  const index = new Int32Array(n).fill(-1);
  const low = new Int32Array(n);
  const comp = new Int32Array(n).fill(-1);
  const onStack = new Uint8Array(n);
  const stack: number[] = [];
  let next = 0;
  let compCount = 0;

  for (let root = 0; root < n; root++) {
    if (index[root] !== -1) continue;
    const callStack: number[] = [root];
    const edgePos: number[] = [0];
    index[root] = low[root] = next++;
    stack.push(root);
    onStack[root] = 1;

    while (callStack.length) {
      const v = callStack[callStack.length - 1]!;
      const pos = edgePos[edgePos.length - 1]!;
      const edges = adj[v]!;
      if (pos < edges.length) {
        edgePos[edgePos.length - 1] = pos + 1;
        const w = edges[pos]!;
        if (index[w] === -1) {
          index[w] = low[w] = next++;
          stack.push(w);
          onStack[w] = 1;
          callStack.push(w);
          edgePos.push(0);
        } else if (onStack[w] && index[w]! < low[v]!) {
          low[v] = index[w]!;
        }
      } else {
        callStack.pop();
        edgePos.pop();
        if (callStack.length) {
          const u = callStack[callStack.length - 1]!;
          if (low[v]! < low[u]!) low[u] = low[v]!;
        }
        if (low[v] === index[v]) {
          let w: number;
          do {
            w = stack.pop()!;
            onStack[w] = 0;
            comp[w] = compCount;
          } while (w !== v);
          compCount++;
        }
      }
    }
  }
  return comp;
}
