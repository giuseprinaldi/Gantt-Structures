/**
 * Workload beneath the chart: hours of planned work per person per period,
 * against their capacity.
 */
import { useLayoutEffect, useMemo, useRef } from 'react';
import type { User } from '../../shared/types';
import { formatNumber } from '../../shared/values';
import { useStructure } from '../store';
import type { Derived } from '../structure/derived';
import { Avatar } from '../ui';
import { bucketUnit, ticks } from './scale';

interface PersonLoad {
  user: Pick<User, 'id' | 'name'> | null;
  /** Hours per day number. */
  perDay: Map<number, number>;
  tasks: number;
}

/** Spreads each open, dated leaf task's remaining work evenly over its working days. */
export function computeWorkload(d: Derived): PersonLoad[] {
  const model = d.values.gantt;
  if (!model) return [];
  const hoursPerDay = d.payload.structure.gantt.hoursPerDay || 8;
  const people = new Map<string, PersonLoad>();
  for (const task of model.tasks.values()) {
    if (task.virtual || task.hasChildren || task.done || task.milestone || task.start === null || task.end === null || !task.item) continue;
    const user = d.stage.src.fieldValue(task.item, 'assignee') as User | null;
    const key = user?.id ?? '';
    let load = people.get(key);
    if (!load) {
      load = { user: user ? { id: user.id, name: user.name } : null, perDay: new Map(), tasks: 0 };
      people.set(key, load);
    }
    load.tasks++;
    const workDays: number[] = [];
    for (let day = task.start; day <= task.end && workDays.length < 2000; day++) if (model.calendar.isWorking(day)) workDays.push(day);
    if (!workDays.length) continue;
    const remaining = d.stage.src.fieldValue(task.item, 'timeestimate') ?? d.stage.src.fieldValue(task.item, 'timeoriginalestimate');
    // Without an estimate a task is taken to need its whole duration.
    const hours = typeof remaining === 'number' && remaining > 0 ? remaining / 3600 : workDays.length * hoursPerDay;
    const each = hours / workDays.length;
    for (const day of workDays) load.perDay.set(day, (load.perDay.get(day) ?? 0) + each);
  }
  return [...people.values()].sort((a, b) => (a.user === null ? 1 : b.user === null ? -1 : a.user.name.localeCompare(b.user.name)));
}

export function Workload(props: { d: Derived; origin: number; zoom: number; scrollLeft: number; width: number; from: number; to: number }) {
  const { d, origin, zoom } = props;
  const model = d.values.gantt!;
  const hoursPerDay = d.payload.structure.gantt.hoursPerDay || 8;
  const loads = useMemo(() => computeWorkload(d), [d]);
  const unit = bucketUnit(zoom);
  const buckets = useMemo(() => ticks(unit, props.from, props.to, 'bottom', zoom), [unit, props.from, props.to, zoom]);

  const cells = (load: PersonLoad) =>
    buckets.map((b) => {
      let hours = 0;
      let capacity = 0;
      for (let day = b.start; day < b.end; day++) {
        if (!model.calendar.isWorking(day)) continue;
        capacity += hoursPerDay;
        hours += load.perDay.get(day) ?? 0;
      }
      if (hours <= 0.01) return null;
      const ratio = capacity > 0 ? hours / capacity : 2;
      const level = ratio > 1.05 ? 'over' : ratio > 0.8 ? 'full' : 'some';
      const w = (b.end - b.start) * zoom;
      return (
        <div
          key={b.start}
          className={`wl-cell is-${level}`}
          style={{ left: (b.start - origin) * zoom + 1, width: Math.max(1, w - 2) }}
          title={`${formatNumber(hours, 1)} h planned of ${formatNumber(capacity, 0)} h available`}
        >
          <span className="wl-bar" style={{ height: `${Math.min(100, ratio * 100)}%` }} />
          {w >= 30 && <span className="wl-num">{formatNumber(hours, hours < 10 ? 1 : 0)}</span>}
        </div>
      );
    });

  // The grid beside the chart leaves the same height free, so both panes show the same rows.
  const rootRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const report = () => {
      const h = Math.round(el.getBoundingClientRect().height);
      if (useStructure.getState().chartFootHeight !== h) useStructure.getState().set({ chartFootHeight: h });
    };
    report();
    const observer = new ResizeObserver(report);
    observer.observe(el);
    return () => {
      observer.disconnect();
      useStructure.getState().set({ chartFootHeight: 0 });
    };
  }, []);

  return (
    <div className="workload" aria-label="Workload" ref={rootRef}>
      <div className="wl-names">
        <div className="wl-title">
          Workload
          <span className="muted"> hours per {unit}</span>
        </div>
        {loads.map((l) => (
          <div key={l.user?.id ?? 'none'} className="wl-name" title={`${l.tasks} open ${l.tasks === 1 ? 'task' : 'tasks'} with dates`}>
            {l.user ? <Avatar user={l.user} size={18} /> : <span className="avatar avatar-none" style={{ width: 18, height: 18 }} />}
            <span>{l.user?.name ?? 'Unassigned'}</span>
          </div>
        ))}
        {loads.length === 0 && <div className="wl-name muted">No open tasks with dates.</div>}
      </div>
      <div className="wl-scroll">
        <div className="wl-canvas" style={{ transform: `translateX(${-props.scrollLeft}px)` }}>
          <div className="wl-row wl-title" />
          {loads.map((l) => (
            <div key={l.user?.id ?? 'none'} className="wl-row">
              {cells(l)}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
