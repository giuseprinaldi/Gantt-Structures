/**
 * The Gantt chart: a time axis with a bar per row, dependency lines between
 * bars, and direct manipulation (move, resize, connect, draw).
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, PointerEvent as ReactPointerEvent } from 'react';
import { formatDate, fromDay, toDay, todayIso } from '../../shared/dates';
import { criticalPath } from '../../shared/gantt';
import type { TaskDates, TaskEdit } from '../../shared/gantt';
import { DEPENDENCY_LABELS, MODE_LABELS, planEdits } from '../../shared/gantt/model';
import type { GanttDep, GanttModel, GanttTask } from '../../shared/gantt/model';
import type { DependencyType, GanttMarker, ScheduleMode, Status } from '../../shared/types';
import { issueKeyOf } from '../../shared/values';
import { useSize } from '../hooks';
import { canEdit, toast, useStructure } from '../store';
import type { Derived } from '../structure/derived';
import { BOTTOM_PAD, HEADER_HEIGHT } from '../structure/Grid';
import type { ScrollSync } from '../structure/Grid';
import { Icon, Menu } from '../ui';
import type { MenuItem } from '../ui';
import { applyEdits, createDependency, setBaseline, setTaskMeta } from './actions';
import { MAX_ZOOM, MIN_ZOOM, scaleFor, ticks } from './scale';
import { Workload } from './Workload';

const OVERSCAN = 8;

export const BAR_COLORS: { key: string; name: string }[] = [
  { key: 'red', name: 'Red' },
  { key: 'orange', name: 'Orange' },
  { key: 'yellow', name: 'Yellow' },
  { key: 'green', name: 'Green' },
  { key: 'teal', name: 'Teal' },
  { key: 'blue', name: 'Blue' },
  { key: 'purple', name: 'Purple' },
  { key: 'grey', name: 'Grey' },
];

interface Drag {
  kind: 'move' | 'start' | 'end' | 'draw' | 'link';
  taskId: string;
  x0: number;
  y0: number;
  day0: number;
  origStart: number | null;
  origEnd: number | null;
  /** For a link drag: which end of the source bar it leaves from. */
  side: 'start' | 'end';
  moved: boolean;
  edits: TaskEdit[];
  lastKey: string;
}

export interface TimelineProps {
  d: Derived;
  sync: ScrollSync;
  onEditDep: (dep: GanttDep) => void;
  onEditMarker: (marker: GanttMarker | { date: string }) => void;
}

export function timelineRange(model: GanttModel, markers: GanttMarker[], today: number): { origin: number; end: number } {
  let min = today;
  let max = today;
  for (const t of model.tasks.values()) {
    for (const v of [t.start, t.end, t.baselineStart, t.baselineEnd]) {
      if (v === null) continue;
      if (v < min) min = v;
      if (v > max) max = v;
    }
  }
  for (const m of markers) {
    const day = toDay(m.date);
    if (day < min) min = day;
    if (day > max) max = day;
  }
  return { origin: min - 28, end: max + 90 };
}

export function Timeline({ d, sync, onEditDep, onEditMarker }: TimelineProps) {
  const model = d.values.gantt!;
  const config = d.payload.structure.gantt;
  const rowHeight = useStructure((s) => s.rowHeight);
  const view = useStructure((s) => s.gantt);
  const selection = useStructure((s) => s.selection);
  const zoom = view.zoom;

  const [scrollerRef, size] = useSize<HTMLDivElement>();
  const bodyRef = useRef<HTMLDivElement>(null);
  const [scroll, setScroll] = useState({ top: 0, left: 0 });
  const [preview, setPreview] = useState<Map<string, TaskDates> | null>(null);
  const [linkLine, setLinkLine] = useState<{ x1: number; y1: number; x2: number; y2: number } | null>(null);
  const [barMenu, setBarMenu] = useState<{ taskId: string; at: { x: number; y: number } } | null>(null);
  const drag = useRef<Drag | null>(null);
  const dRef = useRef(d);
  dRef.current = d;

  const today = useMemo(() => toDay(todayIso(new Date(d.input.now))), [d.input.now]);
  const range = useMemo(() => timelineRange(model, config.markers, today), [model, config.markers, today]);
  const origin = range.origin;
  const days = Math.max(range.end - origin, Math.ceil((size.width || 1200) / zoom) + 30);
  const totalWidth = days * zoom;
  const x = (day: number) => (day - origin) * zoom;

  useEffect(() => (scrollerRef.current ? sync.register(scrollerRef.current) : undefined), [sync, scrollerRef]);

  // Start with today a quarter of the way in; keep the centre date fixed when zooming.
  const placed = useRef<{ zoom: number; origin: number } | null>(null);
  useLayoutEffect(() => {
    const el = scrollerRef.current;
    if (!el || !size.width) return;
    const prev = placed.current;
    if (!prev) el.scrollLeft = Math.max(0, (today - origin) * zoom - size.width * 0.25);
    else if (prev.zoom !== zoom || prev.origin !== origin) {
      const centreDay = prev.origin + (el.scrollLeft + size.width / 2) / prev.zoom;
      el.scrollLeft = Math.max(0, (centreDay - origin) * zoom - size.width / 2);
    }
    placed.current = { zoom, origin };
  }, [zoom, origin, size.width, today, scrollerRef]);

  // Ctrl + wheel zooms. React attaches wheel listeners passively, so this one is added by hand.
  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const s = useStructure.getState();
      s.setGantt({ zoom: Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, s.gantt.zoom * (e.deltaY < 0 ? 1.2 : 1 / 1.2))) });
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [scrollerRef]);

  const critical = useMemo(() => (view.showCritical ? criticalPath(model.input) : null), [view.showCritical, model]);

  const first = Math.max(0, Math.floor(scroll.top / rowHeight) - OVERSCAN);
  const last = Math.min(d.rows.length, Math.ceil((scroll.top + size.height) / rowHeight) + OVERSCAN);
  const fromDayVisible = origin + Math.floor(scroll.left / zoom) - 2;
  const toDayVisible = origin + Math.ceil((scroll.left + (size.width || 1200)) / zoom) + 2;

  const scale = scaleFor(zoom);
  const topTicks = useMemo(() => ticks(scale.top, fromDayVisible, toDayVisible, 'top', zoom), [scale.top, fromDayVisible, toDayVisible, zoom]);
  const bottomTicks = useMemo(() => ticks(scale.bottom, fromDayVisible, toDayVisible, 'bottom', zoom), [scale.bottom, fromDayVisible, toDayVisible, zoom]);

  // Runs of non-working days, drawn as shaded columns when days are wide enough to tell apart.
  const offDays = useMemo(() => {
    if (zoom < 5) return [];
    const runs: { start: number; length: number }[] = [];
    for (let day = fromDayVisible; day <= toDayVisible; day++) {
      if (model.calendar.isWorking(day)) continue;
      const lastRun = runs[runs.length - 1];
      if (lastRun && lastRun.start + lastRun.length === day) lastRun.length++;
      else runs.push({ start: day, length: 1 });
    }
    return runs;
  }, [zoom, fromDayVisible, toDayVisible, model.calendar]);

  const datesOf = (task: GanttTask): TaskDates => preview?.get(task.id) ?? { start: task.start, end: task.end };
  const editable = canEdit(d.payload);
  const barH = Math.max(10, rowHeight - 14);
  const barTop = (rowHeight - barH) / 2;

  // -- pointer interactions ---------------------------------------------------

  const dayAt = (clientX: number) => origin + Math.floor((clientX - (bodyRef.current?.getBoundingClientRect().left ?? 0)) / zoom);

  const beginDrag = (e: ReactPointerEvent, kind: Drag['kind'], task: GanttTask, side: 'start' | 'end' = 'end') => {
    if (e.button !== 0 || !editable) return;
    e.preventDefault();
    e.stopPropagation();
    drag.current = { kind, taskId: task.id, x0: e.clientX, y0: e.clientY, day0: dayAt(e.clientX), origStart: task.start, origEnd: task.end, side, moved: false, edits: [], lastKey: '' };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const onMove = (e: PointerEvent) => {
    const g = drag.current;
    if (!g) return;
    if (!g.moved && Math.abs(e.clientX - g.x0) + Math.abs(e.clientY - g.y0) < 4) return;
    g.moved = true;
    if (g.kind === 'link') {
      const rect = bodyRef.current!.getBoundingClientRect();
      const cur = dRef.current;
      const task = cur.values.gantt!.tasks.get(g.taskId)!;
      const rowId = task.rowIds.find((id) => cur.rowIndex.has(id));
      const i = rowId ? cur.rowIndex.get(rowId)! : 0;
      const sx = g.side === 'end' ? x((task.end ?? task.start ?? 0) + (task.milestone ? 0 : 1)) : x(task.start ?? 0);
      setLinkLine({ x1: sx, y1: i * rowHeight + rowHeight / 2, x2: e.clientX - rect.left, y2: e.clientY - rect.top });
      return;
    }
    const delta = Math.round((e.clientX - g.x0) / zoom);
    const day = dayAt(e.clientX);
    const key = g.kind === 'draw' ? `d${day}` : `m${delta}`;
    if (key === g.lastKey) return;
    g.lastKey = key;
    let edit: TaskEdit;
    if (g.kind === 'move') edit = { id: g.taskId, kind: 'move', start: (g.origStart ?? g.day0) + delta };
    else if (g.kind === 'start') edit = { id: g.taskId, kind: 'set', start: Math.min(g.origStart! + delta, g.origEnd!), end: g.origEnd };
    else if (g.kind === 'end') edit = { id: g.taskId, kind: 'set', start: g.origStart, end: Math.max(g.origEnd! + delta, g.origStart!) };
    else edit = { id: g.taskId, kind: 'set', start: Math.min(g.day0, day), end: Math.max(g.day0, day) };
    g.edits = [edit];
    const result = planEdits(dRef.current.values.gantt!, g.edits);
    setPreview(result.changes.size ? result.changes : null);
  };

  const onUp = (e: PointerEvent) => {
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    const g = drag.current;
    drag.current = null;
    setLinkLine(null);
    if (!g || !g.moved) {
      setPreview(null);
      return;
    }
    const cur = dRef.current;
    if (g.kind === 'link') {
      const hit = (document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null)?.closest<HTMLElement>('[data-task]');
      const target = hit?.dataset.task;
      if (!hit || !target || target === g.taskId) return;
      const rect = hit.getBoundingClientRect();
      const targetSide = e.clientX - rect.left < rect.width / 2 ? 'start' : 'end';
      const type: DependencyType = g.side === 'end' ? (targetSide === 'start' ? 'FS' : 'FF') : targetSide === 'start' ? 'SS' : 'SF';
      void createDependency(cur, g.taskId, target, type);
      return;
    }
    if (!g.edits.length) return setPreview(null);
    const label = g.kind === 'move' ? 'Move task' : g.kind === 'draw' ? 'Set dates' : 'Change dates';
    void applyEdits(cur, g.edits, label).finally(() => setPreview(null));
  };

  useEffect(
    () => () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    },
    // The handlers read everything through refs, so the first pair is the only pair.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  // -- dependency lines -------------------------------------------------------

  const depLines = useMemo(() => {
    if (!view.showDependencies) return [];
    const out: { dep: GanttDep; path: string; head: string; cls: string }[] = [];
    const rowOf = (taskId: string) => {
      const t = model.tasks.get(taskId);
      const id = t?.rowIds.find((r) => d.rowIndex.has(r));
      return id === undefined ? undefined : d.rowIndex.get(id);
    };
    for (const dep of model.deps) {
      const si = rowOf(dep.source);
      const ti = rowOf(dep.target);
      if (si === undefined || ti === undefined) continue;
      if (Math.max(si, ti) < first || Math.min(si, ti) > last) continue;
      const s = model.tasks.get(dep.source)!;
      const t = model.tasks.get(dep.target)!;
      const sd = preview?.get(s.id) ?? s;
      const td = preview?.get(t.id) ?? t;
      if (sd.start === null || sd.end === null || td.start === null || td.end === null) continue;
      const fromEnd = dep.type === 'FS' || dep.type === 'FF';
      const toStart = dep.type === 'FS' || dep.type === 'SS';
      const half = Math.min(8, barH / 2);
      const sx = s.milestone ? x(sd.end) + (fromEnd ? half : -half) : fromEnd ? x(sd.end + 1) : x(sd.start);
      const tx = t.milestone ? x(td.end) + (toStart ? -half : half) : toStart ? x(td.start) : x(td.end + 1);
      const sy = si * rowHeight + rowHeight / 2;
      const ty = ti * rowHeight + rowHeight / 2;
      const out1 = fromEnd ? 1 : -1;
      const into = toStart ? 1 : -1;
      const pad = 9;
      const x1 = sx + out1 * pad;
      const x2 = tx - into * pad;
      const mid = sy + (ty >= sy ? 1 : -1) * (rowHeight / 2) * (ti === si ? 1 : 1);
      let path: string;
      if (out1 === into) {
        const direct = out1 > 0 ? x1 <= x2 : x1 >= x2;
        path = direct ? `M${sx},${sy}H${x1}V${ty}H${tx}` : `M${sx},${sy}H${x1}V${mid}H${x2}V${ty}H${tx}`;
      } else {
        const xm = out1 > 0 ? Math.max(x1, x2) : Math.min(x1, x2);
        path = `M${sx},${sy}H${xm}V${ty}H${tx}`;
      }
      const head = `M${tx},${ty}l${-6 * into},-4v8z`;
      const cls = dep.soft ? 'is-soft' : model.broken.has(dep.id) ? 'is-broken' : critical?.deps.has(dep.id) ? 'is-critical' : '';
      out.push({ dep, path, head, cls });
    }
    return out;
    // x() depends on origin and zoom.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view.showDependencies, model, d.rowIndex, first, last, preview, rowHeight, origin, zoom, critical, barH]);

  // -- bar menu ---------------------------------------------------------------

  const menuItems = (taskId: string): MenuItem[] => {
    const task = model.tasks.get(taskId);
    if (!task) return [];
    const s = useStructure.getState();
    const items: MenuItem[] = [];
    if (task.item) items.push({ label: 'Open details', icon: 'panel', onSelect: () => s.set({ panel: { kind: 'details', item: task.item! } }) });
    items.push(...depItems(taskId));
    if (!task.virtual && editable) {
      const modes: ScheduleMode[] = task.hasChildren ? ['bottomUp', 'topDown', 'auto', 'manual', 'locked'] : ['auto', 'manual', 'locked'];
      items.push({ label: 'Scheduling', heading: true });
      for (const m of modes) items.push({ label: MODE_LABELS[m], checked: task.mode === m, onSelect: () => void setTaskMeta(d, [taskId], { mode: m }) });
      items.push({ label: '', separator: true });
      items.push({ label: 'Milestone', checked: task.milestone, onSelect: () => void setTaskMeta(d, [taskId], { milestone: !task.milestone }) });
      items.push({ label: 'Set baseline to current dates', disabled: task.start === null, onSelect: () => void setBaseline(d, [taskId]) });
      if (task.baselineStart !== null) items.push({ label: 'Clear baseline', onSelect: () => void setBaseline(d, [taskId], true) });
      if (task.start !== null && task.mode !== 'locked' && !(task.mode === 'bottomUp' && task.hasChildren)) {
        items.push({ label: 'Remove dates', onSelect: () => void applyEdits(d, [{ id: taskId, kind: 'set', start: null, end: null }], 'Remove dates') });
      }
      items.push({ label: 'Bar colour', heading: true });
      items.push({
        label: 'Bar colour',
        swatches: [
          { label: 'By status', className: 'is-auto', selected: !task.color, onSelect: () => void setTaskMeta(d, [taskId], { color: undefined }) },
          ...BAR_COLORS.map((c) => ({ label: c.name, className: `bar-${c.key}`, selected: task.color === c.key, onSelect: () => void setTaskMeta(d, [taskId], { color: c.key }) })),
        ],
      });
    }
    return items;
  };

  const depItems = (taskId: string): MenuItem[] => {
    const items: MenuItem[] = [];
    const deps = model.deps.filter((x1) => x1.source === taskId || x1.target === taskId);
    if (deps.length) {
      items.push({ label: 'Dependencies', heading: true });
      for (const dep of deps) {
        const other = dep.source === taskId ? dep.target : dep.source;
        const otherTask = model.tasks.get(other);
        const name = issueKeyOf(other) ?? (otherTask?.item ? d.stage.src.summary(otherTask.item) : other);
        items.push({ label: `${dep.source === taskId ? 'Before' : 'After'} ${name}`, hint: dep.soft ? 'link' : dep.type, icon: 'link', onSelect: () => onEditDep(dep) });
      }
    }
    return items;
  };

  const bodyHeight = d.rows.length * rowHeight + BOTTOM_PAD;
  const slice = d.rows.slice(first, last);

  return (
    <div className="timeline-wrap">
      <div
        ref={scrollerRef}
        className="timeline"
        onScroll={(e) => {
          const el = e.currentTarget;
          setScroll({ top: el.scrollTop, left: el.scrollLeft });
          sync.scrolled(el);
        }}
      >
        <div className="tl-head" style={{ width: totalWidth, height: HEADER_HEIGHT }}>
          <div className="tl-tier">
            {topTicks.map((t) => (
              <div key={t.start} className="tl-tick is-top" style={{ left: x(t.start), width: (t.end - t.start) * zoom }}>
                <span>{t.label}</span>
              </div>
            ))}
          </div>
          <div className="tl-tier">
            {bottomTicks.map((t) => (
              <div
                key={t.start}
                className={`tl-tick${scale.bottom === 'day' && !model.calendar.isWorking(t.start) ? ' is-off' : ''}${t.start <= today && today < t.end ? ' is-now' : ''}`}
                style={{ left: x(t.start), width: (t.end - t.start) * zoom }}
              >
                <span>{t.label}</span>
              </div>
            ))}
          </div>
          {config.markers.map((m) => (
            <button
              key={m.id}
              type="button"
              className={`tl-flag bar-${m.color}`}
              style={{ left: x(toDay(m.date)) }}
              title={`${m.name}, ${formatDate(m.date)}${m.description ? `. ${m.description}` : ''}`}
              onClick={() => onEditMarker(m)}
            >
              {m.name}
            </button>
          ))}
        </div>

        <div
          ref={bodyRef}
          className="tl-body"
          style={{ width: totalWidth, height: bodyHeight }}
          onDoubleClick={(e) => {
            // Double-clicking the empty axis area below the rows adds a marker there.
            if (e.target === e.currentTarget && editable) onEditMarker({ date: fromDay(dayAt(e.clientX)) });
          }}
        >
          {offDays.map((r) => (
            <div key={r.start} className="tl-off" style={{ left: x(r.start), width: r.length * zoom }} />
          ))}
          {zoom >= 7 && bottomTicks.map((t) => <div key={t.start} className="tl-line" style={{ left: x(t.start) }} />)}
          {zoom < 7 && topTicks.map((t) => <div key={t.start} className="tl-line" style={{ left: x(t.start) }} />)}
          <div className="tl-today" style={{ left: x(today) + zoom / 2 }} />
          {config.markers.map((m) => (
            <div key={m.id} className={`tl-marker bar-${m.color}`} style={{ left: x(toDay(m.date)) }} />
          ))}

          {slice.map((row, k) => {
            const i = first + k;
            const task = model.tasks.get(model.taskOfRow.get(row.id) ?? '');
            const rowStyle: CSSProperties = { top: i * rowHeight, height: rowHeight };
            if (!task) return <div key={row.id} className="tl-row" style={rowStyle} />;
            const dates = datesOf(task);
            const dated = dates.start !== null && dates.end !== null;
            const status = task.item ? (d.stage.src.fieldValue(task.item, 'status') as Status | null) : null;
            const percent = view.showProgress ? d.values.progress.get(row.id) : undefined;
            const overdue = view.showOverdue && !task.done && !task.hasChildren && dates.end !== null && dates.end < today;
            const isCritical = critical?.tasks.has(task.id) ?? false;
            const canDraw = editable && !dated && !task.virtual && task.mode !== 'locked' && !(task.mode === 'bottomUp' && task.hasChildren);
            const moving = preview?.has(task.id) ?? false;
            const colorCls = task.color ? `bar-${task.color}` : `bar-status-${status?.category ?? (task.virtual ? 'group' : 'new')}`;
            const label = view.showLabels && task.item ? d.stage.src.summary(task.item) : '';
            return (
              <div
                key={row.id}
                className={`tl-row${selection.has(row.id) ? ' is-selected' : ''}${canDraw ? ' can-draw' : ''}`}
                style={rowStyle}
                onClick={() => useStructure.getState().setSelection([row.id], row.id)}
                onPointerDown={canDraw ? (e) => beginDrag(e, 'draw', task) : undefined}
                title={canDraw ? 'Drag across this row to give the task dates' : undefined}
              >
                {view.showBaseline && task.baselineStart !== null && task.baselineEnd !== null && (
                  <div
                    className="tl-baseline"
                    style={{ left: x(task.baselineStart), width: Math.max(3, (task.baselineEnd - task.baselineStart + 1) * zoom), top: barTop + barH + 1 }}
                    title={`Baseline: ${formatDate(fromDay(task.baselineStart))} to ${formatDate(fromDay(task.baselineEnd))}`}
                  />
                )}
                {dated && task.milestone && (
                  <div
                    className={`tl-milestone ${colorCls}${isCritical ? ' is-critical' : ''}${overdue ? ' is-overdue' : ''}${moving ? ' is-moving' : ''}`}
                    data-task={task.id}
                    style={{ left: x(dates.end!) - barH / 2, top: barTop, width: barH, height: barH }}
                    title={`${label || 'Milestone'}: ${formatDate(fromDay(dates.end!))}`}
                    onPointerDown={(e) => beginDrag(e, 'move', task)}
                    onDoubleClick={() => task.item && useStructure.getState().set({ panel: { kind: 'details', item: task.item } })}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setBarMenu({ taskId: task.id, at: { x: e.clientX, y: e.clientY } });
                    }}
                  >
                    <i />
                    {editable && !task.virtual && <span className="tl-dot is-end" onPointerDown={(e) => beginDrag(e, 'link', task, 'end')} />}
                  </div>
                )}
                {dated && !task.milestone && (
                  <div
                    className={[
                      'tl-bar',
                      colorCls,
                      task.hasChildren ? 'is-summary' : '',
                      task.mode === 'manual' || task.mode === 'locked' ? 'is-manual' : '',
                      isCritical ? 'is-critical' : '',
                      overdue ? 'is-overdue' : '',
                      moving ? 'is-moving' : '',
                      task.done ? 'is-done' : '',
                    ].join(' ')}
                    data-task={task.id}
                    style={{ left: x(dates.start!), width: Math.max(3, (dates.end! - dates.start! + 1) * zoom), top: barTop, height: barH }}
                    title={`${label ? `${label}: ` : ''}${formatDate(fromDay(dates.start!))} to ${formatDate(fromDay(dates.end!))}${overdue ? ' (overdue)' : ''}${task.mode === 'locked' ? ' (locked)' : ''}`}
                    onPointerDown={(e) => beginDrag(e, 'move', task)}
                    onDoubleClick={() => task.item && useStructure.getState().set({ panel: { kind: 'details', item: task.item } })}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setBarMenu({ taskId: task.id, at: { x: e.clientX, y: e.clientY } });
                    }}
                  >
                    {percent !== undefined && percent > 0 && <span className="tl-fill" style={{ width: `${Math.min(100, percent)}%` }} />}
                    {task.mode === 'locked' && <Icon name="lock" size={11} className="tl-lock" />}
                    {editable && !(task.mode === 'bottomUp' && task.hasChildren) && task.mode !== 'locked' && (
                      <>
                        <span className="tl-grip is-start" onPointerDown={(e) => beginDrag(e, 'start', task)} />
                        <span className="tl-grip is-end" onPointerDown={(e) => beginDrag(e, 'end', task)} />
                      </>
                    )}
                    {editable && !task.virtual && (
                      <>
                        <span className="tl-dot is-start" title="Drag to another bar to connect" onPointerDown={(e) => beginDrag(e, 'link', task, 'start')} />
                        <span className="tl-dot is-end" title="Drag to another bar to connect" onPointerDown={(e) => beginDrag(e, 'link', task, 'end')} />
                      </>
                    )}
                  </div>
                )}
                {dated && label && (
                  <span className="tl-label" style={{ left: (task.milestone ? x(dates.end!) + barH / 2 : x(dates.end! + 1)) + 10 }}>
                    {label}
                  </span>
                )}
              </div>
            );
          })}

          <svg className="tl-deps" width={totalWidth} height={bodyHeight} aria-hidden="true">
            {depLines.map(({ dep, path, head, cls }) => (
              <g key={dep.id} className={`tl-dep ${cls}`}>
                <path d={path} className="tl-dep-line" />
                <path d={head} className="tl-dep-head" />
                <path d={path} className="tl-dep-hit" onClick={() => onEditDep(dep)}>
                  <title>
                    {DEPENDENCY_LABELS[dep.type]}
                    {dep.lag ? `, ${dep.lag > 0 ? '+' : ''}${dep.lag} days` : ''}
                    {model.broken.has(dep.id) ? '. Not met.' : ''} Click to change.
                  </title>
                </path>
              </g>
            ))}
            {linkLine && <line x1={linkLine.x1} y1={linkLine.y1} x2={linkLine.x2} y2={linkLine.y2} className="tl-linking" />}
          </svg>
        </div>
      </div>
      {view.showWorkload && <Workload d={d} origin={origin} zoom={zoom} scrollLeft={scroll.left} width={size.width} from={fromDayVisible} to={toDayVisible} />}
      {barMenu && <Menu anchor={barMenu.at} items={menuItems(barMenu.taskId)} onClose={() => setBarMenu(null)} />}
    </div>
  );
}

/** Scrolls a timeline so a day is in view; used by the toolbar's "Today" button. */
export function scrollTimelineTo(day: number, origin: number, zoom: number): void {
  const el = document.querySelector<HTMLElement>('.timeline');
  if (el) el.scrollLeft = Math.max(0, (day - origin) * zoom - el.clientWidth * 0.3);
}

