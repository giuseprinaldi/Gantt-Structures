/**
 * Computes what each column shows for each row: plain field values, values
 * rolled up the hierarchy, progress, formulas and the rest.
 */
import { formatDate, formatDateTime, formatDuration, fromDay } from '../dates';
import { compile, createEvaluator, isError, toText } from '../expr';
import type { ExprValue } from '../expr';
import type { ItemSource } from '../forest/data';
import type { ForestIndex } from '../forest/tree';
import { MODE_LABELS, predecessorText } from '../gantt/model';
import type { GanttModel } from '../gantt/model';
import type {
  AggregateKind,
  ColumnSpec,
  FieldKind,
  FormulaFormat,
  IssueLink,
  JiraMeta,
  ProgressSpec,
  Status,
} from '../types';
import { formatFieldValue, formatNumber, isEmptyValue, isIssueItem, issueKeyOf, itemType, sortKey, valueLabel } from '../values';
import { makeExprHost } from './formula';
import type { FormulaEnv } from './formula';

export interface Cell {
  /** The underlying value: a normalized field value, a number, or undefined. */
  value: unknown;
  text: string;
  sort: number | string | undefined;
  /** The row's own value, shown beside a rolled-up total when they differ. */
  ownText?: string;
  /** True when the value is computed from other rows and so cannot be edited directly. */
  rolledUp?: boolean;
  /** 0..100 for progress cells. */
  percent?: number;
  error?: string;
}

export interface ColumnContext {
  index: ForestIndex;
  src: ItemSource;
  meta: JiraMeta;
  env: FormulaEnv;
  gantt?: GanttModel | null;
}

const EMPTY: Cell = { value: undefined, text: '', sort: undefined };

export function columnTitle(spec: ColumnSpec, meta: Pick<JiraMeta, 'fields'>): string {
  if (spec.name) return spec.name;
  switch (spec.type) {
    case 'summary':
      return 'Summary';
    case 'key':
      return 'Key';
    case 'field': {
      const name = meta.fields.find((f) => f.id === spec.fieldId)?.name ?? spec.fieldId;
      return spec.aggregate ? `${AGGREGATE_SYMBOL[spec.aggregate]} ${name}` : name;
    }
    case 'progress':
      return 'Progress';
    case 'formula':
      return 'Formula';
    case 'notes':
      return 'Notes';
    case 'index':
      return '#';
    case 'count':
      return spec.leavesOnly ? 'Leaves' : 'Sub-items';
    case 'links':
      return 'Links';
    case 'gantt':
      return GANTT_TITLES[spec.attr];
  }
}

export const AGGREGATE_SYMBOL: Record<AggregateKind, string> = { sum: 'Σ', min: 'Min', max: 'Max', avg: 'Avg', count: 'Count' };

const GANTT_TITLES: Record<Extract<ColumnSpec, { type: 'gantt' }>['attr'], string> = {
  start: 'Start',
  end: 'Finish',
  duration: 'Duration',
  mode: 'Scheduling',
  baselineStart: 'Baseline start',
  baselineEnd: 'Baseline finish',
  milestone: 'Milestone',
  predecessors: 'Predecessors',
};

/** Computes one column for every row of the forest. */
export function computeColumn(spec: ColumnSpec, ctx: ColumnContext): Map<string, Cell> {
  switch (spec.type) {
    case 'summary':
      return perRow(ctx, (_id, item) => {
        const text = ctx.src.summary(item);
        return { value: text, text, sort: text.toLowerCase() || undefined };
      });
    case 'key':
      return perRow(ctx, (_id, item) => {
        const key = issueKeyOf(item);
        return key ? { value: key, text: key, sort: keySort(key) } : EMPTY;
      });
    case 'field':
      return fieldColumn(spec, ctx);
    case 'progress':
      return progressColumn(spec.progress, ctx);
    case 'formula':
      return formulaColumn(spec, ctx);
    case 'notes':
      return perRow(ctx, (_id, item) => {
        const text = ctx.env.notes?.[item] ?? '';
        return text ? { value: text, text, sort: text.toLowerCase() } : EMPTY;
      });
    case 'index':
      return indexColumn(ctx);
    case 'count':
      return countColumn(spec.leavesOnly ?? false, ctx);
    case 'links':
      return perRow(ctx, (_id, item) => {
        const links = ((ctx.src.fieldValue(item, 'issuelinks') as IssueLink[] | null) ?? []).filter(
          (l) => !spec.linkTypeId || l.typeId === spec.linkTypeId,
        );
        if (!links.length) return EMPTY;
        const text = links
          .map((l) => {
            const type = ctx.meta.linkTypes.find((t) => t.id === l.typeId);
            return `${l.direction === 'outward' ? type?.outward ?? '' : type?.inward ?? ''} ${l.key}`.trim();
          })
          .join(', ');
        return { value: links, text, sort: text };
      });
    case 'gantt':
      return ganttColumn(spec.attr, ctx);
  }
}

function perRow(ctx: ColumnContext, cell: (rowId: string, item: string) => Cell): Map<string, Cell> {
  const out = new Map<string, Cell>();
  for (const row of ctx.index.rows) out.set(row.id, cell(row.id, row.item));
  return out;
}

/** Sorts PROJ-2 before PROJ-10. */
function keySort(key: string): string {
  const dash = key.lastIndexOf('-');
  return `${key.slice(0, dash)}-${key.slice(dash + 1).padStart(8, '0')}`;
}

// ---------------------------------------------------------------------------
// Field columns and roll-ups
// ---------------------------------------------------------------------------

function numeric(value: unknown, kind: FieldKind | undefined): number | undefined {
  if (isEmptyValue(value)) return undefined;
  if (typeof value === 'number') return value;
  if ((kind === 'date' || kind === 'datetime') && typeof value === 'string') {
    const ms = Date.parse(value);
    return Number.isNaN(ms) ? undefined : ms;
  }
  return undefined;
}

function formatAggregate(n: number, kind: FieldKind | undefined, aggregate: AggregateKind): string {
  if (aggregate === 'count') return String(n);
  if (kind === 'duration') return formatDuration(n);
  if (kind === 'date') return formatDate(new Date(n).toISOString().slice(0, 10));
  if (kind === 'datetime') return formatDateTime(new Date(n).toISOString());
  return formatNumber(n);
}

/**
 * Rolls a numeric value up the tree. Every row's result covers itself and all
 * its descendants. With `distinct`, an item appearing several times beneath a
 * row is counted once.
 */
export function rollUp(
  index: ForestIndex,
  own: (rowId: string) => number | undefined,
  aggregate: AggregateKind,
  distinct: boolean,
): Map<string, number | undefined> {
  const out = new Map<string, number | undefined>();
  if (distinct) {
    // Collect distinct items per subtree. Simple and correct; structures are a few thousand rows at most.
    const collect = (rowId: string, seen: Map<string, number>): void => {
      const v = own(rowId);
      const item = index.byId.get(rowId)!.item;
      if (v !== undefined && !seen.has(item)) seen.set(item, v);
      for (const child of index.children.get(rowId) ?? []) collect(child, seen);
    };
    for (const row of index.rows) {
      const seen = new Map<string, number>();
      collect(row.id, seen);
      out.set(row.id, combine([...seen.values()], aggregate));
    }
    return out;
  }
  // Children come after their parent in display order, so walking backwards sees children first.
  const acc = new Map<string, { sum: number; min: number; max: number; n: number }>();
  for (let i = index.rows.length - 1; i >= 0; i--) {
    const row = index.rows[i]!;
    const a = { sum: 0, min: Infinity, max: -Infinity, n: 0 };
    const v = own(row.id);
    if (v !== undefined) {
      a.sum = v;
      a.min = v;
      a.max = v;
      a.n = 1;
    }
    for (const child of index.children.get(row.id) ?? []) {
      const c = acc.get(child)!;
      a.sum += c.sum;
      a.min = Math.min(a.min, c.min);
      a.max = Math.max(a.max, c.max);
      a.n += c.n;
    }
    acc.set(row.id, a);
    out.set(
      row.id,
      aggregate === 'count' ? a.n : a.n === 0 ? undefined : aggregate === 'sum' ? a.sum : aggregate === 'min' ? a.min : aggregate === 'max' ? a.max : a.sum / a.n,
    );
  }
  return out;
}

function combine(values: number[], aggregate: AggregateKind): number | undefined {
  if (aggregate === 'count') return values.length;
  if (!values.length) return undefined;
  switch (aggregate) {
    case 'sum':
      return values.reduce((a, b) => a + b, 0);
    case 'min':
      return Math.min(...values);
    case 'max':
      return Math.max(...values);
    case 'avg':
      return values.reduce((a, b) => a + b, 0) / values.length;
  }
}

function fieldColumn(spec: Extract<ColumnSpec, { type: 'field' }>, ctx: ColumnContext): Map<string, Cell> {
  const kind = ctx.src.fieldKind(spec.fieldId);
  const plain = (item: string): Cell => {
    const value = ctx.src.fieldValue(item, spec.fieldId);
    if (isEmptyValue(value)) return EMPTY;
    return { value, text: formatFieldValue(value, kind), sort: sortKey(value, kind) };
  };
  if (!spec.aggregate) {
    return perRow(ctx, (_id, item) => (itemType(item) === 'group' ? EMPTY : plain(item)));
  }
  const aggregate = spec.aggregate;
  const own = (rowId: string) => {
    const item = ctx.index.byId.get(rowId)!.item;
    return itemType(item) === 'group' ? undefined : numeric(ctx.src.fieldValue(item, spec.fieldId), kind);
  };
  const totals = rollUp(ctx.index, own, aggregate, spec.excludeDuplicates ?? false);
  return perRow(ctx, (rowId) => {
    const total = totals.get(rowId);
    if (total === undefined) return EMPTY;
    const hasChildren = (ctx.index.children.get(rowId) ?? []).length > 0;
    const mine = own(rowId);
    const cell: Cell = { value: total, text: formatAggregate(total, kind, aggregate), sort: total, rolledUp: hasChildren };
    if (hasChildren && mine !== undefined && mine !== total && aggregate !== 'count') {
      cell.ownText = formatAggregate(mine, kind, aggregate);
    }
    return cell;
  });
}

// ---------------------------------------------------------------------------
// Progress
// ---------------------------------------------------------------------------

/** Progress (0..100) for every row, rolled up the hierarchy. Rows with nothing to measure are absent. */
export function computeProgress(spec: ProgressSpec, ctx: Pick<ColumnContext, 'index' | 'src'>): Map<string, number> {
  const { index, src } = ctx;
  const out = new Map<string, number>();
  const statusPercent = { new: 0, indeterminate: 50, done: 100, ...(spec.statusPercent ?? {}) };
  const num = (item: string, fieldId: string | undefined): number | undefined => {
    const v = fieldId ? src.fieldValue(item, fieldId) : undefined;
    return typeof v === 'number' ? v : undefined;
  };
  const resolved = (item: string) => !isEmptyValue(src.fieldValue(item, 'resolution'));
  const measurable = (item: string) => {
    const type = itemType(item);
    return type === 'issue' || type === 'task';
  };

  /** A row's progress taken on its own, ignoring children. */
  const ownProgress = (item: string): number | undefined => {
    if (!measurable(item)) return undefined;
    if (spec.applyResolution !== false && resolved(item)) return 100;
    switch (spec.basedOn) {
      case 'resolution':
        return resolved(item) ? 100 : 0;
      case 'status': {
        const status = src.fieldValue(item, 'status') as Status | null;
        return status ? statusPercent[status.category] : undefined;
      }
      case 'field': {
        const v = num(item, spec.fieldId);
        return v === undefined ? undefined : Math.max(0, Math.min(100, v));
      }
      case 'time': {
        const spent = num(item, 'timespent') ?? 0;
        const remaining = num(item, 'timeestimate') ?? 0;
        return spent + remaining > 0 ? (spent / (spent + remaining)) * 100 : undefined;
      }
    }
  };
  const ownWeight = (item: string): number | undefined => {
    if (spec.weight === 'field') return num(item, spec.weightFieldId);
    if (spec.weight === 'time') {
      const t = (num(item, 'timespent') ?? 0) + (num(item, 'timeestimate') ?? 0);
      return t > 0 ? t : undefined;
    }
    return 1;
  };

  /** Returns the progress and (accumulated) weight of a subtree. */
  const visit = (rowId: string): { progress: number | undefined; weight: number | undefined } => {
    const item = index.byId.get(rowId)!.item;
    const mine = ownProgress(item);
    const myWeight = measurable(item) ? ownWeight(item) : undefined;
    const kids = (index.children.get(rowId) ?? []).map(visit);
    if (!kids.length) {
      if (mine !== undefined) out.set(rowId, mine);
      return { progress: mine, weight: myWeight };
    }
    const parts = kids.filter((k) => k.progress !== undefined);
    // The parent's own state counts as one more contribution, unless told otherwise.
    if (mine !== undefined && !spec.ignoreParent && spec.basedOn !== 'field') parts.push({ progress: mine, weight: myWeight });
    let progress: number | undefined;
    let weight: number | undefined;
    if (spec.applyResolution !== false && measurable(item) && resolved(item)) progress = 100;
    else if (spec.basedOn === 'field' && mine !== undefined) progress = mine;
    else if (parts.length) {
      if (spec.weight === 'equal') {
        progress = parts.reduce((s, p) => s + p.progress!, 0) / parts.length;
      } else {
        // A contribution with no weight of its own takes the average of the others; zero weight drops it.
        const known = parts.map((p) => p.weight).filter((x): x is number => x !== undefined);
        const mean = known.length ? known.reduce((a, b) => a + b, 0) / known.length : 1;
        let total = 0;
        let done = 0;
        for (const p of parts) {
          const wt = p.weight ?? mean;
          total += wt;
          done += wt * p.progress!;
        }
        progress = total > 0 ? done / total : undefined;
      }
    }
    if (spec.weight === 'equal') weight = 1;
    else {
      const sum = [...kids.map((k) => k.weight), spec.ignoreParent ? undefined : myWeight]
        .filter((x): x is number => x !== undefined)
        .reduce((a, b) => a + b, 0);
      weight = sum > 0 ? sum : undefined;
    }
    if (progress !== undefined) out.set(rowId, progress);
    return { progress, weight };
  };
  for (const top of index.children.get(null) ?? []) visit(top);
  return out;
}

function progressColumn(spec: ProgressSpec, ctx: ColumnContext): Map<string, Cell> {
  const progress = computeProgress(spec, ctx);
  return perRow(ctx, (rowId) => {
    const p = progress.get(rowId);
    if (p === undefined) return EMPTY;
    const rounded = Math.round(p);
    return { value: p, text: `${rounded}%`, sort: p, percent: p, rolledUp: true };
  });
}

// ---------------------------------------------------------------------------
// Formula
// ---------------------------------------------------------------------------

export function formatFormulaValue(v: ExprValue, format: FormulaFormat | undefined, decimals: number | undefined): string {
  if (v === undefined) return '';
  if (typeof v === 'number') {
    switch (format) {
      case 'percent':
        return `${formatNumber(v * 100, decimals ?? 0)}%`;
      case 'date': {
        const d = new Date(v);
        return Number.isNaN(d.getTime()) ? '' : formatDate(localIso(d));
      }
      case 'datetime':
        return Number.isNaN(new Date(v).getTime()) ? '' : formatDateTime(new Date(v).toISOString());
      case 'duration':
        return formatDuration(v / 1000);
      case 'number':
        return formatNumber(v, decimals ?? 2);
      default:
        return formatNumber(v, decimals);
    }
  }
  return toText(v);
}

function localIso(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function formulaColumn(spec: Extract<ColumnSpec, { type: 'formula' }>, ctx: ColumnContext): Map<string, Cell> {
  const compiled = compile(spec.formula);
  if (compiled.error) {
    const error = compiled.error.message;
    return perRow(ctx, () => ({ value: undefined, text: '', sort: undefined, error }));
  }
  const evaluator = createEvaluator(compiled, makeExprHost(ctx.index, ctx.src, ctx.meta, ctx.env));
  const values = new Map<string, ExprValue>();
  for (const row of ctx.index.rows) values.set(row.id, evaluator.valueOf(row.id));
  let totals: Map<string, number | undefined> | null = null;
  if (spec.aggregate) {
    totals = rollUp(ctx.index, (rowId) => {
      const v = values.get(rowId);
      return typeof v === 'number' ? v : undefined;
    }, spec.aggregate, false);
  }
  return perRow(ctx, (rowId) => {
    const raw = values.get(rowId);
    if (isError(raw)) return { value: undefined, text: '', sort: undefined, error: raw.error };
    const v: ExprValue = totals ? totals.get(rowId) : raw;
    if (v === undefined || isError(v)) return EMPTY;
    const text = formatFormulaValue(v, spec.format, spec.decimals);
    return { value: v, text, sort: typeof v === 'number' ? v : text.toLowerCase() || undefined, rolledUp: true };
  });
}

// ---------------------------------------------------------------------------
// Structure-derived columns
// ---------------------------------------------------------------------------

function indexColumn(ctx: ColumnContext): Map<string, Cell> {
  const out = new Map<string, Cell>();
  const walk = (parent: string | null, prefix: string) => {
    (ctx.index.children.get(parent) ?? []).forEach((id, i) => {
      const text = prefix ? `${prefix}.${i + 1}` : String(i + 1);
      out.set(id, { value: text, text, sort: text.split('.').map((p) => p.padStart(5, '0')).join('.'), rolledUp: true });
      walk(id, text);
    });
  };
  walk(null, '');
  return out;
}

function countColumn(leavesOnly: boolean, ctx: ColumnContext): Map<string, Cell> {
  const counts = new Map<string, number>();
  for (let i = ctx.index.rows.length - 1; i >= 0; i--) {
    const id = ctx.index.rows[i]!.id;
    let n = 0;
    for (const child of ctx.index.children.get(id) ?? []) {
      const childKids = (ctx.index.children.get(child) ?? []).length;
      n += (leavesOnly && childKids > 0 ? 0 : 1) + counts.get(child)!;
    }
    counts.set(id, n);
  }
  return perRow(ctx, (rowId) => {
    const n = counts.get(rowId) ?? 0;
    return n ? { value: n, text: String(n), sort: n, rolledUp: true } : EMPTY;
  });
}

function ganttColumn(attr: Extract<ColumnSpec, { type: 'gantt' }>['attr'], ctx: ColumnContext): Map<string, Cell> {
  const model = ctx.gantt;
  if (!model) return perRow(ctx, () => EMPTY);
  const date = (day: number | null, rolledUp: boolean): Cell =>
    day === null ? EMPTY : { value: fromDay(day), text: formatDate(fromDay(day)), sort: day, rolledUp };
  return perRow(ctx, (rowId) => {
    const task = model.tasks.get(model.taskOfRow.get(rowId) ?? '');
    if (!task) return EMPTY;
    const computed = task.virtual || task.mode === 'bottomUp';
    switch (attr) {
      case 'start':
        return date(task.start, computed);
      case 'end':
        return date(task.end, computed);
      case 'baselineStart':
        return date(task.baselineStart, true);
      case 'baselineEnd':
        return date(task.baselineEnd, true);
      case 'duration': {
        if (task.start === null || task.end === null) return EMPTY;
        if (task.milestone) return { value: 0, text: '0d', sort: 0, rolledUp: true };
        const days = model.calendar.workingDaysBetween(task.start, task.end);
        return { value: days, text: `${days}d`, sort: days, rolledUp: computed };
      }
      case 'mode':
        return task.virtual ? EMPTY : { value: task.mode, text: MODE_LABELS[task.mode], sort: task.mode };
      case 'milestone':
        return task.milestone ? { value: true, text: 'Milestone', sort: 1 } : EMPTY;
      case 'predecessors': {
        const text = predecessorText(model, task.id);
        return text ? { value: text, text, sort: text, rolledUp: true } : EMPTY;
      }
    }
  });
}

/** Display text of a value for grouping and filter labels. */
export function plainText(value: unknown): string {
  return valueLabel(value);
}

export { isIssueItem };
