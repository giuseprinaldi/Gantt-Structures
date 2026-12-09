/**
 * Turns the forest from the server into what is shown: applies the viewer's own
 * transformations and search, adds automation rows when they are being edited,
 * then computes Gantt data and column values. Split into stages so that cheap
 * interactions (collapsing a row) do not redo expensive work (formulas).
 */
import { computeColumn, computeProgress } from '../shared/columns/compute';
import type { Cell, ColumnContext } from '../shared/columns/compute';
import { formulaJql } from '../shared/columns/formula';
import type { FormulaEnv } from '../shared/columns/formula';
import { compile } from '../shared/expr';
import { makeItemSource } from '../shared/forest/data';
import type { ForestData, ItemSource } from '../shared/forest/data';
import { filterTree, groupTree, sortTree, textMatches } from '../shared/forest/ops';
import type { Grouper } from '../shared/forest/ops';
import { buildTree, findNode, flattenTree, indexForest } from '../shared/forest/tree';
import type { ForestIndex, TreeNode } from '../shared/forest/tree';
import { buildGanttModel } from '../shared/gantt/model';
import type { GanttModel } from '../shared/gantt/model';
import { collectJql, evaluateSjql, parseSjql } from '../shared/sjql';
import type { ColumnSpec, ForestPayload, ForestRow, GroupInfo, JiraMeta, TransformSpec, User } from '../shared/types';
import { issueKeyOf, itemType, sortKey } from '../shared/values';

export type SearchMode = 'text' | 'jql' | 'sjql';

export interface SearchState {
  mode: SearchMode;
  text: string;
  /** When true, rows that do not match are hidden rather than dimmed. */
  filter: boolean;
}

export interface ForestStageInput {
  payload: ForestPayload;
  meta: JiraMeta;
  user: User;
  transforms: TransformSpec[];
  search: SearchState | null;
  matchSets: Map<string, Set<string>>;
  automationMode: boolean;
  columns: ColumnSpec[];
  now: number;
}

export interface ForestStage {
  rows: ForestRow[];
  index: ForestIndex;
  data: ForestData;
  src: ItemSource;
  /** Rows kept only as ancestors of rows that passed a filter. */
  contextOnly: Set<string>;
  /** Rows that do not match the search (when searching without filtering); null when not searching. */
  dimmed: Set<string> | null;
  /** How many rows match the search. */
  matchCount: number | null;
  /** True while a group or sort transformation is on, when rows cannot be rearranged. */
  rearranged: boolean;
  problems: string[];
}

/** Every JQL fragment the current view needs matched against the forest's issues. */
export function neededJql(input: Pick<ForestStageInput, 'transforms' | 'search' | 'columns'>): string[] {
  const out = new Set<string>();
  const addSjql = (text: string) => {
    try {
      for (const jql of collectJql(parseSjql(text))) out.add(jql);
    } catch {
      // Reported when the query is evaluated.
    }
  };
  for (const t of input.transforms) {
    if (t.kind === 'filter-jql') out.add(t.jql.trim());
    if (t.kind === 'filter-sjql') addSjql(t.sjql);
  }
  const s = input.search;
  if (s?.text.trim()) {
    if (s.mode === 'jql') out.add(s.text.trim());
    if (s.mode === 'sjql') addSjql(s.text);
  }
  for (const col of input.columns) {
    if (col.type === 'formula') for (const jql of formulaJql(compile(col.formula))) out.add(jql);
  }
  out.delete('');
  return [...out];
}

function formulaEnv(input: Pick<ForestStageInput, 'user' | 'now' | 'matchSets' | 'payload'>): FormulaEnv {
  return { user: input.user, now: input.now, jqlMatches: input.matchSets, notes: input.payload.structure.notes };
}

export function forestStage(input: ForestStageInput): ForestStage {
  const { payload, meta, matchSets } = input;
  const groups: Record<string, GroupInfo> = { ...payload.groups };
  const data: ForestData = { issues: payload.issues, items: payload.structure.items, groups };
  const src = makeItemSource(data, meta);
  const problems: string[] = [];
  const contextOnly = new Set<string>();
  let roots = buildTree(payload.rows);
  let rearranged = false;

  const jqlVerdict = (jql: string) => {
    const set = matchSets.get(jql.trim());
    return set ? (node: TreeNode) => set.has(issueKeyOf(node.item) ?? '') : null;
  };
  const textTest = (text: string) => (node: TreeNode) =>
    textMatches(`${issueKeyOf(node.item) ?? ''} ${src.summary(node.item)}`, text);
  const sjqlTest = (text: string, nodes: TreeNode[]): ((node: TreeNode) => boolean) | null => {
    try {
      const query = parseSjql(text);
      for (const jql of collectJql(query)) if (!matchSets.has(jql)) return null;
      const index = indexForest(flattenTree(nodes));
      const matched = evaluateSjql(query, {
        index,
        matchesJql: (rowId, jql) => matchSets.get(jql)?.has(issueKeyOf(index.byId.get(rowId)!.item) ?? '') ?? false,
        nameOf: (rowId) => src.summary(index.byId.get(rowId)!.item),
      });
      return (node) => matched.has(node.id);
    } catch (err) {
      problems.push(`Position query: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  };
  const applyFilter = (test: ((node: TreeNode) => boolean) | null) => {
    if (!test) return;
    const result = filterTree(roots, (node) => (test(node) ? 'match' : 'reject'));
    roots = result.roots;
    for (const id of result.contextOnly) contextOnly.add(id);
  };
  const testFor = (mode: SearchMode, text: string) =>
    mode === 'text' ? textTest(text) : mode === 'jql' ? jqlVerdict(text) : sjqlTest(text, roots);

  const search = input.search?.text.trim() ? input.search : null;
  if (search?.filter) applyFilter(testFor(search.mode, search.text));

  const groupers: Grouper[] = [];
  const sorts: Extract<TransformSpec, { kind: 'sort-field' | 'sort-column' }>[] = [];
  for (const t of input.transforms) {
    switch (t.kind) {
      case 'filter-jql':
        applyFilter(jqlVerdict(t.jql));
        break;
      case 'filter-text':
        applyFilter(textTest(t.text));
        break;
      case 'filter-sjql':
        applyFilter(sjqlTest(t.sjql, roots));
        break;
      case 'group-field':
        if (!groupers.some((g) => g.fieldId === t.fieldId)) groupers.push({ id: `view-${t.fieldId}`, fieldId: t.fieldId });
        break;
      default:
        sorts.push(t);
    }
  }
  if (groupers.length) {
    roots = groupTree(roots, groupers, 1, src, groups);
    rearranged = true;
  }
  // The last sort chosen is the primary one; earlier ones break ties.
  for (const s of sorts) {
    rearranged = true;
    if (s.kind === 'sort-field') {
      const kind = src.fieldKind(s.fieldId);
      roots = sortTree(roots, (node) => sortKey(src.fieldValue(node.item, s.fieldId), kind), s.descending ?? false);
    } else {
      const spec = input.columns.find((c) => c.id === s.columnId);
      if (!spec) continue;
      const rows = flattenTree(roots);
      const cells = computeColumn(spec, { index: indexForest(rows), src, meta, env: formulaEnv(input) });
      roots = sortTree(roots, (node) => cells.get(node.id)?.sort, s.descending ?? false);
    }
  }

  let dimmed: Set<string> | null = null;
  let matchCount: number | null = null;
  if (search) {
    const test = testFor(search.mode, search.text);
    if (test) {
      dimmed = new Set();
      matchCount = 0;
      const walk = (nodes: TreeNode[]) => {
        for (const node of nodes) {
          if (test(node)) matchCount!++;
          else if (!search.filter) dimmed!.add(node.id);
          walk(node.children);
        }
      };
      walk(roots);
      if (search.filter) dimmed = null;
    }
  }

  if (input.automationMode) {
    // Show each automation rule as a row at the top of the level it applies to.
    const staticTree = buildTree(payload.structure.rows);
    const place = (nodes: TreeNode[], parentId: string | null) => {
      const gens = nodes.filter((n) => itemType(n.item) === 'generator').map((n): TreeNode => ({ id: n.id, item: n.item, children: [] }));
      if (gens.length) {
        const target = parentId === null ? roots : findNode(roots, parentId)?.children;
        target?.unshift(...gens);
      }
      for (const n of nodes) if (itemType(n.item) !== 'generator') place(n.children, n.id);
    };
    // filterTree and friends return fresh nodes, but an untransformed tree is used as built: copy before mutating.
    roots = structuredClone(roots);
    place(staticTree, null);
  }

  const rows = flattenTree(roots);
  return { rows, index: indexForest(rows), data, src, contextOnly, dimmed, matchCount, rearranged, problems };
}

export interface ValueStage {
  gantt: GanttModel | null;
  /** Progress per row by the Gantt's own progress rule, for filling bars. */
  progress: Map<string, number>;
  cells: Map<string, Map<string, Cell>>;
}

export function valueStage(stage: ForestStage, input: ForestStageInput): ValueStage {
  const config = input.payload.structure.gantt;
  const gantt = config.enabled ? buildGanttModel(stage.index, stage.src, config) : null;
  const ctx: ColumnContext = { index: stage.index, src: stage.src, meta: input.meta, env: formulaEnv(input), gantt };
  const cells = new Map<string, Map<string, Cell>>();
  for (const col of input.columns) cells.set(col.id, computeColumn(col, ctx));
  const progress = gantt ? computeProgress(config.progress, ctx) : new Map<string, number>();
  return { gantt, progress, cells };
}

/** Rows not hidden inside a collapsed parent. */
export function visibleRows(stage: ForestStage, collapsed: Set<string>): ForestRow[] {
  const out: ForestRow[] = [];
  let hideBelow = Infinity;
  for (const row of stage.rows) {
    if (row.depth > hideBelow) continue;
    hideBelow = Infinity;
    out.push(row);
    if (collapsed.has(row.id)) hideBelow = row.depth;
  }
  return out;
}
