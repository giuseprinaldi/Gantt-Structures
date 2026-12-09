/**
 * Evaluates a parsed formula for rows of a forest.
 *
 * Values are memoized per row. Aggregates are memoized per (aggregate, row), and
 * the common ones (SUM, COUNT, AVG, MIN, MAX over a subtree, or as a running
 * total) are computed from their children's results, so a whole column costs
 * time linear in the number of rows.
 */
import { FUNCTIONS, percentileOf } from './functions';
import type { FnContext } from './functions';
import type { ExprHost } from './host';
import { normalizeName } from './parser';
import type { AggNode, ModValue, Node } from './parser';
import {
  ExprLambda,
  arithmetic,
  compareValues,
  err,
  getProperty,
  isError,
  isTruthy,
  normalize,
  toText,
  valueKey,
  valuesEqual,
} from './values';
import type { ExprError, ExprValue } from './values';

/** Stand-in row for `PARENT#level=0`: a virtual parent of all top-level rows. */
const ROOT = '\u0000root';

const MAX_CALL_DEPTH = 200;

interface Env {
  name: string;
  value: ExprValue;
  /** A user function that may be called from inside aggregate bodies. */
  pure: boolean;
  next: Env | null;
}

type Scope = 'subtree' | 'children' | 'leaves' | 'ancestors' | 'preceding';

/** Running result of SUM / COUNT / AVG / MIN / MAX over a set of rows. */
interface Tally {
  sum: number;
  count: number;
  best: ExprValue;
  error: ExprError | undefined;
}

const TALLIED = new Set(['SUM', 'COUNT', 'AVG', 'MIN', 'MAX']);
/** Aggregates where a repeated item counts once unless `#all` is given. */
const DEDUPED = new Set(['SUM', 'COUNT', 'AVG', 'MEDIAN', 'PERCENTILE', 'QUARTILE1', 'QUARTILE3']);

function newTally(): Tally {
  return { sum: 0, count: 0, best: undefined, error: undefined };
}

function modNumber(v: ModValue | undefined): number | undefined {
  if (typeof v === 'number') return v;
  if (typeof v === 'string' && v.trim() !== '' && !Number.isNaN(Number(v))) return Number(v);
  return undefined;
}

export class Runtime {
  private readonly host: ExprHost;
  private readonly root: Node;
  private readonly values = new Map<string, ExprValue>();
  private readonly aggValues = new Map<AggNode, Map<string, ExprValue>>();
  private readonly bodyValues = new Map<AggNode, Map<string, ExprValue>>();
  private readonly tallies = new Map<AggNode, Map<string, Tally>>();
  private topRows: string[] | undefined;
  private rowIndex: Map<string, number> | undefined;
  /** Rows whose subtree shows some item more than once. */
  private duplicated: Set<string> | undefined;
  private callDepth = 0;

  constructor(root: Node, host: ExprHost) {
    this.root = root;
    this.host = host;
  }

  valueOf(rowId: string): ExprValue {
    if (this.values.has(rowId)) return this.values.get(rowId);
    let value: ExprValue;
    try {
      this.callDepth = 0;
      value = this.eval(this.root, rowId, null);
    } catch (e) {
      value = err(e instanceof RangeError ? 'Formula is nested too deeply' : `Formula failed: ${String(e)}`);
    }
    if (value instanceof ExprLambda) value = undefined;
    this.values.set(rowId, value);
    return value;
  }

  // -- forest access, with the virtual root ---------------------------------

  private children(row: string): readonly string[] {
    if (row !== ROOT) return this.host.childrenOf(row);
    if (!this.topRows) this.topRows = this.host.allRows().filter((r) => this.host.parentOf(r) === null);
    return this.topRows;
  }

  private parent(row: string): string | null {
    return row === ROOT ? null : this.host.parentOf(row);
  }

  private depth(row: string): number {
    return row === ROOT ? 0 : this.host.depthOf(row);
  }

  private item(row: string): string {
    return row === ROOT ? ROOT : this.host.itemOf(row);
  }

  private indexOfRow(row: string): number | undefined {
    if (!this.rowIndex) {
      this.rowIndex = new Map();
      this.host.allRows().forEach((r, i) => this.rowIndex!.set(r, i));
    }
    return this.rowIndex.get(row);
  }

  /** True if some item appears more than once within the row's subtree (the row included). */
  private hasDuplicates(row: string): boolean {
    if (!this.duplicated) {
      const marked = new Set<string>();
      const lastRowOf = new Map<string, string>();
      for (const r of this.host.allRows()) {
        const item = this.host.itemOf(r);
        const previous = lastRowOf.get(item);
        lastRowOf.set(item, r);
        if (previous === undefined) continue;
        // Every common ancestor of the two rows has the duplicate in its subtree.
        const ancestors = new Set<string>();
        for (let a: string | null = previous; a !== null; a = this.host.parentOf(a)) ancestors.add(a);
        let common: string | null = r;
        while (common !== null && !ancestors.has(common)) common = this.host.parentOf(common);
        for (let a = common; a !== null && !marked.has(a); a = this.host.parentOf(a)) marked.add(a);
        marked.add(ROOT);
      }
      this.duplicated = marked;
    }
    return this.duplicated.has(row);
  }

  // -- expressions ----------------------------------------------------------

  private eval(node: Node, row: string, env: Env | null): ExprValue {
    switch (node.t) {
      case 'num':
      case 'str':
        return node.v;
      case 'undef':
        return undefined;
      case 'ident':
        if (node.local) return lookup(env, node.name);
        return row === ROOT ? undefined : normalize(this.host.variable(row, node.name));
      case 'dollar':
        return lookup(env, '$');
      case 'unary': {
        const v = this.eval(node.arg, row, env);
        if (isError(v)) return v;
        if (node.op === 'not') return isTruthy(v) ? 0 : 1;
        const n = arithmetic(v);
        if (typeof n !== 'number') return n;
        return node.op === 'neg' ? -n : n;
      }
      case 'binary':
        return this.evalBinary(node, row, env);
      case 'prop':
        return getProperty(this.eval(node.obj, row, env), node.name);
      case 'call':
        return this.evalCall(node, row, env);
      case 'if': {
        const cond = this.eval(node.cond, row, env);
        if (isError(cond)) return cond;
        if (isTruthy(cond)) return this.eval(node.then, row, env);
        return node.else ? this.eval(node.else, row, env) : undefined;
      }
      case 'with': {
        if (node.params) {
          const params = node.params;
          const binding: Env = { name: node.name, value: undefined, pure: node.pure === true, next: env };
          binding.value = new ExprLambda(params, (args, callRow) =>
            this.eval(node.value, callRow, bindParams(params, args, binding)),
          );
          return this.eval(node.body, row, binding);
        }
        const value = this.eval(node.value, row, env);
        return this.eval(node.body, row, { name: node.name, value, pure: false, next: env });
      }
      case 'lambda': {
        const params = node.params;
        return new ExprLambda(params, (args, callRow) => this.eval(node.body, callRow, bindParams(params, args, env)));
      }
      case 'agg':
        return this.evalAggregate(node, row, env);
      case 'query':
        if (row === ROOT) return 0;
        return (node.kind === 'jql' ? this.host.matchesJql(row, node.text) : this.host.matchesSjql(row, node.text))
          ? 1
          : 0;
      case 'concat': {
        let out = '';
        for (const part of node.parts) {
          const v = this.eval(part, row, env);
          if (isError(v)) return v;
          out += toText(v);
        }
        return out;
      }
    }
  }

  private evalBinary(node: Extract<Node, { t: 'binary' }>, row: string, env: Env | null): ExprValue {
    const left = this.eval(node.l, row, env);
    if (isError(left)) return left;
    if (node.op === 'and') return isTruthy(left) ? this.eval(node.r, row, env) : left;
    if (node.op === 'or') return isTruthy(left) ? left : this.eval(node.r, row, env);
    const right = this.eval(node.r, row, env);
    if (isError(right)) return right;
    switch (node.op) {
      case 'concat':
        return toText(left) + toText(right);
      case '=':
        return valuesEqual(left, right) ? 1 : 0;
      case '!=':
        return valuesEqual(left, right) ? 0 : 1;
      case '<':
      case '>':
      case '<=':
      case '>=': {
        if (left === undefined || right === undefined) return 0;
        const c = compareValues(left, right);
        if (node.op === '<') return c < 0 ? 1 : 0;
        if (node.op === '>') return c > 0 ? 1 : 0;
        if (node.op === '<=') return c <= 0 ? 1 : 0;
        return c >= 0 ? 1 : 0;
      }
      default: {
        const a = arithmetic(left);
        if (typeof a !== 'number') return a;
        const b = arithmetic(right);
        if (typeof b !== 'number') return b;
        if (node.op === '+') return a + b;
        if (node.op === '-') return a - b;
        if (node.op === '*') return a * b;
        if (b === 0) return err('Division by zero', 'DIV_BY_ZERO');
        return a / b;
      }
    }
  }

  private evalCall(node: Extract<Node, { t: 'call' }>, row: string, env: Env | null): ExprValue {
    if (node.local) {
      const fn = lookup(env, normalizeName(node.raw));
      if (!(fn instanceof ExprLambda)) return err(`"${node.raw}" is not a function`);
      const args: ExprValue[] = [];
      for (const arg of node.args) {
        const v = this.eval(arg, row, env);
        if (isError(v)) return v;
        args.push(v);
      }
      return this.invoke(fn, args, row);
    }
    const def = FUNCTIONS.get(node.name);
    if (!def) return err(`Unknown function "${node.raw}"`);
    const ctx: FnContext = { host: this.host, row };
    if (def.lazy) {
      return def.fn(
        node.args.map((arg) => () => this.eval(arg, row, env)),
        ctx,
      );
    }
    const args: ExprValue[] = [];
    for (const arg of node.args) {
      const v = this.eval(arg, row, env);
      if (isError(v)) return v;
      args.push(v);
    }
    return def.fn(args, ctx);
  }

  private invoke(fn: ExprLambda, args: ExprValue[], row: string): ExprValue {
    if (this.callDepth >= MAX_CALL_DEPTH) return err('Function calls are nested too deeply');
    this.callDepth++;
    try {
      return fn.call(args, row);
    } finally {
      this.callDepth--;
    }
  }

  // -- aggregates -----------------------------------------------------------

  private evalAggregate(node: AggNode, row: string, env: Env | null): ExprValue {
    let cache = this.aggValues.get(node);
    if (!cache) this.aggValues.set(node, (cache = new Map()));
    if (cache.has(row)) return cache.get(row);
    // Only pure user functions are visible inside the braces, so the result depends on the row alone.
    const inner = pureOnly(env);
    const value = this.computeAggregate(node, row, inner, cache);
    cache.set(row, value);
    return value;
  }

  private body(node: AggNode, row: string, env: Env | null): ExprValue {
    let cache = this.bodyValues.get(node);
    if (!cache) this.bodyValues.set(node, (cache = new Map()));
    if (cache.has(row)) return cache.get(row);
    const value = this.eval(node.body, row, env);
    cache.set(row, value);
    return value;
  }

  private computeAggregate(node: AggNode, row: string, env: Env | null, cache: Map<string, ExprValue>): ExprValue {
    const mods = node.mods;
    if (node.name === 'PARENT') {
      const target = this.ancestorForLevel(row, modNumber(mods['level']) ?? -1);
      return target === undefined ? undefined : this.body(node, target, env);
    }

    const scope: Scope = mods['ancestors']
      ? 'ancestors'
      : mods['preceding']
        ? 'preceding'
        : mods['children']
          ? 'children'
          : mods['leaves']
            ? 'leaves'
            : mods['subtree'] || node.name !== 'JOIN'
              ? 'subtree'
              : 'ancestors';
    const strict = mods['strict'] === true;
    const dedupe = DEDUPED.has(node.name) && !mods['all'];

    if (TALLIED.has(node.name)) {
      if (scope === 'preceding' && row !== ROOT && this.indexOfRow(row) !== undefined) {
        this.fillRunningTotals(node, env, dedupe, strict, cache);
        if (cache.has(row)) return cache.get(row);
      }
      if ((scope === 'subtree' || scope === 'leaves') && !(dedupe && this.hasDuplicates(row))) {
        const leavesOnly = scope === 'leaves';
        if (!strict) return this.finishTally(node, this.subtreeTally(node, row, env, leavesOnly));
        const tally = newTally();
        for (const child of this.children(row)) {
          merge(tally, this.subtreeTally(node, child, env, leavesOnly), directionOf(node));
        }
        return this.finishTally(node, tally);
      }
    }

    let rows = this.rowsInScope(row, scope, strict, mods);
    if (dedupe) {
      const seen = new Set<string>();
      rows = rows.filter((r) => {
        const item = this.item(r);
        if (seen.has(item)) return false;
        seen.add(item);
        return true;
      });
    }
    const values: ExprValue[] = [];
    for (const r of rows) {
      const v = this.body(node, r, env);
      if (isError(v)) return v;
      values.push(v);
    }
    return this.finish(node, values);
  }

  /** The row PARENT{} reads from: negative levels count up from the row, positive ones down from the top. */
  private ancestorForLevel(row: string, level: number): string | undefined {
    if (row === ROOT) return undefined;
    if (level === 0) return ROOT;
    let steps = level < 0 ? -level : this.depth(row) - level;
    if (steps < 0) return undefined;
    let target: string | null = row;
    while (steps > 0 && target !== null) {
      target = this.parent(target);
      steps--;
    }
    return target ?? undefined;
  }

  private rowsInScope(row: string, scope: Scope, strict: boolean, mods: Record<string, ModValue>): string[] {
    switch (scope) {
      case 'children':
        return [...this.children(row)];
      case 'ancestors': {
        const from = modNumber(mods['fromlevel']);
        const to = modNumber(mods['tolevel']);
        const path: string[] = [];
        for (let a: string | null = strict ? this.parent(row) : row; a !== null; a = this.parent(a)) {
          const d = this.depth(a);
          if ((from === undefined || d >= from) && (to === undefined || d <= to)) path.push(a);
        }
        return path.reverse();
      }
      case 'preceding': {
        const index = this.indexOfRow(row);
        if (index === undefined) return strict ? [] : [row];
        const all = this.host.allRows();
        const levels = parseLevels(mods['levels']);
        const baseLevel = modNumber(mods['baselevel']);
        const base = baseLevel === undefined ? undefined : this.baseOf(row, baseLevel);
        const out: string[] = [];
        for (let i = 0; i <= index; i++) {
          const r = all[i]!;
          if (r === row && strict) continue;
          if (levels && !levels.has(this.depth(r))) continue;
          if (baseLevel !== undefined && this.baseOf(r, baseLevel) !== base) continue;
          out.push(r);
        }
        return out;
      }
      case 'leaves':
      case 'subtree': {
        const out: string[] = [];
        const stack: string[] = [row];
        while (stack.length > 0) {
          const r = stack.pop()!;
          const kids = this.children(r);
          const wanted = scope === 'subtree' || kids.length === 0;
          // The virtual root is not a row: it only gathers the top-level rows.
          if (wanted && r !== ROOT && !(strict && r === row)) out.push(r);
          for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]!);
        }
        return out;
      }
    }
  }

  /** The ancestor (or the row itself) at `level`; rows above that level each form their own group. */
  private baseOf(row: string, level: number): string {
    let r = row;
    for (let d = this.depth(r); d > level; d--) {
      const p = this.parent(r);
      if (p === null) break;
      r = p;
    }
    return r;
  }

  /** Tally over a row and its descendants, built bottom-up without recursion so deep forests are safe. */
  private subtreeTally(node: AggNode, row: string, env: Env | null, leavesOnly: boolean): Tally {
    let cache = this.tallies.get(node);
    if (!cache) this.tallies.set(node, (cache = new Map()));
    const done = cache.get(row);
    if (done) return done;
    const stack: string[] = [row];
    while (stack.length > 0) {
      const r = stack[stack.length - 1]!;
      const kids = this.children(r);
      let pending = false;
      for (const kid of kids) {
        if (!cache.has(kid)) {
          stack.push(kid);
          pending = true;
        }
      }
      if (pending) continue;
      stack.pop();
      if (cache.has(r)) continue;
      const tally = newTally();
      if (r !== ROOT && (!leavesOnly || kids.length === 0)) this.add(node, tally, this.body(node, r, env));
      for (const kid of kids) merge(tally, cache.get(kid)!, directionOf(node));
      cache.set(r, tally);
    }
    return cache.get(row)!;
  }

  /** Computes `#preceding` for every row in one pass and stores the results. */
  private fillRunningTotals(
    node: AggNode,
    env: Env | null,
    dedupe: boolean,
    strict: boolean,
    cache: Map<string, ExprValue>,
  ): void {
    const levels = parseLevels(node.mods['levels']);
    const baseLevel = modNumber(node.mods['baselevel']);
    let tally = newTally();
    let seen = dedupe ? new Set<string>() : null;
    let base: string | undefined;
    const path: string[] = [];
    for (const r of this.host.allRows()) {
      const d = this.depth(r);
      path[d] = r;
      if (baseLevel !== undefined) {
        const key = d >= baseLevel ? (path[baseLevel] ?? r) : r;
        if (key !== base) {
          base = key;
          tally = newTally();
          if (seen) seen = new Set();
        }
      }
      const before = strict ? { ...tally } : undefined;
      const item = this.item(r);
      if ((!levels || levels.has(d)) && !(seen && seen.has(item))) {
        this.add(node, tally, this.body(node, r, env));
        seen?.add(item);
      }
      cache.set(r, this.finishTally(node, before ?? tally));
    }
  }

  private add(node: AggNode, tally: Tally, value: ExprValue): void {
    if (value === undefined || tally.error) return;
    if (isError(value)) {
      tally.error = value;
      return;
    }
    if (node.name === 'COUNT') {
      if (!node.mods['truthy'] || isTruthy(value)) tally.count++;
      return;
    }
    const parts = Array.isArray(value) ? value : [value];
    for (const part of parts) {
      if (part === undefined) continue;
      if (node.name === 'MIN' || node.name === 'MAX') {
        if (tally.best === undefined || compareValues(part, tally.best) * directionOf(node) < 0) tally.best = part;
        tally.count++;
        continue;
      }
      const n = arithmetic(part);
      if (typeof n !== 'number') {
        tally.error = n;
        return;
      }
      tally.sum += n;
      tally.count++;
    }
  }

  private finishTally(node: AggNode, tally: Tally): ExprValue {
    if (tally.error) return tally.error;
    switch (node.name) {
      case 'COUNT':
        return tally.count;
      case 'SUM':
        return tally.count > 0 ? tally.sum : undefined;
      case 'AVG':
        return tally.count > 0 ? tally.sum / tally.count : undefined;
      default:
        return tally.best;
    }
  }

  /** Result of an aggregate from the body values of its rows, in row order. */
  private finish(node: AggNode, values: ExprValue[]): ExprValue {
    const mods = node.mods;
    if (TALLIED.has(node.name)) {
      const tally = newTally();
      for (const v of values) this.add(node, tally, v);
      return this.finishTally(node, tally);
    }
    let flat: ExprValue[] = [];
    for (const v of values) {
      if (v === undefined) continue;
      if (Array.isArray(v) && (node.name !== 'ARRAY' || mods['flatten'])) flat.push(...v.filter((x) => x !== undefined));
      else flat.push(v);
    }
    if (mods['reverse']) flat.reverse();
    switch (node.name) {
      case 'ARRAY':
        return mods['distinct'] ? distinct(flat) : flat;
      case 'VALUES':
        return distinct(flat);
      case 'JOIN': {
        if (mods['distinct']) flat = distinct(flat);
        const separator = mods['separator'];
        const texts = flat.map(toText).filter((t) => t !== '');
        return texts.join(separator === undefined || separator === true ? ', ' : String(separator));
      }
      default: {
        const numbers: number[] = [];
        for (const v of flat) {
          const n = arithmetic(v);
          if (typeof n !== 'number') return n;
          numbers.push(n);
        }
        if (node.name === 'MEDIAN') return percentileOf(numbers, 0.5);
        if (node.name === 'QUARTILE1') return percentileOf(numbers, 0.25);
        if (node.name === 'QUARTILE3') return percentileOf(numbers, 0.75);
        const p = modNumber(mods['p']);
        if (p === undefined) return err('PERCENTILE needs #p, e.g. PERCENTILE#p=0.9 { ... }');
        return percentileOf(numbers, p > 1 ? p / 100 : p);
      }
    }
  }
}

function lookup(env: Env | null, name: string): ExprValue {
  for (let e = env; e !== null; e = e.next) if (e.name === name) return e.value;
  return undefined;
}

function bindParams(params: readonly string[], args: ExprValue[], env: Env | null): Env | null {
  let out = env;
  for (let i = 0; i < params.length; i++) out = { name: params[i]!, value: args[i], pure: false, next: out };
  return out;
}

function pureOnly(env: Env | null): Env | null {
  let needsFilter = false;
  for (let e = env; e !== null; e = e.next) {
    if (!e.pure) {
      needsFilter = true;
      break;
    }
  }
  if (!needsFilter) return env;
  const kept: Env[] = [];
  for (let e = env; e !== null; e = e.next) if (e.pure) kept.push(e);
  let out: Env | null = null;
  for (let i = kept.length - 1; i >= 0; i--) out = { ...kept[i]!, next: out };
  return out;
}

/** Folds one tally into another. `direction` is 1 when `best` tracks a minimum, -1 for a maximum. */
function merge(into: Tally, from: Tally, direction: number): void {
  if (into.error) return;
  if (from.error) {
    into.error = from.error;
    return;
  }
  into.sum += from.sum;
  into.count += from.count;
  if (from.best !== undefined && (into.best === undefined || compareValues(from.best, into.best) * direction < 0)) {
    into.best = from.best;
  }
}

function directionOf(node: AggNode): number {
  return node.name === 'MAX' ? -1 : 1;
}

function distinct(values: ExprValue[]): ExprValue[] {
  const seen = new Set<string>();
  const out: ExprValue[] = [];
  for (const v of values) {
    const key = valueKey(v);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(v);
  }
  return out;
}

function parseLevels(value: ModValue | undefined): Set<number> | null {
  if (value === undefined || value === true) return null;
  const levels = String(value)
    .split(/[\s,;]+/)
    .map(Number)
    .filter((n) => Number.isFinite(n) && n > 0);
  return levels.length ? new Set(levels) : null;
}

