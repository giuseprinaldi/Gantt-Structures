/**
 * Connects the formula language to a forest: resolves the variables a formula
 * mentions (field names, `level`, `notes`, ...) to values for each row.
 */
import { compile, createEvaluator, isError, parseDateText, toText } from '../expr';
import type { CompiledExpr, ExprHost, ExprItem, ExprValue } from '../expr';
import { makeItemSource } from '../forest/data';
import type { ForestData, ItemSource } from '../forest/data';
import { indexForest } from '../forest/tree';
import type { ForestIndex } from '../forest/tree';
import { collectJql, evaluateSjql, parseSjql } from '../sjql';
import type { FieldDef, FieldKind, ForestRow, IssueType, ItemId, JiraMeta, Status, User } from '../types';
import { isEmptyValue, issueKeyOf, itemLocalId, itemType } from '../values';

export interface FormulaEnv {
  user: User | null;
  now: number;
  /** Issue keys matching each JQL fragment used in formulas. A fragment not listed matches nothing. */
  jqlMatches?: Map<string, Set<string>>;
  notes?: Record<ItemId, string>;
  /** Extra variables by normalized name (Gantt dates and the like), taking precedence over fields. */
  extra?: Record<string, (rowId: string, item: ItemId) => ExprValue>;
}

/** Variable names are matched ignoring case, spaces and underscores. */
export function normalizeName(name: string): string {
  return name.toLowerCase().replace(/[\s_]+/g, '');
}

const ALIASES: Record<string, string> = {
  type: 'issuetype',
  due: 'duedate',
  resolved: 'resolutiondate',
  fixversion: 'fixVersions',
  fixversions: 'fixVersions',
  affectsversions: 'versions',
  affectedversions: 'versions',
  component: 'components',
  label: 'labels',
  parenttask: 'parent',
  originalestimate: 'timeoriginalestimate',
  remainingestimate: 'timeestimate',
  links: 'issuelinks',
};

/** Maps each name a formula may use to the field it means. */
export function fieldNameMap(meta: Pick<JiraMeta, 'fields' | 'wellKnown'>): Map<string, FieldDef> {
  const byId = new Map(meta.fields.map((f) => [f.id, f]));
  const map = new Map<string, FieldDef>();
  const put = (name: string, def: FieldDef | undefined) => {
    const n = normalizeName(name);
    if (def && n && !map.has(n)) map.set(n, def);
  };
  for (const [alias, id] of Object.entries(ALIASES)) put(alias, byId.get(id));
  put('storypoints', byId.get(meta.wellKnown.storyPoints ?? ''));
  put('startdate', byId.get(meta.wellKnown.startDate ?? ''));
  put('sprint', byId.get(meta.wellKnown.sprint ?? ''));
  for (const def of meta.fields) {
    put(def.id, def);
    put(def.name, def);
    for (const jql of def.jqlNames) if (!jql.startsWith('cf[')) put(jql, def);
  }
  return map;
}

const dateMs = (v: unknown): number | undefined => (typeof v === 'string' && v ? parseDateText(v) : undefined);

/** Converts a normalized field value into the formula language's value model. */
export function toExprValue(value: unknown, kind: FieldKind | undefined): ExprValue {
  if (isEmptyValue(value)) return undefined;
  if (Array.isArray(value)) return value.map((v) => toExprValue(v, kind));
  switch (kind) {
    case 'date':
    case 'datetime':
      return dateMs(value);
    case 'duration':
      return typeof value === 'number' ? value * 1000 : undefined;
    case 'number':
      return typeof value === 'number' ? value : Number(value);
    case 'string':
    case 'text':
    case 'label':
      return String(value);
  }
  if (typeof value !== 'object') return typeof value === 'number' ? value : String(value);
  const o = value as Record<string, unknown>;
  switch (kind) {
    case 'user':
      return { id: o.id, name: o.name, displayName: o.name, emailAddress: o.email, email: o.email, isActive: o.active === false ? 0 : 1 } as ExprItem;
    case 'version':
      return { id: o.id, name: o.name, releaseDate: dateMs(o.releaseDate), startDate: dateMs(o.startDate), isReleased: o.released ? 1 : 0 } as ExprItem;
    case 'sprint':
      return { id: o.id, name: o.name, state: o.state, startDate: dateMs(o.startDate), endDate: dateMs(o.endDate) } as ExprItem;
    case 'priority':
      return { id: o.id, name: o.name, sequence: o.rank } as ExprItem;
    case 'links':
      return { id: o.id, key: o.key, typeId: o.typeId, direction: o.direction } as ExprItem;
    default:
      return { ...o } as ExprItem;
  }
}

const CATEGORY_NAMES: Record<string, string> = { new: 'To Do', indeterminate: 'In Progress', done: 'Done' };

export function makeExprHost(index: ForestIndex, src: ItemSource, meta: JiraMeta, env: FormulaEnv): ExprHost {
  const names = fieldNameMap(meta);
  const depths = new Map(index.rows.map((r) => [r.id, r.depth + 1]));
  const order = index.rows.map((r) => r.id);
  const sjqlCache = new Map<string, Set<string>>();
  const user: ExprItem | undefined = env.user
    ? { id: env.user.id, name: env.user.name, displayName: env.user.name, emailAddress: env.user.email }
    : undefined;
  const itemOf = (rowId: string): ItemId => index.byId.get(rowId)?.item ?? '';
  const matchesJql = (rowId: string, jql: string): boolean => {
    const key = issueKeyOf(itemOf(rowId));
    return key !== null && (env.jqlMatches?.get(jql.trim())?.has(key) ?? false);
  };

  const variable = (rowId: string, name: string): ExprValue => {
    const item = itemOf(rowId);
    const extra = env.extra?.[name];
    if (extra) return extra(rowId, item);
    switch (name) {
      case 'key':
        return issueKeyOf(item) ?? undefined;
      case 'this':
      case 'item':
        return { key: issueKeyOf(item) ?? undefined, summary: src.summary(item), itemType: itemType(item), id: itemLocalId(item) } as ExprItem;
      case 'itemid':
        return itemLocalId(item);
      case 'itemtype':
        return itemType(item);
      case 'level':
      case 'depth':
        return depths.get(rowId);
      case 'notes':
        return env.notes?.[item] || undefined;
      case 'statuscategory': {
        const status = src.fieldValue(item, 'status') as Status | null;
        return status ? CATEGORY_NAMES[status.category] : undefined;
      }
      case 'done': {
        const status = src.fieldValue(item, 'status') as Status | null;
        return status?.category === 'done' || !isEmptyValue(src.fieldValue(item, 'resolution')) ? 1 : 0;
      }
      case 'epic': {
        const parent = src.fieldValue(item, 'parent') as { key: string } | null;
        const parentIssue = parent ? src.issue(`issue/${parent.key}`) : undefined;
        const isEpic = parentIssue ? (parentIssue.fields.issuetype as IssueType).level >= 1 : false;
        return parent && isEpic ? ({ key: parent.key, summary: parentIssue?.fields.summary } as ExprItem) : undefined;
      }
    }
    const def = names.get(name);
    if (!def) return undefined;
    const value = toExprValue(src.fieldValue(item, def.id), def.kind);
    // `parent.summary` and the like, when the parent happens to be loaded.
    if (def.kind === 'parent' && value && typeof value === 'object' && !Array.isArray(value)) {
      const key = String((value as ExprItem).key ?? '');
      return { ...(value as ExprItem), summary: src.issue(`issue/${key}`)?.fields.summary } as ExprItem;
    }
    return value;
  };

  return {
    variable,
    parentOf: (rowId) => index.parent.get(rowId) ?? null,
    childrenOf: (rowId) => index.children.get(rowId) ?? [],
    itemOf,
    depthOf: (rowId) => depths.get(rowId) ?? 1,
    allRows: () => order,
    matchesJql,
    matchesSjql: (rowId, sjql) => {
      let matched = sjqlCache.get(sjql);
      if (!matched) {
        try {
          matched = evaluateSjql(parseSjql(sjql), { index, matchesJql, nameOf: (id) => src.summary(itemOf(id)) });
        } catch {
          matched = new Set();
        }
        sjqlCache.set(sjql, matched);
      }
      return matched.has(rowId);
    },
    now: () => env.now,
    currentUser: () => user,
  };
}

/** JQL fragments a formula needs matched before it can be evaluated (including those inside SJQL{}). */
export function formulaJql(compiled: CompiledExpr): string[] {
  const out = new Set(compiled.jql.map((j) => j.trim()));
  for (const sjql of compiled.sjql) {
    try {
      for (const jql of collectJql(parseSjql(sjql))) out.add(jql);
    } catch {
      // A bad S-JQL fragment simply matches nothing.
    }
  }
  return [...out];
}

/** Evaluates a formula for every row and returns sort keys; used by the sort-by-formula generator. */
export function formulaSortKeys(
  formula: string,
  rows: readonly ForestRow[],
  data: ForestData,
  meta: JiraMeta,
  env: FormulaEnv,
): { keys: Map<string, number | string | undefined>; error?: string } {
  const keys = new Map<string, number | string | undefined>();
  const compiled = compile(formula);
  if (compiled.error) return { keys, error: compiled.error.message };
  const evaluator = createEvaluator(compiled, makeExprHost(indexForest(rows), makeItemSource(data, meta), meta, env));
  for (const row of rows) {
    const v = evaluator.valueOf(row.id);
    if (v === undefined || isError(v)) keys.set(row.id, undefined);
    else if (typeof v === 'number') keys.set(row.id, v);
    else keys.set(row.id, toText(v).toLowerCase() || undefined);
  }
  return { keys };
}
