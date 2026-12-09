/**
 * One structure: toolbar, filter bar, the grid, the Gantt chart beside it, and
 * the side panel. This file wires the pieces together; each piece lives in its own module.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import type { Position } from '../../shared/api';
import { toDay, todayIso } from '../../shared/dates';
import { atLeast } from '../../shared/defaults';
import type { GanttDep } from '../../shared/gantt/model';
import type { FieldDef, GanttMarker, GeneratorSpec, ItemId } from '../../shared/types';
import { itemLocalId, itemType } from '../../shared/values';
import { api, errorMessage } from '../api';
import type { SearchMode } from '../derive';
import { MIME, buildExportTable, downloadBytes, safeFilename, toCsv, toMsProjectXml, toXlsx } from '../export';
import { openPrintView, printHtml } from '../export/print';
import { setBaseline, syncRollups, undoLast } from '../gantt/actions';
import { DependencyDialog, GanttSettingsDialog, MarkerDialog } from '../gantt/dialogs';
import { MAX_ZOOM, MIN_ZOOM, ZOOM_PRESETS } from '../gantt/scale';
import { Timeline, scrollTimelineTo, timelineRange } from '../gantt/Timeline';
import { canAutomate, canControl, canEdit, toast, useApp, useStructure } from '../store';
import { copySelection, expandToLevel, insertPosition, nudgeSelection, paste, rearrangeBlocker, removeSelection } from '../structure/actions';
import { DerivedContext, useDerived } from '../structure/derived';
import type { Derived } from '../structure/derived';
import {
  ColumnDialog,
  ConvertTaskDialog,
  CreateIssueDialog,
  FilterDialog,
  GeneratorDialog,
  QuickTransformDialog,
  SaveViewDialog,
  ShareDialog,
  describeTransform,
} from '../structure/dialogs';
import { Grid, NEW_FOLDER, NEW_TASK, ScrollSync } from '../structure/Grid';
import { SidePanel } from '../structure/panels';
import { DebouncedInput, Icon, IconButton, Menu, MenuButton, Popover } from '../ui';
import type { MenuItem } from '../ui';

type DialogState =
  | { kind: 'generator'; parentId: string | null; existing?: { id: string; rowId: string; spec: GeneratorSpec; disabled: boolean } }
  | { kind: 'column'; columnId: string | null }
  | { kind: 'filter' }
  | { kind: 'quick' }
  | { kind: 'saveView' }
  | { kind: 'share' }
  | { kind: 'createIssue'; position: Position }
  | { kind: 'convert'; item: ItemId }
  | { kind: 'ganttSettings' }
  | { kind: 'dep'; dep: GanttDep }
  | { kind: 'marker'; marker: GanttMarker | { date: string } }
  | null;

export function StructurePage({ id }: { id: string }) {
  const open = useStructure((s) => s.open);
  const close = useStructure((s) => s.close);
  const loading = useStructure((s) => s.loading);
  const error = useStructure((s) => s.error);
  const d = useDerived();

  useEffect(() => {
    void open(id);
    return close;
  }, [id, open, close]);

  useEffect(() => {
    document.title = d ? `${d.payload.structure.name} - Lace` : 'Lace';
    return () => {
      document.title = 'Lace';
    };
  }, [d?.payload.structure.name]); // eslint-disable-line react-hooks/exhaustive-deps

  if (error && !d) {
    return (
      <main className="page-state">
        <h1>This structure cannot be opened</h1>
        <p>{error}</p>
        <a className="btn" href="#/">
          All structures
        </a>
      </main>
    );
  }
  if (!d) return <main className="page-state" aria-busy={loading} />;
  return (
    <DerivedContext.Provider value={d}>
      <Workspace d={d} />
    </DerivedContext.Provider>
  );
}

function Workspace({ d }: { d: Derived }) {
  const [dialog, setDialog] = useState<DialogState>(null);
  const [rowMenu, setRowMenu] = useState<{ rowId: string; at: { x: number; y: number } } | null>(null);
  const sync = useMemo(() => new ScrollSync(), []);
  const showGantt = useStructure((s) => s.showGantt) && d.values.gantt !== null;
  const gridWidth = useStructure((s) => s.gridWidth);
  const chartFootHeight = useStructure((s) => s.chartFootHeight);
  const panel = useStructure((s) => s.panel);
  const splitRef = useRef<HTMLDivElement>(null);
  const doc = d.payload.structure;

  const editGenerator = (rowId: string) => {
    const row = d.stage.index.byId.get(rowId);
    const item = row ? d.stage.src.local(row.item) : undefined;
    if (item?.type !== 'generator') return;
    if (!canAutomate(d.payload)) return toast('You need Automate access to change automation in this structure.', 'info');
    setDialog({ kind: 'generator', parentId: null, existing: { id: item.id, rowId, spec: item.spec, disabled: Boolean(item.disabled) } });
  };

  const addFolder = () => void useStructure.getState().ops([{ op: 'addFolder', name: NEW_FOLDER, ...insertPosition(d) }], { quiet: true });
  const addTask = () => void useStructure.getState().ops([{ op: 'addTask', fields: { summary: NEW_TASK }, ...insertPosition(d) }], { quiet: true });
  const addIssue = () => {
    const blocker = rearrangeBlocker(d);
    if (blocker) return toast(blocker, 'info');
    setDialog({ kind: 'createIssue', position: insertPosition(d) });
  };
  /** Automation goes at the top, or inside the focused row when that row was placed by hand. */
  const addAutomation = (inside: string | null) => setDialog({ kind: 'generator', parentId: inside });

  // Page-level shortcuts, active when focus is not in a text field.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t.closest('input, textarea, select, [contenteditable], .dialog')) return;
      if (e.key === 'Insert') {
        e.preventDefault();
        addIssue();
      } else if (e.key === '/' && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        document.querySelector<HTMLInputElement>('.filterbar input')?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const startSplit = (e: React.PointerEvent) => {
    e.preventDefault();
    const left = splitRef.current?.getBoundingClientRect().left ?? 0;
    const total = splitRef.current?.clientWidth ?? 1200;
    const move = (ev: PointerEvent) => useStructure.setState({ gridWidth: Math.max(240, Math.min(total - 200, Math.round(ev.clientX - left))) });
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      useStructure.getState().set({ gridWidth: useStructure.getState().gridWidth });
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  const rowMenuItems = (rowId: string): MenuItem[] => {
    const row = d.stage.index.byId.get(rowId);
    if (!row) return [];
    const s = useStructure.getState();
    const type = itemType(row.item);
    const editable = canEdit(d.payload);
    const hasChildren = (d.stage.index.children.get(rowId) ?? []).length > 0;
    if (type === 'generator') {
      const item = d.stage.src.local(row.item);
      const disabled = item?.type === 'generator' && Boolean(item.disabled);
      return [
        { label: 'Change rule', icon: 'settings', disabled: !canAutomate(d.payload), onSelect: () => editGenerator(rowId) },
        { label: disabled ? 'Resume rule' : 'Pause rule', disabled: !canAutomate(d.payload), onSelect: () => void s.ops([{ op: 'updateGenerator', id: itemLocalId(row.item), disabled: !disabled }]) },
        { label: 'Remove rule', icon: 'trash', danger: true, disabled: !canAutomate(d.payload), onSelect: () => void s.ops([{ op: 'remove', rowIds: [rowId] }]) },
      ];
    }
    const items: MenuItem[] = [];
    if (type !== 'group') items.push({ label: 'Open details', icon: 'panel', hint: 'Space', onSelect: () => s.set({ panel: { kind: 'details', item: row.item } }) });
    if (editable) {
      items.push({ label: '', separator: true });
      items.push({ label: 'New Jira issue here', icon: 'plus', hint: 'Ins', onSelect: addIssue });
      // One level down in Jira's hierarchy: an epic under an initiative, a story in an epic, a sub-task of a story.
      const rowType = type === 'issue' ? (d.stage.src.fieldValue(row.item, 'issuetype') as { level: number; subtask: boolean } | null) : null;
      const childTypes = rowType && !rowType.subtask ? [...new Set(d.meta.issueTypes.filter((t) => (t.subtask ? -1 : t.level) === rowType.level - 1).map((t) => t.name))] : [];
      if (childTypes.length) {
        items.push({
          label: `New ${childTypes.length === 1 ? childTypes[0] : 'issue'} inside`,
          icon: 'plus',
          onSelect: () => {
            const blocker = rearrangeBlocker(d);
            if (blocker) return toast(blocker, 'info');
            setDialog({ kind: 'createIssue', position: { parentId: rowId } });
          },
        });
      }
      items.push({ label: 'New folder here', icon: 'folder', onSelect: addFolder });
      items.push({ label: 'New task here', onSelect: addTask });
      if (canAutomate(d.payload) && !row.origin && type !== 'group') items.push({ label: 'Add automation inside this row', icon: 'bolt', onSelect: () => addAutomation(rowId) });
      items.push({ label: '', separator: true });
      items.push({ label: 'Move up', icon: 'up', hint: 'Alt ↑', onSelect: () => void nudgeSelection(d, 'up') });
      items.push({ label: 'Move down', icon: 'down', hint: 'Alt ↓', onSelect: () => void nudgeSelection(d, 'down') });
      items.push({ label: 'Indent', icon: 'indent', hint: 'Alt →', onSelect: () => void nudgeSelection(d, 'indent') });
      items.push({ label: 'Outdent', icon: 'outdent', hint: 'Alt ←', onSelect: () => void nudgeSelection(d, 'outdent') });
      items.push({ label: '', separator: true });
      items.push({ label: 'Cut', icon: 'scissors', hint: 'Ctrl X', onSelect: () => copySelection(d, 'cut') });
      items.push({ label: 'Copy', icon: 'copy', hint: 'Ctrl C', onSelect: () => copySelection(d, 'copy') });
      items.push({ label: 'Paste', icon: 'clipboard', hint: 'Ctrl V', disabled: !s.clipboard, onSelect: () => void paste(d) });
    }
    if (hasChildren) {
      items.push({ label: '', separator: true });
      items.push({
        label: 'Expand everything inside',
        onSelect: () => {
          const inside = new Set([rowId, ...descend(d, rowId)]);
          s.setCollapsed([...s.collapsed].filter((x) => !inside.has(x)));
        },
      });
      items.push({ label: 'Collapse everything inside', onSelect: () => s.setCollapsed([...s.collapsed, rowId, ...descend(d, rowId).filter((x) => (d.stage.index.children.get(x) ?? []).length > 0)]) });
    }
    if (editable) {
      items.push({ label: '', separator: true });
      if (type === 'task') items.push({ label: 'Turn into a Jira issue', onSelect: () => setDialog({ kind: 'convert', item: row.item }) });
      items.push({
        label: type === 'issue' ? 'Remove from structure' : type === 'group' ? 'Remove' : 'Delete',
        icon: 'trash',
        hint: 'Del',
        danger: true,
        disabled: type === 'group',
        onSelect: () => void removeSelection(d),
      });
    }
    return items;
  };

  return (
    <div className="workspace">
      <Toolbar d={d} setDialog={setDialog} addIssue={addIssue} addFolder={addFolder} addTask={addTask} />
      <FilterBar d={d} setDialog={setDialog} />
      <div className="work-main">
        <div className="split" ref={splitRef}>
          <div className="split-grid" style={showGantt ? ({ width: gridWidth, flex: 'none', '--grid-foot': `${chartFootHeight}px` } as CSSProperties) : undefined}>
            <Grid
              d={d}
              sync={sync}
              slave={showGantt}
              onRowMenu={(rowId, at) => {
                const s = useStructure.getState();
                if (!s.selection.has(rowId)) s.setSelection([rowId], rowId);
                setRowMenu({ rowId, at });
              }}
              onEditColumn={(columnId) => setDialog({ kind: 'column', columnId })}
              onEditGenerator={editGenerator}
            />
            {showGantt && chartFootHeight > 0 && <div className="split-grid-foot" style={{ height: chartFootHeight }} aria-hidden="true" />}
          </div>
          {showGantt && (
            <>
              <div className="splitter" role="separator" aria-orientation="vertical" aria-label="Resize the grid" onPointerDown={startSplit} />
              <Timeline d={d} sync={sync} onEditDep={(dep) => setDialog({ kind: 'dep', dep })} onEditMarker={(marker) => setDialog({ kind: 'marker', marker })} />
            </>
          )}
        </div>
        {panel && <SidePanel d={d} onConvertTask={(item) => setDialog({ kind: 'convert', item })} />}
      </div>
      <StatusBar d={d} />

      {rowMenu && <Menu anchor={rowMenu.at} items={rowMenuItems(rowMenu.rowId)} onClose={() => setRowMenu(null)} />}
      {dialog?.kind === 'generator' && <GeneratorDialog d={d} parentId={dialog.parentId} existing={dialog.existing} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'column' && <ColumnDialog d={d} columnId={dialog.columnId} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'filter' && <FilterDialog onClose={() => setDialog(null)} />}
      {dialog?.kind === 'quick' && <QuickTransformDialog d={d} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'saveView' && <SaveViewDialog onClose={() => setDialog(null)} />}
      {dialog?.kind === 'share' && <ShareDialog d={d} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'createIssue' && <CreateIssueDialog d={d} position={dialog.position} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'convert' && <ConvertTaskDialog d={d} item={dialog.item} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'ganttSettings' && <GanttSettingsDialog d={d} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'dep' && <DependencyDialog d={d} dep={dialog.dep} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'marker' && <MarkerDialog d={d} marker={dialog.marker} onClose={() => setDialog(null)} />}
    </div>
  );
}

function descend(d: Derived, rowId: string): string[] {
  const out: string[] = [];
  const walk = (id: string) => {
    for (const child of d.stage.index.children.get(id) ?? []) {
      out.push(child);
      walk(child);
    }
  };
  walk(rowId);
  return out;
}

// ---------------------------------------------------------------------------
// Toolbar
// ---------------------------------------------------------------------------

interface BarProps {
  d: Derived;
  setDialog: (dialog: DialogState) => void;
}

function Toolbar({ d, setDialog, addIssue, addFolder, addTask }: BarProps & { addIssue: () => void; addFolder: () => void; addTask: () => void }) {
  const doc = d.payload.structure;
  const views = useApp((s) => s.views);
  const session = useApp((s) => s.session)!;
  const viewId = useStructure((s) => s.viewId);
  const viewDirty = useStructure((s) => s.viewDirty);
  const columns = useStructure((s) => s.columns);
  const automationMode = useStructure((s) => s.automationMode);
  const showGantt = useStructure((s) => s.showGantt);
  const panel = useStructure((s) => s.panel);
  const rowHeight = useStructure((s) => s.rowHeight);
  const busy = useStructure((s) => s.busy);
  const gantt = useStructure((s) => s.gantt);
  const s = useStructure.getState();
  const editable = canEdit(d.payload);
  const automate = canAutomate(d.payload);
  const control = canControl(d.payload);
  const view = views.find((v) => v.id === viewId);
  const ruleCount = Object.values(doc.items).filter((i) => i.type === 'generator').length;
  const model = d.values.gantt;
  const today = toDay(todayIso(new Date(d.input.now)));
  const focus = useStructure((st) => st.focus);
  const focusRow = focus ? d.stage.index.byId.get(focus) : undefined;

  const togglePanel = (kind: 'search' | 'history' | 'info') => s.set({ panel: panel?.kind === kind ? null : { kind } });
  const toggleDetails = () => {
    if (panel?.kind === 'details') return s.set({ panel: null });
    const item = focusRow?.item;
    if (item && ['issue', 'task', 'folder'].includes(itemType(item))) s.set({ panel: { kind: 'details', item } });
    else toast('Select a row to see its details.', 'info');
  };

  const exportTable = () => buildExportTable({ title: doc.name, rows: d.stage.rows, stage: d.stage, values: d.values, columns, meta: d.meta });
  const file = safeFilename(doc.name);
  const guard = (work: () => void) => () => {
    try {
      work();
    } catch (err) {
      toast(`The export failed: ${errorMessage(err)}`, 'error');
    }
  };

  const viewItems = (): MenuItem[] => [
    ...views.map((v) => ({ label: v.name, checked: v.id === viewId && !viewDirty, hint: v.builtIn ? '' : v.shared ? 'shared' : 'yours', onSelect: () => s.setView(v) })),
    { label: '', separator: true },
    {
      label: view && !view.builtIn && view.ownerId === session.user.id ? `Save changes to "${view.name}"` : 'Save changes',
      disabled: !viewDirty || !view || view.builtIn || view.ownerId !== session.user.id,
      onSelect: () =>
        void api.updateView(view!.id, { columns }).then(
          async (saved) => {
            await useApp.getState().reloadViews();
            s.markViewSaved(saved);
            toast(`View "${saved.name}" saved.`, 'success');
          },
          (err) => toast(errorMessage(err), 'error'),
        ),
    },
    { label: 'Save as a new view', onSelect: () => setDialog({ kind: 'saveView' }) },
    { label: 'Discard my column changes', disabled: !viewDirty || !view, onSelect: () => view && s.setView(view) },
    {
      label: 'Delete this view',
      danger: true,
      disabled: !view || view.builtIn || view.ownerId !== session.user.id,
      onSelect: () =>
        void api.deleteView(view!.id).then(
          async () => {
            await useApp.getState().reloadViews();
            const next = useApp.getState().views[0];
            if (next) s.setView(next);
          },
          (err) => toast(errorMessage(err), 'error'),
        ),
    },
    { label: 'Row height', heading: true },
    { label: 'Compact', checked: rowHeight === 26, onSelect: () => s.set({ rowHeight: 26 }) },
    { label: 'Regular', checked: rowHeight === 30, onSelect: () => s.set({ rowHeight: 30 }) },
    { label: 'Roomy', checked: rowHeight === 38, onSelect: () => s.set({ rowHeight: 38 }) },
  ];

  const check = (label: string, key: keyof typeof gantt): MenuItem => ({ label, checked: Boolean(gantt[key]), onSelect: () => s.setGantt({ [key]: !gantt[key] }) });
  const ganttItems = (): MenuItem[] => [
    { label: 'Show', heading: true },
    check('Dependencies', 'showDependencies'),
    check('Critical path', 'showCritical'),
    check('Baseline', 'showBaseline'),
    check('Progress', 'showProgress'),
    check('Overdue tasks', 'showOverdue'),
    check('Names beside bars', 'showLabels'),
    check('Workload by person', 'showWorkload'),
    { label: 'Plan', heading: true },
    { label: 'Save a baseline of every task', disabled: !editable, onSelect: () => void setBaseline(d, null) },
    { label: 'Clear the baseline', disabled: !editable, onSelect: () => void setBaseline(d, null, true) },
    { label: 'Add a marker', icon: 'flag', disabled: !editable, onSelect: () => setDialog({ kind: 'marker', marker: { date: todayIso(new Date(d.input.now)) } }) },
    ...(model && model.unsynced.size > 0 ? [{ label: `Write ${model.unsynced.size} parent date ${model.unsynced.size === 1 ? 'range' : 'ranges'} to Jira`, disabled: !editable, onSelect: () => void syncRollups(d) }] : []),
    { label: '', separator: true },
    { label: 'Schedule overview', icon: 'info', onSelect: () => s.set({ panel: { kind: 'info' } }) },
    { label: 'Gantt settings', icon: 'settings', disabled: !control, onSelect: () => setDialog({ kind: 'ganttSettings' }) },
  ];

  const zoomTo = (zoom: number) => s.setGantt({ zoom: Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, zoom)) });
  const fit = () => {
    if (!model) return;
    let min = Infinity;
    let max = -Infinity;
    for (const t of model.tasks.values()) {
      if (t.start !== null && t.start < min) min = t.start;
      if (t.end !== null && t.end > max) max = t.end;
    }
    const width = document.querySelector<HTMLElement>('.timeline')?.clientWidth ?? 900;
    if (min > max) return;
    const zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, (width - 80) / (max - min + 8)));
    s.setGantt({ zoom });
    const origin = timelineRange(model, doc.gantt.markers, today).origin;
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const el = document.querySelector<HTMLElement>('.timeline');
      if (el) el.scrollLeft = Math.max(0, (min - 3 - origin) * zoom);
    }));
  };

  return (
    <div className="toolbar" role="toolbar" aria-label="Structure">
      <div className="tb-title">
        <a href="#/" className="icon-btn" title="All structures" aria-label="All structures">
          <Icon name="home" />
        </a>
        <h1 title={doc.description || doc.name}>{doc.name}</h1>
        {doc.archived && <span className="badge">Archived</span>}
        {!doc.archived && !editable && <span className="badge">View only</span>}
        {busy > 0 && <span className="saving">Saving…</span>}
      </div>

      <div className="tb-group">
        <MenuButton
          className="btn btn-primary"
          icon="plus"
          label="Add"
          disabled={!editable}
          items={[
            { label: 'New Jira issue', icon: 'plus', hint: 'Ins', onSelect: addIssue },
            { label: 'Existing issues from Jira', icon: 'search', onSelect: () => s.set({ panel: { kind: 'search' } }) },
            { label: 'Folder', icon: 'folder', onSelect: addFolder },
            { label: 'Task kept in this structure', onSelect: addTask },
            { label: '', separator: true },
            { label: 'Automation rule', icon: 'bolt', disabled: !automate, onSelect: () => setDialog({ kind: 'generator', parentId: null }) },
            ...(focusRow && !focusRow.origin && ['folder', 'issue'].includes(itemType(focusRow.item))
              ? [{ label: 'Automation rule inside the selected row', icon: 'bolt' as const, disabled: !automate, onSelect: () => setDialog({ kind: 'generator', parentId: focusRow.id }) }]
              : []),
          ]}
        />
        <button
          type="button"
          className={`btn${automationMode ? ' is-active' : ''}`}
          aria-pressed={automationMode}
          title="Show the automation rules as rows, to change or remove them"
          onClick={() => s.set({ automationMode: !automationMode })}
        >
          <Icon name="bolt" />
          <span>Automation</span>
          {ruleCount > 0 && <span className="count">{ruleCount}</span>}
        </button>
        <IconButton icon="undo" label="Undo (Ctrl+Z)" disabled={!editable} onClick={() => void undoLast(d)} />
        <IconButton icon="redo" label="Redo (Ctrl+Y)" disabled={!editable} onClick={() => void undoLast(d, true)} />
      </div>

      <div className="tb-group">
        <MenuButton
          icon="expandAll"
          title="Expand and collapse"
          className="icon-btn"
          items={[
            { label: 'Expand everything', onSelect: () => expandToLevel(d, 0) },
            { label: 'Collapse everything', onSelect: () => expandToLevel(d, 1) },
            { label: 'Show down to level 2', onSelect: () => expandToLevel(d, 2) },
            { label: 'Show down to level 3', onSelect: () => expandToLevel(d, 3) },
            { label: 'Show down to level 4', onSelect: () => expandToLevel(d, 4) },
          ]}
        />
        <MenuButton label={view ? `${view.name}${viewDirty ? ' *' : ''}` : 'View'} icon="columns" title="Views: saved sets of columns" items={viewItems} />
        <IconButton icon="plus" label="Add a column" onClick={() => setDialog({ kind: 'column', columnId: null })} />
      </div>

      {doc.gantt.enabled ? (
        <div className="tb-group">
          <button type="button" className={`btn${showGantt ? ' is-active' : ''}`} aria-pressed={showGantt} onClick={() => s.set({ showGantt: !showGantt })}>
            <Icon name="gantt" />
            <span>Chart</span>
          </button>
          {showGantt && (
            <>
              <IconButton icon="zoomOut" label="Zoom out" onClick={() => zoomTo(gantt.zoom / 1.5)} />
              <MenuButton
                className="btn btn-quiet"
                label={ZOOM_PRESETS.reduce((best, p) => (Math.abs(Math.log(p.zoom / gantt.zoom)) < Math.abs(Math.log(best.zoom / gantt.zoom)) ? p : best)).name}
                title="Time scale"
                items={[...ZOOM_PRESETS.map((p) => ({ label: p.name, onSelect: () => zoomTo(p.zoom) })), { label: '', separator: true }, { label: 'Fit the whole plan', icon: 'fit' as const, onSelect: fit }]}
              />
              <IconButton icon="zoomIn" label="Zoom in" onClick={() => zoomTo(gantt.zoom * 1.5)} />
              <button type="button" className="btn btn-quiet" onClick={() => model && scrollTimelineTo(today, timelineRange(model, doc.gantt.markers, today).origin, gantt.zoom)}>
                Today
              </button>
              <MenuButton icon="settings" title="Chart options" className="icon-btn" items={ganttItems} />
            </>
          )}
        </div>
      ) : (
        control && (
          <div className="tb-group">
            <button type="button" className="btn" onClick={() => setDialog({ kind: 'ganttSettings' })}>
              <Icon name="gantt" />
              <span>Plan as a Gantt chart</span>
            </button>
          </div>
        )
      )}

      <div className="tb-end">
        <MenuButton
          icon="download"
          label="Export"
          align="right"
          items={[
            { label: 'Excel workbook', hint: '.xlsx', onSelect: guard(() => downloadBytes(`${file}.xlsx`, toXlsx(exportTable()), MIME.xlsx)) },
            { label: 'CSV', hint: '.csv', onSelect: guard(() => downloadBytes(`${file}.csv`, toCsv(exportTable()), MIME.csv)) },
            {
              label: 'Microsoft Project',
              hint: '.xml',
              disabled: !model,
              onSelect: guard(() => downloadBytes(`${file}.xml`, toMsProjectXml({ title: doc.name, rows: d.stage.rows, stage: d.stage, model: model!, progress: d.values.progress }), MIME.xml)),
            },
            { label: '', separator: true },
            {
              label: 'Print or save as PDF',
              onSelect: guard(() => {
                const html = printHtml({ title: doc.name, rows: d.rows, stage: d.stage, values: d.values, columns, meta: d.meta, today });
                if (!openPrintView(html)) toast('The browser blocked the print window. Allow pop-ups for this page and try again.', 'error');
              }),
            },
          ]}
        />
        <IconButton icon="panel" label="Details of the selected row (Space)" active={panel?.kind === 'details'} onClick={toggleDetails} />
        <IconButton icon="history" label="History" active={panel?.kind === 'history'} onClick={() => togglePanel('history')} />
        <MenuButton
          icon="more"
          title="More"
          className="icon-btn"
          align="right"
          items={[
            { label: 'Structure settings and sharing', icon: 'users', disabled: !control, onSelect: () => setDialog({ kind: 'share' }) },
            { label: 'Refresh from Jira now', icon: 'refresh', onSelect: () => void s.refresh(true).then(() => toast('Up to date.', 'success')) },
            { label: 'Make a copy', icon: 'copy', onSelect: () => void api.copyStructure(doc.id).then((copy) => (location.hash = `#/s/${copy.id}`), (err) => toast(errorMessage(err), 'error')) },
            ...(atLeast(d.payload.access, 'control')
              ? [{ label: doc.archived ? 'Restore from archive' : 'Archive (make read-only)', onSelect: () => void s.run(async () => void (await api.updateStructure(doc.id, { archived: !doc.archived }))).then(() => s.refresh(true)) }]
              : []),
          ]}
        />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Search, quick filters and active transformations
// ---------------------------------------------------------------------------

const SEARCH_PLACEHOLDER: Record<SearchMode, string> = {
  text: 'Find by summary or key',
  jql: 'JQL, e.g. assignee = currentUser() AND status != Done',
  sjql: 'Position, e.g. leaf and descendant of [type = Epic]',
};

const groupable = (f: FieldDef) => !['text', 'links', 'parent', 'datetime', 'duration'].includes(f.kind) && f.id !== 'summary';

function FilterBar({ d, setDialog }: BarProps) {
  const search = useStructure((s) => s.search);
  const transforms = useStructure((s) => s.transforms);
  const activeQuick = useStructure((s) => s.activeQuick);
  const columns = useStructure((s) => s.columns);
  const [mode, setMode] = useState<SearchMode>(search?.mode ?? 'text');
  const [warnAnchor, setWarnAnchor] = useState<HTMLElement | null>(null);
  const s = useStructure.getState();
  const quick = d.payload.structure.quickTransforms;
  const problems = [...d.payload.warnings, ...d.stage.problems];
  const fields = useMemo(() => d.meta.fields.filter(groupable).sort((a, b) => a.name.localeCompare(b.name)), [d.meta]);
  const editable = canEdit(d.payload);

  const setText = (text: string) => s.setSearch(text.trim() ? { mode, text, filter: search?.filter ?? false } : null);

  return (
    <div className="filterbar">
      <div className="searchbar">
        <select
          value={mode}
          aria-label="Search by"
          onChange={(e) => {
            const next = e.target.value as SearchMode;
            setMode(next);
            if (search) s.setSearch({ ...search, mode: next });
          }}
        >
          <option value="text">Text</option>
          <option value="jql">JQL</option>
          <option value="sjql">Position</option>
        </select>
        <DebouncedInput value={search?.text ?? ''} onChange={setText} placeholder={SEARCH_PLACEHOLDER[mode]} delay={mode === 'text' ? 150 : 500} ariaLabel="Search this structure" />
        {search && (
          <>
            <span className="search-count">{d.stage.matchCount === null ? '' : `${d.stage.matchCount} found`}</span>
            <label className="check" title="Hide rows that do not match, keeping the parents of those that do">
              <input type="checkbox" checked={search.filter} onChange={(e) => s.setSearch({ ...search, filter: e.target.checked })} />
              Hide the rest
            </label>
            <IconButton icon="x" label="Clear search" onClick={() => s.setSearch(null)} />
          </>
        )}
      </div>

      <div className="chips-row">
        {quick.map((q) => (
          <button key={q.id} type="button" className={`chip-btn${activeQuick.includes(q.id) ? ' is-on' : ''}`} aria-pressed={activeQuick.includes(q.id)} onClick={() => s.toggleQuick(q.id)} title={q.transforms.map((t) => describeTransform(t, d.meta, columns)).join('; ')}>
            {q.name}
          </button>
        ))}
        {transforms.map((t, i) => (
          <span key={i} className="chip chip-active">
            {describeTransform(t, d.meta, columns)}
            <button type="button" aria-label="Remove" onClick={() => s.setTransforms(transforms.filter((_, k) => k !== i))}>
              <Icon name="x" size={12} />
            </button>
          </span>
        ))}
        <MenuButton
          className="btn btn-quiet"
          icon="group"
          label="Group"
          title="Group what you see by a field"
          items={() => fields.map((f) => ({ label: f.name, checked: transforms.some((t) => t.kind === 'group-field' && t.fieldId === f.id), onSelect: () => s.setTransforms(transforms.some((t) => t.kind === 'group-field' && t.fieldId === f.id) ? transforms.filter((t) => !(t.kind === 'group-field' && t.fieldId === f.id)) : [...transforms, { kind: 'group-field', fieldId: f.id }]) }))}
        />
        <button type="button" className="btn btn-quiet" onClick={() => setDialog({ kind: 'filter' })}>
          <Icon name="filter" />
          <span>Filter</span>
        </button>
        {transforms.some((t) => t.kind !== 'sort-column') && editable && (
          <button type="button" className="btn btn-quiet" onClick={() => setDialog({ kind: 'quick' })} title="Keep these as a button for everyone using this structure">
            Save as quick filter
          </button>
        )}
        {quick.length > 0 && editable && (
          <MenuButton
            className="icon-btn"
            icon="more"
            title="Manage quick filters"
            items={quick.map((q) => ({ label: `Delete "${q.name}"`, danger: true, onSelect: () => void s.saveQuickTransforms(quick.filter((x) => x.id !== q.id)) }))}
          />
        )}
        {(transforms.length > 0 || activeQuick.length > 0) && (
          <button
            type="button"
            className="link"
            onClick={() => {
              s.setTransforms([]);
              for (const id of activeQuick) s.toggleQuick(id);
            }}
          >
            Clear all
          </button>
        )}
      </div>

      {problems.length > 0 && (
        <button type="button" className="warn-btn" onClick={(e) => setWarnAnchor(e.currentTarget)}>
          <Icon name="warning" />
          {problems.length === 1 ? '1 problem' : `${problems.length} problems`}
        </button>
      )}
      {warnAnchor && (
        <Popover anchor={warnAnchor} onClose={() => setWarnAnchor(null)} className="warn-pop" align="right">
          <ul>
            {problems.map((p, i) => (
              <li key={i}>{p}</li>
            ))}
          </ul>
        </Popover>
      )}
    </div>
  );
}

function StatusBar({ d }: { d: Derived }) {
  const selection = useStructure((s) => s.selection);
  const clipboard = useStructure((s) => s.clipboard);
  const total = d.stage.rows.filter((r) => itemType(r.item) !== 'generator').length;
  const issues = new Set(d.stage.rows.filter((r) => itemType(r.item) === 'issue').map((r) => r.item)).size;
  const hidden = d.stage.rows.length - d.rows.length;
  return (
    <footer className="statusbar">
      <span>
        {total} {total === 1 ? 'row' : 'rows'}, {issues} {issues === 1 ? 'issue' : 'issues'}
        {hidden > 0 ? `, ${hidden} inside collapsed rows` : ''}
      </span>
      {selection.size > 1 && <span>{selection.size} selected</span>}
      {clipboard && (
        <span>
          {clipboard.rowIds.length} {clipboard.mode === 'cut' ? 'cut' : 'copied'}: select a row and press Ctrl+V
        </span>
      )}
      <span className="statusbar-end">Drag rows to rearrange. Double-click a cell to edit. Right-click for more.</span>
    </footer>
  );
}
