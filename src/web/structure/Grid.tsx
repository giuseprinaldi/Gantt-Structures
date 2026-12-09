/**
 * The hierarchy grid: a virtualized table of rows with a tree in the Summary
 * column, in-place editing, multi-selection, keyboard control and drag and drop.
 */
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, DragEvent, KeyboardEvent, MouseEvent } from 'react';
import { columnTitle } from '../../shared/columns/compute';
import type { Cell } from '../../shared/columns/compute';
import { describeGenerator, generatorCategory } from '../../shared/forest/data';
import type { ColumnSpec, ForestRow, IssueType } from '../../shared/types';
import { itemType } from '../../shared/values';
import { setTaskMeta, undoLast } from '../gantt/actions';
import { useSize } from '../hooks';
import { canEdit, toast, useStructure } from '../store';
import { Icon, Menu, TypeIcon } from '../ui';
import type { MenuItem } from '../ui';
import { addItems, copySelection, moveRows, nudgeSelection, paste, rearrangeBlocker, removeSelection } from './actions';
import type { DropPlace } from './actions';
import { CellEditor, CellView, FieldValue, columnWidth, isEditable, isNumeric } from './cells';
import type { Derived } from './derived';

export const HEADER_HEIGHT = 52;
export const BOTTOM_PAD = 96;
const OVERSCAN = 8;
export const DRAG_ROWS = 'application/x-lace-rows';
export const DRAG_ITEMS = 'application/x-lace-items';
const DRAG_COLUMN = 'application/x-lace-column';
/** Names given to rows as they are created; a row still carrying one opens ready to be renamed. */
export const NEW_FOLDER = 'New folder';
export const NEW_TASK = 'New task';

/** Keeps the vertical scroll position of several panes the same. */
export class ScrollSync {
  private panes = new Set<HTMLElement>();
  register(el: HTMLElement): () => void {
    this.panes.add(el);
    return () => this.panes.delete(el);
  }
  scrolled(source: HTMLElement): void {
    for (const pane of this.panes) if (pane !== source && Math.abs(pane.scrollTop - source.scrollTop) > 0.5) pane.scrollTop = source.scrollTop;
  }
  /** Scrolls every pane by the same amount, from whichever pane is furthest along. */
  scrollBy(delta: number): void {
    let top = 0;
    for (const pane of this.panes) top = Math.max(top, pane.scrollTop);
    this.scrollTo(Math.max(0, top + delta));
  }
  scrollTo(top: number): void {
    for (const pane of this.panes) pane.scrollTop = top;
  }
}

export interface GridProps {
  d: Derived;
  sync: ScrollSync;
  /** Hides the vertical scrollbar when another pane beside the grid shows one. */
  slave: boolean;
  onRowMenu: (rowId: string, at: { x: number; y: number }) => void;
  onEditColumn: (columnId: string | null) => void;
  onEditGenerator: (rowId: string) => void;
}

interface Drop {
  rowId: string | null;
  place: DropPlace;
}

export function Grid({ d, sync, slave, onRowMenu, onEditColumn, onEditGenerator }: GridProps) {
  const rowHeight = useStructure((s) => s.rowHeight);
  const selection = useStructure((s) => s.selection);
  const focus = useStructure((s) => s.focus);
  const editing = useStructure((s) => s.editing);
  const collapsed = useStructure((s) => s.collapsed);
  const clipboard = useStructure((s) => s.clipboard);
  const reveal = useStructure((s) => s.reveal);
  const sortTransform = useStructure((s) => s.transforms.find((t) => t.kind === 'sort-column'));
  const columns = useStructure((s) => s.columns);

  const [scrollerRef, size] = useSize<HTMLDivElement>();
  const [scrollTop, setScrollTop] = useState(0);
  const [drop, setDrop] = useState<Drop | null>(null);
  const [resizing, setResizing] = useState<{ id: string; width: number } | null>(null);
  const [headMenu, setHeadMenu] = useState<{ col: ColumnSpec; anchor: HTMLElement } | null>(null);
  const typed = useRef<string | undefined>(undefined);
  const dRef = useRef(d);
  dRef.current = d;

  useEffect(() => (scrollerRef.current ? sync.register(scrollerRef.current) : undefined), [sync, scrollerRef]);

  const widths = useMemo(
    () => columns.map((c) => (resizing?.id === c.id ? resizing.width : columnWidth(c, d))),
    // The item source only matters for field kinds, which do not change with the data.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [columns, resizing, d.meta],
  );
  const totalWidth = widths.reduce((a, b) => a + b, 0) + 44;
  const template = `${widths.map((w) => `${w}px`).join(' ')} 44px`;

  const first = Math.max(0, Math.floor(scrollTop / rowHeight) - OVERSCAN);
  const last = Math.min(d.rows.length, Math.ceil((scrollTop + size.height) / rowHeight) + OVERSCAN);
  const slice = d.rows.slice(first, last);

  const scrollToRow = useCallback(
    (rowId: string) => {
      const el = scrollerRef.current;
      const i = dRef.current.rowIndex.get(rowId);
      if (!el || i === undefined) return;
      const top = i * rowHeight;
      const viewTop = el.scrollTop;
      const viewHeight = el.clientHeight - HEADER_HEIGHT;
      if (top < viewTop) sync.scrollTo(top);
      else if (top + rowHeight > viewTop + viewHeight) sync.scrollTo(top + rowHeight - viewHeight);
    },
    [rowHeight, scrollerRef, sync],
  );

  // Something was just created: bring it into view, select it and let its name be typed.
  useLayoutEffect(() => {
    if (!reveal || !d.rowIndex.has(reveal)) return;
    const s = useStructure.getState();
    s.setSelection([reveal], reveal);
    s.set({ reveal: null });
    scrollToRow(reveal);
    const row = d.stage.index.byId.get(reveal)!;
    const type = itemType(row.item);
    const summary = columns.find((c) => c.type === 'summary');
    const name = d.stage.src.summary(row.item);
    if (summary && ((type === 'folder' && name === NEW_FOLDER) || (type === 'task' && name === NEW_TASK))) s.setEditing({ rowId: reveal, columnId: summary.id });
  }, [reveal, d, columns, scrollToRow]);

  const startEdit = useCallback((rowId: string, col: ColumnSpec, initial?: string) => {
    const cur = dRef.current;
    const row = cur.stage.index.byId.get(rowId);
    if (!row) return false;
    if (!isEditable(col, row.item, cur)) return false;
    if (col.type === 'gantt' && col.attr === 'milestone') {
      const task = cur.values.gantt?.tasks.get(row.item);
      if (task) void setTaskMeta(cur, [row.item], { milestone: !task.milestone });
      return true;
    }
    typed.current = initial;
    useStructure.getState().setEditing({ rowId, columnId: col.id });
    return true;
  }, []);

  const onRowClick = useCallback((e: MouseEvent, rowId: string) => {
    const s = useStructure.getState();
    const order = dRef.current.rows.map((r) => r.id);
    s.select(rowId, e.shiftKey ? 'range' : e.ctrlKey || e.metaKey ? 'toggle' : 'single', order);
    if (s.panel?.kind === 'details' && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
      const item = dRef.current.stage.index.byId.get(rowId)?.item;
      if (item && ['issue', 'task', 'folder'].includes(itemType(item))) s.set({ panel: { kind: 'details', item } });
    }
  }, []);

  const onCellDoubleClick = useCallback(
    (rowId: string, col: ColumnSpec) => {
      const cur = dRef.current;
      const row = cur.stage.index.byId.get(rowId);
      if (!row) return;
      if (itemType(row.item) === 'generator') return onEditGenerator(rowId);
      if (startEdit(rowId, col)) return;
      if (['issue', 'task'].includes(itemType(row.item))) useStructure.getState().set({ panel: { kind: 'details', item: row.item } });
    },
    [onEditGenerator, startEdit],
  );

  const onKeyDown = (e: KeyboardEvent) => {
    if (editing) return;
    const s = useStructure.getState();
    const order = d.rows.map((r) => r.id);
    const i = focus ? d.rowIndex.get(focus) ?? -1 : -1;
    const mod = e.ctrlKey || e.metaKey;
    const go = (to: number) => {
      const id = order[Math.max(0, Math.min(order.length - 1, to))];
      if (!id) return;
      s.select(id, e.shiftKey ? 'range' : 'single', order);
      scrollToRow(id);
    };
    const index = d.stage.index;
    const hasChildren = focus ? (index.children.get(focus) ?? []).length > 0 : false;
    const summaryCol = columns.find((c) => c.type === 'summary') ?? columns[0];
    let handled = true;
    if ((e.altKey || mod) && e.key.startsWith('Arrow')) {
      void nudgeSelection(d, e.key === 'ArrowUp' ? 'up' : e.key === 'ArrowDown' ? 'down' : e.key === 'ArrowRight' ? 'indent' : 'outdent');
    } else if (e.key === 'ArrowDown') go(i + 1);
    else if (e.key === 'ArrowUp') go(i - 1);
    else if (e.key === 'PageDown') go(i + Math.max(1, Math.floor(size.height / rowHeight) - 2));
    else if (e.key === 'PageUp') go(i - Math.max(1, Math.floor(size.height / rowHeight) - 2));
    else if (e.key === 'Home') go(0);
    else if (e.key === 'End') go(order.length - 1);
    else if (e.key === 'ArrowRight' && focus) {
      if (hasChildren && collapsed.has(focus)) s.toggleCollapsed(focus);
      else if (hasChildren) go(i + 1);
    } else if (e.key === 'ArrowLeft' && focus) {
      if (hasChildren && !collapsed.has(focus)) s.toggleCollapsed(focus);
      else {
        const parent = index.parent.get(focus);
        if (parent) go(d.rowIndex.get(parent) ?? i);
      }
    } else if ((e.key === 'Enter' || e.key === 'F2') && focus && summaryCol) {
      const row = index.byId.get(focus);
      if (row && itemType(row.item) === 'generator') onEditGenerator(focus);
      else startEdit(focus, summaryCol);
    } else if (e.key === 'Delete') void removeSelection(d);
    else if (e.key === ' ' && focus) {
      const item = index.byId.get(focus)?.item;
      if (item && ['issue', 'task', 'folder'].includes(itemType(item))) s.set({ panel: s.panel?.kind === 'details' && s.panel.item === item ? null : { kind: 'details', item } });
    } else if (e.key === 'Escape') {
      if (s.clipboard) s.set({ clipboard: null });
      else s.setSelection([], null);
    } else if (mod && e.key.toLowerCase() === 'a') s.setSelection(order, focus);
    else if (mod && e.key.toLowerCase() === 'x') copySelection(d, 'cut');
    else if (mod && e.key.toLowerCase() === 'c') copySelection(d, 'copy');
    else if (mod && e.key.toLowerCase() === 'v') void paste(d);
    else if (mod && e.key.toLowerCase() === 'z') void undoLast(dRef.current, e.shiftKey);
    else if (mod && e.key.toLowerCase() === 'y') void undoLast(dRef.current, true);
    else if (!mod && !e.altKey && e.key.length === 1 && /\S/.test(e.key) && focus && summaryCol && e.key !== '+' && e.key !== '-') {
      // Typing starts editing the summary, replacing it.
      if (!startEdit(focus, summaryCol, e.key)) handled = false;
    } else if ((e.key === '+' || e.key === '-') && focus && hasChildren) {
      if (collapsed.has(focus) === (e.key === '+')) s.toggleCollapsed(focus);
    } else handled = false;
    if (handled) e.preventDefault();
  };

  // -- drag and drop ---------------------------------------------------------

  const placeAt = (e: DragEvent, el: HTMLElement, item: string): DropPlace => {
    const rect = el.getBoundingClientRect();
    const f = (e.clientY - rect.top) / rect.height;
    const type = itemType(item);
    // Groups and automation rows hold what belongs to them; nothing is dropped "inside" a rule.
    if (type === 'generator') return 'after';
    return f < 0.28 ? 'before' : f > 0.72 ? 'after' : 'inside';
  };

  const onDragOver = (e: DragEvent) => {
    const types = e.dataTransfer.types;
    if (!types.includes(DRAG_ROWS) && !types.includes(DRAG_ITEMS)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = types.includes(DRAG_ROWS) ? 'move' : 'copy';
    const el = (e.target as HTMLElement).closest<HTMLElement>('[data-row]');
    const rowId = el?.dataset.row ?? null;
    const row = rowId ? d.stage.index.byId.get(rowId) : undefined;
    const next: Drop = el && row ? { rowId, place: placeAt(e, el, row.item) } : { rowId: null, place: 'after' };
    if (drop?.rowId !== next.rowId || drop?.place !== next.place) setDrop(next);
  };

  const onDrop = (e: DragEvent) => {
    const target = drop;
    setDrop(null);
    if (!target) return;
    e.preventDefault();
    const blocker = rearrangeBlocker(d);
    if (blocker) return toast(blocker, 'info');
    const rowsData = e.dataTransfer.getData(DRAG_ROWS);
    const itemsData = e.dataTransfer.getData(DRAG_ITEMS);
    const topLevel = d.stage.index.children.get(null) ?? [];
    const lastTop = topLevel[topLevel.length - 1] ?? null;
    if (rowsData) {
      const ids = JSON.parse(rowsData) as string[];
      if (target.rowId) void moveRows(d, ids, target.rowId, target.place);
      else if (lastTop && !ids.includes(lastTop)) void moveRows(d, ids, lastTop, 'after');
    } else if (itemsData) {
      const items = JSON.parse(itemsData) as string[];
      void addItems(d, items, target.rowId ?? lastTop, target.rowId ? target.place : 'after');
    }
  };

  const onRowDragStart = useCallback((e: DragEvent, rowId: string) => {
    const cur = dRef.current;
    const blocker = rearrangeBlocker(cur);
    if (blocker) {
      e.preventDefault();
      toast(blocker, 'info');
      return;
    }
    const s = useStructure.getState();
    let ids = [...s.selection];
    if (!s.selection.has(rowId)) {
      ids = [rowId];
      s.setSelection(ids, rowId);
    }
    ids = ids.filter((id) => cur.stage.index.byId.has(id)).sort((a, b) => cur.stage.index.position.get(a)! - cur.stage.index.position.get(b)!);
    e.dataTransfer.setData(DRAG_ROWS, JSON.stringify(ids));
    e.dataTransfer.effectAllowed = 'move';
  }, []);

  // -- columns ---------------------------------------------------------------

  const setColumns = useStructure((s) => s.setColumns);
  const startResize = (e: React.PointerEvent, col: ColumnSpec, width: number) => {
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    let latest = width;
    const move = (ev: PointerEvent) => {
      latest = Math.max(48, Math.round(width + ev.clientX - startX));
      setResizing({ id: col.id, width: latest });
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      setResizing(null);
      setColumns(useStructure.getState().columns.map((c) => (c.id === col.id ? { ...c, width: latest } : c)));
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  const headItems = (col: ColumnSpec): MenuItem[] => {
    const s = useStructure.getState();
    const others = s.transforms.filter((t) => t.kind !== 'sort-column');
    const groupable = col.type === 'field' && !col.aggregate;
    return [
      { label: 'Sort ascending', icon: 'up', onSelect: () => s.setTransforms([...others, { kind: 'sort-column', columnId: col.id }]) },
      { label: 'Sort descending', icon: 'down', onSelect: () => s.setTransforms([...others, { kind: 'sort-column', columnId: col.id, descending: true }]) },
      ...(groupable
        ? [{ label: `Group by ${columnTitle(col, d.meta)}`, icon: 'group' as const, onSelect: () => s.setTransforms([...s.transforms, { kind: 'group-field', fieldId: (col as { fieldId: string }).fieldId }]) }]
        : []),
      { label: '', separator: true },
      { label: 'Change column', icon: 'settings', onSelect: () => onEditColumn(col.id) },
      {
        label: 'Remove column',
        icon: 'x',
        disabled: columns.length <= 1,
        onSelect: () => setColumns(columns.filter((c) => c.id !== col.id)),
      },
    ];
  };

  const cut = clipboard?.mode === 'cut' ? new Set(clipboard.rowIds) : null;
  const dropIndex = drop?.rowId ? d.rowIndex.get(drop.rowId) : undefined;
  const editable = canEdit(d.payload);

  return (
    <div
      ref={scrollerRef}
      className={`grid${slave ? ' is-slave' : ''}`}
      tabIndex={0}
      role="treegrid"
      aria-label="Structure"
      aria-rowcount={d.rows.length}
      onScroll={(e) => {
        setScrollTop(e.currentTarget.scrollTop);
        sync.scrolled(e.currentTarget);
      }}
      onWheel={(e) => {
        // Beside the chart the grid has no vertical scrollbar of its own; the wheel moves both panes.
        if (slave && !e.shiftKey && !e.ctrlKey && e.deltaY) sync.scrollBy(e.deltaY);
      }}
      onKeyDown={onKeyDown}
      onDragOver={onDragOver}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setDrop(null);
      }}
      onDrop={onDrop}
    >
      <div className="grid-head" role="row" style={{ width: totalWidth, gridTemplateColumns: template, height: HEADER_HEIGHT }}>
        {columns.map((col, ci) => {
          const sorted = sortTransform?.kind === 'sort-column' && sortTransform.columnId === col.id ? (sortTransform.descending ? 'desc' : 'asc') : null;
          return (
            <div
              key={col.id}
              role="columnheader"
              aria-sort={sorted === 'asc' ? 'ascending' : sorted === 'desc' ? 'descending' : undefined}
              className={`head-cell${isNumeric(col, d) ? ' is-numeric' : ''}`}
              draggable
              onDragStart={(e) => {
                e.dataTransfer.setData(DRAG_COLUMN, col.id);
                e.dataTransfer.effectAllowed = 'move';
              }}
              onDragOver={(e) => {
                if (e.dataTransfer.types.includes(DRAG_COLUMN)) {
                  e.preventDefault();
                  e.stopPropagation();
                }
              }}
              onDrop={(e) => {
                const id = e.dataTransfer.getData(DRAG_COLUMN);
                if (!id || id === col.id) return;
                e.preventDefault();
                e.stopPropagation();
                const moving = columns.find((c) => c.id === id);
                if (!moving) return;
                const rest = columns.filter((c) => c.id !== id);
                rest.splice(rest.findIndex((c) => c.id === col.id) + (columns.findIndex((c) => c.id === id) < ci ? 1 : 0), 0, moving);
                setColumns(rest);
              }}
            >
              <button type="button" className="head-title" title="Sort by this column" onClick={() => useStructure.getState().toggleSort(col.id)}>
                <span>{columnTitle(col, d.meta)}</span>
                {sorted && <Icon name={sorted === 'asc' ? 'up' : 'down'} size={12} />}
              </button>
              <button type="button" className="head-menu" aria-label={`Options for ${columnTitle(col, d.meta)}`} onClick={(e) => setHeadMenu({ col, anchor: e.currentTarget })}>
                <Icon name="chevronDown" size={12} />
              </button>
              <span className="head-resize" onPointerDown={(e) => startResize(e, col, widths[ci]!)} />
            </div>
          );
        })}
        <div className="head-cell head-add">
          <button type="button" className="icon-btn" title="Add a column" aria-label="Add a column" onClick={() => onEditColumn(null)}>
            <Icon name="plus" />
          </button>
        </div>
      </div>

      <div className="grid-body" style={{ width: totalWidth, height: d.rows.length * rowHeight + BOTTOM_PAD }}>
        {slice.map((row, k) => {
          const i = first + k;
          return (
            <GridRow
              key={row.id}
              row={row}
              top={i * rowHeight}
              height={rowHeight}
              template={template}
              columns={columns}
              d={d}
              selected={selection.has(row.id)}
              focused={focus === row.id}
              collapsed={collapsed.has(row.id)}
              cut={cut?.has(row.id) ?? false}
              editingCol={editing?.rowId === row.id ? editing.columnId : null}
              typed={typed}
              draggable={editable}
              onClick={onRowClick}
              onDoubleClick={onCellDoubleClick}
              onMenu={onRowMenu}
              onDragStart={onRowDragStart}
            />
          );
        })}
        {drop && dropIndex !== undefined && (
          <div
            className={`drop-mark is-${drop.place}`}
            style={{
              top: dropIndex * rowHeight + (drop.place === 'after' ? rowHeight : 0),
              height: drop.place === 'inside' ? rowHeight : 0,
              left: drop.place === 'inside' ? 0 : 12 + (d.rows[dropIndex]!.depth) * 18,
            }}
          />
        )}
        {d.rows.length === 0 && <EmptyGrid d={d} />}
      </div>
      {headMenu && <Menu anchor={headMenu.anchor} items={headItems(headMenu.col)} onClose={() => setHeadMenu(null)} />}
    </div>
  );
}

function EmptyGrid({ d }: { d: Derived }) {
  const filtered = d.payload.rows.length > 0;
  return (
    <div className="grid-empty">
      {filtered ? (
        <p>Nothing matches the current search and filters.</p>
      ) : (
        <>
          <p>This structure is empty.</p>
          <p className="muted">Use Add to bring in issues, create folders, or set up automation that keeps it filled from a Jira query.</p>
        </>
      )}
    </div>
  );
}

interface RowProps {
  row: ForestRow;
  top: number;
  height: number;
  template: string;
  columns: ColumnSpec[];
  d: Derived;
  selected: boolean;
  focused: boolean;
  collapsed: boolean;
  cut: boolean;
  editingCol: string | null;
  typed: React.RefObject<string | undefined>;
  draggable: boolean;
  onClick: (e: MouseEvent, rowId: string) => void;
  onDoubleClick: (rowId: string, col: ColumnSpec) => void;
  onMenu: (rowId: string, at: { x: number; y: number }) => void;
  onDragStart: (e: DragEvent, rowId: string) => void;
}

const GridRow = memo(function GridRow(p: RowProps) {
  const { row, d } = p;
  const type = itemType(row.item);
  const hasChildren = (d.stage.index.children.get(row.id) ?? []).length > 0;
  const dimmed = d.stage.dimmed?.has(row.id) || d.stage.contextOnly.has(row.id);
  const style: CSSProperties = { top: p.top, height: p.height, gridTemplateColumns: p.template };
  const cls = [
    'row',
    `row-${type}`,
    p.selected && 'is-selected',
    p.focused && 'is-focused',
    dimmed && 'is-dimmed',
    p.cut && 'is-cut',
    row.depth === 0 && hasChildren && 'is-top',
  ]
    .filter(Boolean)
    .join(' ');
  return (
    <div
      className={cls}
      style={style}
      role="row"
      aria-level={row.depth + 1}
      aria-selected={p.selected}
      aria-expanded={hasChildren ? !p.collapsed : undefined}
      data-row={row.id}
      draggable={p.draggable && type !== 'generator' && !p.editingCol}
      onDragStart={(e) => p.onDragStart(e, row.id)}
      onClick={(e) => p.onClick(e, row.id)}
      onContextMenu={(e) => {
        e.preventDefault();
        p.onMenu(row.id, { x: e.clientX, y: e.clientY });
      }}
    >
      {p.columns.map((col) => {
        const cell = d.values.cells.get(col.id)?.get(row.id);
        const editingThis = p.editingCol === col.id;
        return (
          <GridCell key={col.id} col={col} row={row} cell={cell} d={d} editing={editingThis} typed={p.typed} hasChildren={hasChildren} collapsed={p.collapsed} onDoubleClick={p.onDoubleClick} />
        );
      })}
      <div className="cell cell-pad" />
    </div>
  );
});

function GridCell(p: {
  col: ColumnSpec;
  row: ForestRow;
  cell: Cell | undefined;
  d: Derived;
  editing: boolean;
  typed: React.RefObject<string | undefined>;
  hasChildren: boolean;
  collapsed: boolean;
  onDoubleClick: (rowId: string, col: ColumnSpec) => void;
}) {
  const { col, row, d } = p;
  const ref = useRef<HTMLDivElement>(null);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => setAnchor(p.editing ? ref.current : null), [p.editing]);
  const numeric = isNumeric(col, d);
  const editor =
    p.editing && anchor ? (
      <CellEditor
        col={col}
        item={row.item}
        rowId={row.id}
        d={d}
        anchor={anchor}
        initial={p.typed.current}
        onDone={() => {
          p.typed.current = undefined;
          useStructure.getState().setEditing(null);
          // Return keyboard control to the grid.
          ref.current?.closest<HTMLElement>('.grid')?.focus({ preventScroll: true });
        }}
      />
    ) : null;

  if (col.type === 'summary') {
    return (
      <div ref={ref} className="cell cell-summary" role="gridcell" style={{ paddingLeft: 6 + row.depth * 18 }} onDoubleClick={() => p.onDoubleClick(row.id, col)}>
        {p.hasChildren ? (
          <button
            type="button"
            className="twisty"
            aria-label={p.collapsed ? 'Expand' : 'Collapse'}
            onClick={(e) => {
              e.stopPropagation();
              useStructure.getState().toggleCollapsed(row.id);
            }}
            onDoubleClick={(e) => e.stopPropagation()}
          >
            <Icon name={p.collapsed ? 'chevronRight' : 'chevronDown'} size={14} />
          </button>
        ) : (
          <span className="twisty" />
        )}
        <SummaryContent row={row} d={d} editor={editor} />
      </div>
    );
  }
  return (
    <div ref={ref} className={`cell${numeric ? ' is-numeric' : ''}${p.editing ? ' is-editing' : ''}`} role="gridcell" onDoubleClick={() => p.onDoubleClick(row.id, col)}>
      {editor && isInlineEditor(col, d) ? editor : <CellView col={col} cell={p.cell} d={d} item={row.item} />}
      {editor && !isInlineEditor(col, d) ? editor : null}
    </div>
  );
}

/** Text-like editors replace the cell's content; pickers float beside it and leave the value visible. */
function isInlineEditor(col: ColumnSpec, d: Derived): boolean {
  if (col.type === 'notes') return true;
  if (col.type === 'gantt') return col.attr === 'start' || col.attr === 'end';
  if (col.type !== 'field') return true;
  const kind = d.stage.src.fieldKind(col.fieldId);
  return !['status', 'user', 'priority', 'option', 'version', 'component', 'sprint'].includes(kind ?? '');
}

function SummaryContent({ row, d, editor }: { row: ForestRow; d: Derived; editor: React.ReactNode }) {
  const type = itemType(row.item);
  const src = d.stage.src;
  switch (type) {
    case 'issue': {
      const issueType = src.fieldValue(row.item, 'issuetype') as IssueType | null;
      return (
        <>
          {issueType ? <TypeIcon type={issueType} /> : <span className="glyph" />}
          {editor ?? <span className="summary-text">{src.summary(row.item)}</span>}
        </>
      );
    }
    case 'folder':
      return (
        <>
          <span className="glyph glyph-folder">
            <Icon name="folder" />
          </span>
          {editor ?? <span className="summary-text summary-folder">{src.summary(row.item) || 'Untitled folder'}</span>}
        </>
      );
    case 'task':
      return (
        <>
          <span className="glyph glyph-task" title="A task kept in this structure only, not in Jira" />
          {editor ?? <span className="summary-text">{src.summary(row.item) || 'Untitled task'}</span>}
        </>
      );
    case 'group': {
      const group = d.stage.data.groups[row.item];
      const def = group ? src.field(group.fieldId) : undefined;
      return (
        <span className="summary-group">
          <span className="muted">{def?.name ?? 'Group'}</span>
          {group && group.value !== null && def && ['status', 'user', 'priority', 'issuetype'].includes(def.kind) ? (
            <FieldValue value={group.value} def={def} text={group.label} />
          ) : (
            <span className="summary-text">{group?.label ?? ''}</span>
          )}
        </span>
      );
    }
    case 'generator': {
      const item = src.local(row.item);
      if (item?.type !== 'generator') return null;
      return (
        <span className={`summary-rule${item.disabled ? ' is-off' : ''}`}>
          <span className={`rule-tag rule-${generatorCategory(item.spec)}`}>
            <Icon name="bolt" size={12} />
            {generatorCategory(item.spec)}
          </span>
          <span className="summary-text">{describeGenerator(item.spec, d.meta)}</span>
          {item.disabled && <span className="muted">paused</span>}
        </span>
      );
    }
  }
}
