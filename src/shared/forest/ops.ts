/**
 * Filter, group and sort over a nested forest. The same three operations power
 * both generators (run on the server, change the structure for everyone) and
 * transformations (run in the browser, change one person's view).
 *
 * Levels are counted from 1 at the top of the tree passed in.
 */
import type { FieldKind, GroupInfo, ItemId, LevelRange } from '../types';
import { compareSortKeys, hashId, isEmptyValue, itemType, sortKey, valueKey, valueLabel } from '../values';
import type { TreeNode } from './tree';

/** Read access to the values behind rows, independent of where they come from. */
export interface ValueSource {
  /** Value of a field for an item, or null. Group rows answer for the field they group by. */
  fieldValue(item: ItemId, fieldId: string): unknown;
  fieldKind(fieldId: string): FieldKind | undefined;
  fieldName(fieldId: string): string;
}

export function inLevels(level: number, range: LevelRange | undefined): boolean {
  if (!range) return true;
  return level >= (range.from ?? 1) && (range.to === undefined || level <= range.to);
}

// ---------------------------------------------------------------------------
// Filter
// ---------------------------------------------------------------------------

/**
 * match: keep.   reject: drop unless a descendant is kept.
 * exempt: keep without testing (a folder, or a row outside the filtered levels).
 */
export type FilterVerdict = 'match' | 'reject' | 'exempt';

export interface FilterResult {
  roots: TreeNode[];
  /** Rows kept only because something beneath them matched. */
  contextOnly: Set<string>;
}

export function filterTree(
  roots: readonly TreeNode[],
  verdict: (node: TreeNode, level: number) => FilterVerdict,
): FilterResult {
  const contextOnly = new Set<string>();
  const walk = (nodes: readonly TreeNode[], level: number): TreeNode[] => {
    const out: TreeNode[] = [];
    for (const node of nodes) {
      const children = walk(node.children, level + 1);
      const v = verdict(node, level);
      if (v === 'reject') {
        if (!children.length) continue;
        contextOnly.add(node.id);
      }
      out.push({ ...node, children });
    }
    return out;
  };
  return { roots: walk(roots, 1), contextOnly };
}

/** True if every whitespace-separated word of `query` occurs in `text` (case-insensitive). */
export function textMatches(text: string, query: string): boolean {
  const hay = text.toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((word) => hay.includes(word));
}

// ---------------------------------------------------------------------------
// Group
// ---------------------------------------------------------------------------

export interface Grouper {
  /** Id of the generator or transformation; becomes part of the group rows' item ids. */
  id: string;
  fieldId: string;
}

export const groupItem = (grouperId: string, key: string): ItemId => `group/${grouperId}/${key}`;

/** Splits a group item id into its grouper id and value key. */
export function parseGroupItem(item: ItemId): { grouperId: string; key: string } | null {
  if (!item.startsWith('group/')) return null;
  const rest = item.slice(6);
  const slash = rest.indexOf('/');
  return slash < 0 ? { grouperId: rest, key: '' } : { grouperId: rest.slice(0, slash), key: rest.slice(slash + 1) };
}

function cloneWithPrefix(node: TreeNode, prefix: string): TreeNode {
  return { ...node, id: hashId(`${prefix}|${node.id}`), children: node.children.map((c) => cloneWithPrefix(c, prefix)) };
}

/**
 * Puts `children` into group rows by the groupers' fields, outermost first.
 * Only issues and local tasks are grouped; other rows (folders) stay where they are, ahead of the groups.
 * A row with several values for the field appears once under each. The "no value" group comes last.
 */
export function groupChildren(
  children: readonly TreeNode[],
  parentId: string,
  groupers: readonly Grouper[],
  src: ValueSource,
  groupsOut: Record<ItemId, GroupInfo>,
): TreeNode[] {
  const [grouper, ...rest] = groupers;
  if (!grouper) return [...children];
  const kind = src.fieldKind(grouper.fieldId);
  const passthrough: TreeNode[] = [];
  const buckets = new Map<string, { value: unknown; nodes: TreeNode[] }>();
  for (const child of children) {
    const type = itemType(child.item);
    if (type !== 'issue' && type !== 'task') {
      passthrough.push(child);
      continue;
    }
    const raw = src.fieldValue(child.item, grouper.fieldId);
    const values: unknown[] = isEmptyValue(raw) ? [null] : Array.isArray(raw) ? raw : [raw];
    for (const value of values) {
      const key = valueKey(value);
      let bucket = buckets.get(key);
      if (!bucket) buckets.set(key, (bucket = { value, nodes: [] }));
      bucket.nodes.push(values.length > 1 ? cloneWithPrefix(child, `${grouper.id}:${key}`) : child);
    }
  }
  const ordered = [...buckets.entries()].sort(([, a], [, b]) => compareSortKeys(sortKey(a.value, kind), sortKey(b.value, kind)));
  const groups = ordered.map(([key, bucket]): TreeNode => {
    const item = groupItem(grouper.id, key);
    const id = hashId(`${parentId}|${item}`);
    groupsOut[item] = {
      fieldId: grouper.fieldId,
      value: bucket.value,
      label: isEmptyValue(bucket.value) ? `No ${src.fieldName(grouper.fieldId)}` : valueLabel(bucket.value),
    };
    return {
      id,
      item,
      origin: { kind: 'group', gen: grouper.id, fieldId: grouper.fieldId },
      children: groupChildren(bucket.nodes, id, rest, src, groupsOut),
    };
  });
  return [...passthrough, ...groups];
}

/** Applies groupers to the rows at `level` everywhere in the tree. `rootId` seeds the ids of top-level groups. */
export function groupTree(
  roots: readonly TreeNode[],
  groupers: readonly Grouper[],
  level: number,
  src: ValueSource,
  groupsOut: Record<ItemId, GroupInfo>,
  rootId = '',
): TreeNode[] {
  if (!groupers.length) return [...roots];
  const walk = (nodes: readonly TreeNode[], current: number, parentId: string): TreeNode[] => {
    if (current === level) return groupChildren(nodes, parentId, groupers, src, groupsOut);
    return nodes.map((node) => ({ ...node, children: walk(node.children, current + 1, node.id) }));
  };
  return walk(roots, 1, rootId);
}

// ---------------------------------------------------------------------------
// Sort
// ---------------------------------------------------------------------------

/**
 * Stable sort of sibling rows on the given levels. Rows whose key is undefined
 * (no value, or not applicable such as folders) go after the rest, in their existing order.
 */
export function sortTree(
  roots: readonly TreeNode[],
  keyOf: (node: TreeNode) => number | string | undefined,
  descending: boolean,
  levels?: LevelRange,
): TreeNode[] {
  const walk = (nodes: readonly TreeNode[], level: number): TreeNode[] => {
    const mapped = nodes.map((node) => ({ ...node, children: walk(node.children, level + 1) }));
    if (!inLevels(level, levels)) return mapped;
    return mapped
      .map((node, i) => ({ node, i, key: keyOf(node) }))
      .sort((a, b) => compareSortKeys(a.key, b.key, descending) || a.i - b.i)
      .map((x) => x.node);
  };
  return walk(roots, 1);
}
