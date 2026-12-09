/**
 * Turns a stored structure (manually placed rows plus generators) into the
 * forest people see. Generators run in a fixed order whatever order they are
 * listed in: Insert, Extend, Filter, Group, Sort. A generator affects the rows
 * beneath the row it is placed under (the whole structure when at the top).
 */
import { makeItemSource } from '../../shared/forest/data';
import { filterTree, groupTree, inLevels, sortTree, textMatches } from '../../shared/forest/ops';
import type { Grouper } from '../../shared/forest/ops';
import { buildTree, flattenTree, indexForest, walkTree } from '../../shared/forest/tree';
import type { TreeNode } from '../../shared/forest/tree';
import { formulaSortKeys } from '../../shared/columns/formula';
import { SjqlError, collectJql, evaluateSjql, parseSjql } from '../../shared/sjql';
import type {
  ForestRow,
  GeneratorItem,
  GeneratorSpec,
  GroupInfo,
  Issue,
  IssueLink,
  IssueType,
  ItemId,
  JiraMeta,
  LevelRange,
  StructureDoc,
  User,
} from '../../shared/types';
import { hashId, isIssueItem, issueItem, issueKeyOf, itemLocalId, itemType, sortKey } from '../../shared/values';
import { JiraError } from '../jira/client';
import type { JiraClient, RequestContext } from '../jira/client';

export interface GenerationResult {
  rows: ForestRow[];
  issues: Record<string, Issue>;
  groups: Record<ItemId, GroupInfo>;
  warnings: string[];
}

interface Scope {
  /** The row the generators sit under; the virtual root for top-level generators. */
  parent: TreeNode;
  depth: number;
  generators: GeneratorItem[];
}

/** Extenders stop here unless told otherwise, so a link cycle cannot grow without bound. */
const DEFAULT_EXTEND_LEVELS: LevelRange = { from: 1, to: 10 };
const MAX_DEPTH = 50;

type Spec<K extends GeneratorSpec['kind']> = Extract<GeneratorSpec, { kind: K }>;

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function generateForest(
  doc: StructureDoc,
  jira: JiraClient,
  ctx: RequestContext,
  meta: JiraMeta,
): Promise<GenerationResult> {
  const issues: Record<string, Issue> = {};
  const groups: Record<ItemId, GroupInfo> = {};
  const warnings: string[] = [];
  const remember = (list: Issue[]) => {
    for (const issue of list) issues[issue.key] = issue;
  };
  const src = makeItemSource({ issues, items: doc.items, groups }, meta);

  // -- 1. Static rows; lift generators out into scopes -----------------------
  const root: TreeNode = { id: '', item: '', children: buildTree(doc.rows) };
  const scopes: Scope[] = [];
  const liftGenerators = (parent: TreeNode, depth: number) => {
    const kept: TreeNode[] = [];
    const generators: GeneratorItem[] = [];
    for (const child of parent.children) {
      if (itemType(child.item) === 'generator') {
        const gen = doc.items[itemLocalId(child.item)];
        if (gen?.type === 'generator' && !gen.disabled) generators.push(gen);
      } else {
        kept.push(child);
        liftGenerators(child, depth + 1);
      }
    }
    parent.children = kept;
    if (generators.length) scopes.push({ parent, depth, generators });
  };
  liftGenerators(root, 0);
  scopes.sort((a, b) => a.depth - b.depth);
  const ofKind = <K extends GeneratorSpec['kind']>(scope: Scope, ...kinds: K[]) =>
    scope.generators.filter((g): g is GeneratorItem & { spec: Spec<K> } => (kinds as string[]).includes(g.spec.kind));

  // -- 2. Issues behind manually placed rows ---------------------------------
  const staticKeys: string[] = [];
  walkTree(root.children, (node) => {
    const key = issueKeyOf(node.item);
    if (key) staticKeys.push(key);
  });
  if (staticKeys.length) remember(await jira.getIssues(ctx, staticKeys));
  const dropMissing = (nodes: TreeNode[]): TreeNode[] =>
    nodes.filter((node) => {
      const key = issueKeyOf(node.item);
      if (key && !issues[key]) return false;
      node.children = dropMissing(node.children);
      return true;
    });
  const before = staticKeys.length;
  root.children = dropMissing(root.children);
  let after = 0;
  walkTree(root.children, (node) => {
    if (isIssueItem(node.item)) after++;
  });
  if (after < before) {
    warnings.push(`${before - after} manually placed issue(s) are hidden because they no longer exist or you cannot see them.`);
  }

  // -- 3. Insert -------------------------------------------------------------
  let boards: Awaited<ReturnType<JiraClient['getBoards']>> | null = null;
  for (const scope of scopes) {
    for (const gen of ofKind(scope, 'insert-jql', 'insert-board')) {
      let jql: string;
      if (gen.spec.kind === 'insert-jql') {
        jql = gen.spec.jql;
      } else {
        boards ??= await jira.getBoards(ctx);
        const boardId = gen.spec.boardId;
        const board = boards.find((b) => b.id === boardId);
        if (!board) {
          warnings.push(`Insert from board: board ${boardId} was not found.`);
          continue;
        }
        jql = board.jql;
      }
      const limit = gen.spec.kind === 'insert-jql' ? gen.spec.limit ?? 1000 : 1000;
      try {
        const result = await jira.search(ctx, jql, limit);
        remember(result.issues);
        const present = new Set(scope.parent.children.map((c) => c.item));
        for (const issue of result.issues) {
          const item = issueItem(issue.key);
          if (present.has(item)) continue;
          present.add(item);
          scope.parent.children.push({
            id: hashId(`${scope.parent.id}|${gen.id}|${item}`),
            item,
            origin: { kind: 'insert', gen: gen.id },
            children: [],
          });
        }
        if (result.truncated) warnings.push(`Insert "${jql}" matched more than ${limit} issues; only the first ${limit} are shown.`);
      } catch (err) {
        if (!(err instanceof JiraError)) throw err;
        warnings.push(`Insert "${jql}": ${err.message}`);
      }
    }
  }

  // -- 4. Extend -------------------------------------------------------------
  const childrenByParent = new Map<string, Issue[]>();
  const loadChildren = async (keys: string[]) => {
    const missing = [...new Set(keys)].filter((k) => !childrenByParent.has(k));
    if (!missing.length) return;
    for (const k of missing) childrenByParent.set(k, []);
    const found = await jira.getChildren(ctx, missing);
    remember(found);
    for (const child of found) {
      const parentKey = (child.fields.parent as { key: string } | null)?.key;
      if (parentKey) childrenByParent.get(parentKey)?.push(child);
    }
  };
  const rankField = meta.wellKnown.rank;
  const byRank = (a: Issue, b: Issue) => {
    const ra = rankField ? String(a.fields[rankField] ?? '') : '';
    const rb = rankField ? String(b.fields[rankField] ?? '') : '';
    return ra.localeCompare(rb) || a.key.localeCompare(b.key, undefined, { numeric: true });
  };
  const parentOf = new Map<TreeNode, TreeNode | null>();
  walkTree(root.children, (node, _level, parent) => parentOf.set(node, parent));
  const isOnPath = (node: TreeNode, item: ItemId): boolean => {
    for (let n: TreeNode | null | undefined = node; n; n = parentOf.get(n)) if (n.item === item) return true;
    return false;
  };

  for (const scope of scopes) {
    const extenders = ofKind(scope, 'extend-children', 'extend-links');
    if (!extenders.length) continue;
    const rangeOf = (g: (typeof extenders)[number]) => g.spec.levels ?? DEFAULT_EXTEND_LEVELS;
    const deepest = Math.min(MAX_DEPTH, Math.max(...extenders.map((g) => rangeOf(g).to ?? MAX_DEPTH)));
    let frontier = scope.parent.children;
    for (let level = 1; level <= deepest && frontier.length; level++) {
      const active = extenders.filter((g) => inLevels(level, rangeOf(g)));
      const issueNodes = frontier.filter((n) => isIssueItem(n.item));
      if (active.length && issueNodes.length) {
        const keys = issueNodes.map((n) => issueKeyOf(n.item)!);
        if (active.some((g) => g.spec.kind === 'extend-children')) await loadChildren(keys);
        const linkExtenders = active.filter((g): g is GeneratorItem & { spec: Spec<'extend-links'> } => g.spec.kind === 'extend-links');
        if (linkExtenders.length) {
          const wanted = new Set<string>();
          for (const key of keys) {
            for (const l of (issues[key]?.fields.issuelinks as IssueLink[] | undefined) ?? []) {
              if (!issues[l.key] && linkExtenders.some((g) => linkApplies(g.spec, l))) wanted.add(l.key);
            }
          }
          if (wanted.size) remember(await jira.getIssues(ctx, [...wanted]));
        }
        for (const node of issueNodes) {
          const issue = issues[issueKeyOf(node.item)!];
          if (!issue) continue;
          const type = issue.fields.issuetype as IssueType;
          for (const gen of active) {
            const additions: { key: string; linkId?: string }[] = [];
            if (gen.spec.kind === 'extend-children') {
              const mode = gen.spec.mode;
              const minLevel = mode === 'subtasks' ? -1 : gen.spec.minLevel ?? -1;
              const kids = (childrenByParent.get(issue.key) ?? [])
                .filter((child) => {
                  const childType = child.fields.issuetype as IssueType;
                  const sub = childType.subtask;
                  if (!sub && childType.level < minLevel) return false;
                  return mode === 'all' ? !sub || minLevel < 0 : mode === 'subtasks' ? sub : !sub && type.level >= 1;
                })
                .sort(byRank);
              for (const kid of kids) additions.push({ key: kid.key });
            } else {
              const spec = gen.spec;
              for (const l of (issue.fields.issuelinks as IssueLink[] | undefined) ?? []) {
                if (linkApplies(spec, l) && issues[l.key]) additions.push({ key: l.key, linkId: l.id });
              }
            }
            for (const add of additions) {
              const item = issueItem(add.key);
              if (node.children.some((c) => c.item === item) || isOnPath(node, item)) continue;
              const child: TreeNode = {
                id: hashId(`${node.id}|${gen.id}|${item}`),
                item,
                origin:
                  gen.spec.kind === 'extend-children'
                    ? { kind: 'extend', gen: gen.id, relation: 'parent' }
                    : { kind: 'extend', gen: gen.id, relation: 'link', linkId: add.linkId },
                children: [],
              };
              node.children.push(child);
              parentOf.set(child, node);
            }
          }
        }
      }
      frontier = frontier.flatMap((n) => n.children);
    }
  }

  // -- 5. Filter -------------------------------------------------------------
  const jqlMatches = async (jql: string, nodes: readonly TreeNode[]): Promise<Set<string>> => {
    const keys = new Set<string>();
    walkTree(nodes, (node) => {
      const key = issueKeyOf(node.item);
      if (key) keys.add(key);
    });
    return new Set(keys.size ? await jira.matchKeys(ctx, jql, [...keys]) : []);
  };
  for (const scope of scopes) {
    for (const gen of ofKind(scope, 'filter-jql', 'filter-sjql', 'filter-text', 'filter-duplicates')) {
      const spec = gen.spec;
      try {
        if (spec.kind === 'filter-duplicates') {
          const placedByExtender = new Set<ItemId>();
          walkTree(scope.parent.children, (node) => {
            if (node.origin?.kind === 'extend') placedByExtender.add(node.item);
          });
          scope.parent.children = scope.parent.children.filter(
            (node) => node.origin?.kind === 'extend' || !placedByExtender.has(node.item),
          );
          continue;
        }
        const nonIssue = spec.keepNonIssues === false ? 'reject' : 'exempt';
        if (spec.kind === 'filter-jql') {
          const matched = await jqlMatches(spec.jql, scope.parent.children);
          scope.parent.children = filterTree(scope.parent.children, (node, level) => {
            const key = issueKeyOf(node.item);
            if (!key) return nonIssue;
            if (!inLevels(level, spec.levels)) return 'exempt';
            return matched.has(key) ? 'match' : 'reject';
          }).roots;
        } else if (spec.kind === 'filter-text') {
          scope.parent.children = filterTree(scope.parent.children, (node) => {
            if (itemType(node.item) === 'folder') return nonIssue;
            return textMatches(`${issueKeyOf(node.item) ?? ''} ${src.summary(node.item)}`, spec.text) ? 'match' : 'reject';
          }).roots;
        } else {
          const query = parseSjql(spec.sjql);
          const matchSets = new Map<string, Set<string>>();
          for (const jql of collectJql(query)) matchSets.set(jql, await jqlMatches(jql, scope.parent.children));
          const index = indexForest(flattenTree(scope.parent.children));
          const matched = evaluateSjql(query, {
            index,
            matchesJql: (rowId, jql) => matchSets.get(jql)?.has(issueKeyOf(index.byId.get(rowId)!.item) ?? '') ?? false,
            nameOf: (rowId) => src.summary(index.byId.get(rowId)!.item),
          });
          scope.parent.children = filterTree(scope.parent.children, (node) => {
            if (matched.has(node.id)) return 'match';
            return isIssueItem(node.item) ? 'reject' : nonIssue;
          }).roots;
        }
      } catch (err) {
        if (!(err instanceof JiraError) && !(err instanceof SjqlError)) throw err;
        warnings.push(`Filter "${'jql' in spec ? spec.jql : 'sjql' in spec ? spec.sjql : ''}": ${errorText(err)}`);
      }
    }
  }

  // -- 6. Group --------------------------------------------------------------
  for (const scope of scopes) {
    const groupers = ofKind(scope, 'group-field');
    if (!groupers.length) continue;
    // Deeper levels first: grouping a level pushes everything beneath it one level down.
    const levels = [...new Set(groupers.map((g) => g.spec.level ?? 1))].sort((a, b) => b - a);
    for (const level of levels) {
      const atLevel: Grouper[] = groupers
        .filter((g) => (g.spec.level ?? 1) === level)
        .map((g) => ({ id: g.id, fieldId: g.spec.fieldId }));
      scope.parent.children = groupTree(scope.parent.children, atLevel, level, src, groups, scope.parent.id);
    }
  }

  // -- 7. Sort ---------------------------------------------------------------
  for (const scope of scopes) {
    // Applied last-to-first with a stable sort, so the first sort listed is the primary one.
    for (const gen of ofKind(scope, 'sort-field', 'sort-formula').reverse()) {
      const spec = gen.spec;
      if (spec.kind === 'sort-field') {
        const kind = src.fieldKind(spec.fieldId);
        scope.parent.children = sortTree(
          scope.parent.children,
          (node) => sortKey(src.fieldValue(node.item, spec.fieldId), kind),
          spec.descending ?? false,
          spec.levels,
        );
      } else {
        const rows = flattenTree(scope.parent.children);
        const result = formulaSortKeys(spec.formula, rows, { issues, items: doc.items, groups }, meta, {
          user: ctx.user,
          now: Date.now(),
        });
        if (result.error) {
          warnings.push(`Sort by formula: ${result.error}`);
          continue;
        }
        scope.parent.children = sortTree(
          scope.parent.children,
          (node) => result.keys.get(node.id),
          spec.descending ?? false,
          spec.levels,
        );
      }
    }
  }

  // -- 8. Flatten; keep only the issues actually shown -----------------------
  const rows = flattenTree(root.children);
  const shown: Record<string, Issue> = {};
  for (const row of rows) {
    const key = issueKeyOf(row.item);
    if (key && issues[key]) shown[key] = issues[key];
  }
  return { rows, issues: shown, groups, warnings };
}

function linkApplies(spec: Spec<'extend-links'>, link: IssueLink): boolean {
  return link.typeId === spec.linkTypeId && (spec.direction === 'both' || spec.direction === link.direction);
}

/** A cheap fingerprint of a generated forest: changes when rows or any shown issue change. */
export function forestEtag(doc: StructureDoc, result: GenerationResult, user: User): string {
  const parts: string[] = [doc.id, String(doc.version), user.id];
  for (const row of result.rows) parts.push(row.id, String(row.depth));
  for (const issue of Object.values(result.issues)) parts.push(issue.key, String(issue.fields.updated ?? ''));
  parts.push(...result.warnings);
  return hashId(parts.join('\u0001'));
}
