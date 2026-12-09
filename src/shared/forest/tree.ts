/**
 * The forest: an ordered list of rows with depths. This module converts between
 * that flat form (how forests are stored and sent) and a nested form (how they
 * are transformed), and builds lookup indexes over the flat form.
 */
import type { ForestRow, ItemId, RowOrigin } from '../types';

export interface TreeNode {
  id: string;
  item: ItemId;
  origin?: RowOrigin;
  children: TreeNode[];
}

interface RowLike {
  id: string;
  depth: number;
  item: ItemId;
  origin?: RowOrigin;
}

/** Nests a depth-annotated row list. A row deeper than its predecessor + 1 is treated as its child. */
export function buildTree(rows: readonly RowLike[]): TreeNode[] {
  const roots: TreeNode[] = [];
  const stack: TreeNode[] = [];
  for (const row of rows) {
    const node: TreeNode = { id: row.id, item: row.item, children: [] };
    if (row.origin) node.origin = row.origin;
    const depth = Math.max(0, Math.min(row.depth, stack.length));
    stack.length = depth;
    if (depth === 0) roots.push(node);
    else stack[depth - 1]!.children.push(node);
    stack.push(node);
  }
  return roots;
}

export function flattenTree(roots: readonly TreeNode[]): ForestRow[] {
  const out: ForestRow[] = [];
  const walk = (nodes: readonly TreeNode[], depth: number) => {
    for (const node of nodes) {
      const row: ForestRow = { id: node.id, depth, item: node.item };
      if (node.origin) row.origin = node.origin;
      out.push(row);
      walk(node.children, depth + 1);
    }
  };
  walk(roots, 0);
  return out;
}

export function walkTree(
  roots: readonly TreeNode[],
  visit: (node: TreeNode, level: number, parent: TreeNode | null) => void,
): void {
  const walk = (nodes: readonly TreeNode[], level: number, parent: TreeNode | null) => {
    for (const node of nodes) {
      visit(node, level, parent);
      walk(node.children, level + 1, node);
    }
  };
  walk(roots, 1, null);
}

export function findNode(roots: readonly TreeNode[], id: string): TreeNode | null {
  for (const node of roots) {
    if (node.id === id) return node;
    const found = findNode(node.children, id);
    if (found) return found;
  }
  return null;
}

/** Lookup structure over a flat forest. The root is addressed as `null`. */
export interface ForestIndex {
  rows: readonly ForestRow[];
  byId: Map<string, ForestRow>;
  position: Map<string, number>;
  parent: Map<string, string | null>;
  children: Map<string | null, string[]>;
}

export function indexForest(rows: readonly ForestRow[]): ForestIndex {
  const byId = new Map<string, ForestRow>();
  const position = new Map<string, number>();
  const parent = new Map<string, string | null>();
  const children = new Map<string | null, string[]>([[null, []]]);
  const stack: string[] = [];
  rows.forEach((row, i) => {
    byId.set(row.id, row);
    position.set(row.id, i);
    stack.length = Math.min(row.depth, stack.length);
    const p = stack.length ? stack[stack.length - 1]! : null;
    parent.set(row.id, p);
    children.get(p)!.push(row.id);
    children.set(row.id, []);
    stack.push(row.id);
  });
  return { rows, byId, position, parent, children };
}

export function ancestorsOf(index: ForestIndex, id: string): string[] {
  const out: string[] = [];
  for (let p = index.parent.get(id) ?? null; p !== null; p = index.parent.get(p) ?? null) out.push(p);
  return out;
}

export function descendantsOf(index: ForestIndex, id: string | null): string[] {
  const out: string[] = [];
  const walk = (pid: string | null) => {
    for (const child of index.children.get(pid) ?? []) {
      out.push(child);
      walk(child);
    }
  };
  walk(id);
  return out;
}

/** Removes from `ids` every row that has an ancestor also in `ids`, keeping display order. */
export function topmostOf(index: ForestIndex, ids: Iterable<string>): string[] {
  const set = new Set(ids);
  const out: string[] = [];
  for (const id of set) {
    if (!index.byId.has(id)) continue;
    if (!ancestorsOf(index, id).some((a) => set.has(a))) out.push(id);
  }
  return out.sort((a, b) => index.position.get(a)! - index.position.get(b)!);
}
