/**
 * Things a person can do to rows: move, indent, remove, paste and so on.
 * Each works out a position in the hierarchy and sends an operation to the server,
 * which decides what it means (a stored change, or a write to Jira).
 */
import type { Position, StructureOp } from '../../shared/api';
import type { ForestIndex } from '../../shared/forest/tree';
import { ancestorsOf, topmostOf } from '../../shared/forest/tree';
import { itemType } from '../../shared/values';
import { canEdit, toast, useStructure } from '../store';
import type { Derived } from './derived';

export type DropPlace = 'before' | 'after' | 'inside';

/** Why rows cannot be rearranged right now, or null if they can. */
export function rearrangeBlocker(d: Derived): string | null {
  if (!canEdit(d.payload)) return d.payload.structure.archived ? 'This structure is archived.' : 'You can view this structure but not change it.';
  if (d.stage.rearranged) return 'Turn off your own grouping and sorting to rearrange rows.';
  if (d.input.search?.filter && d.input.search.text.trim()) return 'Clear the search filter to rearrange rows.';
  if (d.input.transforms.some((t) => t.kind.startsWith('filter-'))) return 'Turn off your own filters to rearrange rows.';
  return null;
}

const siblingsOf = (index: ForestIndex, rowId: string): string[] => index.children.get(index.parent.get(rowId) ?? null) ?? [];

/** The position that puts rows before, after or inside `targetId`, skipping siblings that are themselves moving. */
export function positionAt(index: ForestIndex, targetId: string, place: DropPlace, moving: ReadonlySet<string> = new Set()): Position {
  if (place === 'inside') return { parentId: targetId };
  const parentId = index.parent.get(targetId) ?? null;
  const siblings = siblingsOf(index, targetId);
  let i = siblings.indexOf(targetId) - (place === 'before' ? 1 : 0);
  while (i >= 0 && moving.has(siblings[i]!)) i--;
  return { parentId, afterId: i >= 0 ? siblings[i]! : null };
}

/** Where a newly added row goes: inside the focused row if it is an open container, otherwise right after it. */
export function insertPosition(d: Derived): Position {
  const { focus, collapsed } = useStructure.getState();
  if (!focus || !d.stage.index.byId.has(focus)) return { parentId: null };
  const type = itemType(d.stage.index.byId.get(focus)!.item);
  if (type === 'generator') return { parentId: d.stage.index.parent.get(focus) ?? null };
  const hasChildren = (d.stage.index.children.get(focus) ?? []).length > 0;
  if (type === 'folder' && (!hasChildren || !collapsed.has(focus))) return { parentId: focus };
  return positionAt(d.stage.index, focus, 'after');
}

function selectedTopmost(d: Derived): string[] {
  const { selection } = useStructure.getState();
  const ids = [...selection].filter((id) => d.stage.index.byId.has(id));
  return topmostOf(d.stage.index, ids).sort((a, b) => d.stage.index.position.get(a)! - d.stage.index.position.get(b)!);
}

async function send(ops: StructureOp[], d: Derived): Promise<boolean> {
  const blocker = rearrangeBlocker(d);
  if (blocker) {
    toast(blocker, 'info');
    return false;
  }
  return useStructure.getState().ops(ops);
}

export async function moveRows(d: Derived, rowIds: string[], targetId: string, place: DropPlace): Promise<boolean> {
  const index = d.stage.index;
  const moving = new Set(rowIds);
  if (moving.has(targetId) || ancestorsOf(index, targetId).some((a) => moving.has(a))) {
    toast('A row cannot be moved into itself.', 'info');
    return false;
  }
  const ok = await send([{ op: 'move', rowIds, ...positionAt(index, targetId, place, moving) }], d);
  if (ok && place === 'inside') expand(targetId);
  return ok;
}

export async function addItems(d: Derived, items: string[], targetId: string | null, place: DropPlace): Promise<boolean> {
  const position = targetId ? positionAt(d.stage.index, targetId, place) : insertPosition(d);
  const ok = await send([{ op: 'add', items, ...position }], d);
  if (ok && targetId && place === 'inside') expand(targetId);
  return ok;
}

function expand(rowId: string): void {
  const s = useStructure.getState();
  if (s.collapsed.has(rowId)) s.toggleCollapsed(rowId);
}

export type Nudge = 'up' | 'down' | 'indent' | 'outdent';

/** Moves the selected rows one step, keeping them together. */
export async function nudgeSelection(d: Derived, how: Nudge): Promise<void> {
  const index = d.stage.index;
  const rowIds = selectedTopmost(d);
  if (!rowIds.length) return;
  const first = rowIds[0]!;
  const last = rowIds[rowIds.length - 1]!;
  const parentId = index.parent.get(first) ?? null;
  if (rowIds.some((id) => (index.parent.get(id) ?? null) !== parentId)) {
    toast('Select rows that share a parent to move them together.', 'info');
    return;
  }
  const moving = new Set(rowIds);
  const siblings = (index.children.get(parentId) ?? []).filter((id) => itemType(index.byId.get(id)!.item) !== 'generator');
  const before = siblings.slice(0, siblings.indexOf(first)).filter((id) => !moving.has(id));
  const after = siblings.slice(siblings.indexOf(last) + 1).filter((id) => !moving.has(id));
  let position: Position | null = null;
  switch (how) {
    case 'up':
      if (before.length) position = { parentId, afterId: before.length > 1 ? before[before.length - 2]! : null };
      break;
    case 'down':
      if (after.length) position = { parentId, afterId: after[0]! };
      break;
    case 'indent':
      if (before.length) position = { parentId: before[before.length - 1]! };
      break;
    case 'outdent':
      if (parentId !== null) position = { parentId: index.parent.get(parentId) ?? null, afterId: parentId };
      break;
  }
  if (!position) return;
  const ok = await send([{ op: 'move', rowIds, ...position }], d);
  if (ok && how === 'indent' && position.parentId) expand(position.parentId);
}

export async function removeSelection(d: Derived): Promise<void> {
  const rowIds = selectedTopmost(d);
  if (!rowIds.length) return;
  const ok = await send([{ op: 'remove', rowIds }], d);
  if (ok) useStructure.getState().setSelection([], null);
}

export function copySelection(d: Derived, mode: 'cut' | 'copy'): void {
  const rowIds = selectedTopmost(d);
  if (!rowIds.length) return;
  useStructure.getState().set({ clipboard: { mode, rowIds } });
  toast(`${rowIds.length === 1 ? '1 row' : `${rowIds.length} rows`} ${mode === 'cut' ? 'cut' : 'copied'}. Select where it goes and paste.`, 'info');
}

export async function paste(d: Derived): Promise<void> {
  const s = useStructure.getState();
  const clip = s.clipboard;
  if (!clip) return;
  const rowIds = clip.rowIds.filter((id) => d.stage.index.byId.has(id));
  if (!rowIds.length) {
    s.set({ clipboard: null });
    return;
  }
  const position = insertPosition(d);
  const ok = await send([{ op: clip.mode === 'cut' ? 'move' : 'copy', rowIds, ...position }], d);
  if (ok && clip.mode === 'cut') s.set({ clipboard: null });
}

/** Collapses every row deeper than `level` (1 shows only the top level); 0 expands everything. */
export function expandToLevel(d: Derived, level: number): void {
  const index = d.stage.index;
  const ids = level === 0 ? [] : d.stage.rows.filter((r) => r.depth >= level - 1 && (index.children.get(r.id) ?? []).length > 0).map((r) => r.id);
  useStructure.getState().setCollapsed(ids);
}
