/**
 * Builds the Gantt view of a forest: which rows are tasks, what their dates and
 * scheduling modes are, and which dependencies connect them.
 *
 * Issues and local tasks are tasks identified by their item, so an issue shown
 * in several places is one task. Folders and group rows are "virtual" summary
 * tasks, one per row, whose dates always span what is beneath them.
 */
import { fromDay, isIsoDate, toDay } from '../dates';
import type { ItemSource } from '../forest/data';
import type { ForestIndex } from '../forest/tree';
import type {
  DependencyType,
  GanttConfig,
  IssueLink,
  ItemId,
  ScheduleMode,
  Status,
} from '../types';
import { isEmptyValue, itemType } from '../values';
import { makeCalendar } from './calendar';
import type { WorkCalendar } from './calendar';
import { reschedule } from './schedule';
import type { SchedDep, SchedTask, ScheduleInput, ScheduleResult, TaskEdit } from './schedule';

export interface GanttTask {
  id: string;
  /** The issue or local task behind this task; null for folder and group rows. */
  item: ItemId | null;
  rowIds: string[];
  /** Dates as shown, after rolling parents up from their children. Day numbers, end inclusive. */
  start: number | null;
  end: number | null;
  /** Dates as stored in Jira (or on the local task). */
  storedStart: number | null;
  storedEnd: number | null;
  mode: ScheduleMode;
  /** True when the mode was chosen for this task rather than taken from the defaults. */
  modeIsExplicit: boolean;
  milestone: boolean;
  done: boolean;
  virtual: boolean;
  hasChildren: boolean;
  color?: string;
  baselineStart: number | null;
  baselineEnd: number | null;
  parents: string[];
}

export interface GanttDep {
  id: string;
  source: string;
  target: string;
  type: DependencyType;
  lag: number;
  asap: boolean;
  /** Informational only: drawn, but never moves anything. */
  soft: boolean;
  /** The Jira link behind this dependency, when it is stored in Jira. */
  linkId?: string;
  linkTypeId?: string;
}

export interface GanttModel {
  tasks: Map<string, GanttTask>;
  taskOfRow: Map<string, string>;
  deps: GanttDep[];
  calendar: WorkCalendar;
  input: ScheduleInput;
  broken: Set<string>;
  periodWarnings: Map<string, { start: number; end: number }>;
  /** Real tasks whose rolled-up dates differ from what is stored, e.g. after someone edited a child in Jira. */
  unsynced: Map<string, { start: number | null; end: number | null }>;
}

const dayOrNull = (v: unknown): number | null => (isIsoDate(v) ? toDay(v) : null);
export const isoOrNull = (day: number | null): string | null => (day === null ? null : fromDay(day));

export const virtualTaskId = (rowId: string): string => `row:${rowId}`;

export function buildGanttModel(index: ForestIndex, src: ItemSource, config: GanttConfig): GanttModel {
  const tasks = new Map<string, GanttTask>();
  const taskOfRow = new Map<string, string>();

  for (const row of index.rows) {
    const type = itemType(row.item);
    const real = type === 'issue' || type === 'task';
    const id = real ? row.item : virtualTaskId(row.id);
    taskOfRow.set(row.id, id);
    let task = tasks.get(id);
    if (!task) {
      const meta = real ? config.tasks[row.item] : undefined;
      const status = real ? (src.fieldValue(row.item, 'status') as Status | null) : null;
      const start = real ? dayOrNull(src.fieldValue(row.item, config.startField)) : null;
      const end = real ? dayOrNull(src.fieldValue(row.item, config.endField)) : null;
      task = {
        id,
        item: real ? row.item : null,
        rowIds: [],
        start,
        end,
        storedStart: start,
        storedEnd: end,
        mode: meta?.mode ?? 'auto',
        modeIsExplicit: Boolean(meta?.mode),
        milestone: Boolean(meta?.milestone),
        done: status?.category === 'done' || (real && !isEmptyValue(src.fieldValue(row.item, 'resolution'))),
        virtual: !real,
        hasChildren: false,
        baselineStart: dayOrNull(meta?.baselineStart),
        baselineEnd: dayOrNull(meta?.baselineEnd),
        parents: [],
      };
      if (meta?.color) task.color = meta.color;
      tasks.set(id, task);
    }
    task.rowIds.push(row.id);
  }

  for (const row of index.rows) {
    const parentRow = index.parent.get(row.id) ?? null;
    if (parentRow === null) continue;
    const task = tasks.get(taskOfRow.get(row.id)!)!;
    const parentId = taskOfRow.get(parentRow)!;
    if (parentId !== task.id && !task.parents.includes(parentId)) task.parents.push(parentId);
    tasks.get(parentId)!.hasChildren = true;
  }
  for (const task of tasks.values()) {
    if (task.virtual) task.mode = 'bottomUp';
    else if (!task.modeIsExplicit) task.mode = task.hasChildren ? config.defaultParentMode : config.defaultLeafMode;
    if (task.milestone && task.start !== null && task.end !== null) task.start = task.end;
  }

  // Dependencies stored as Jira links.
  const deps: GanttDep[] = [];
  const typeOfLink = new Map<string, DependencyType>();
  for (const [type, linkTypeId] of Object.entries(config.linkTypes)) {
    if (linkTypeId) typeOfLink.set(linkTypeId, type as DependencyType);
  }
  const soft = new Set(config.softLinkTypes);
  const seen = new Set<string>();
  for (const task of tasks.values()) {
    if (!task.item || itemType(task.item) !== 'issue') continue;
    for (const link of (src.fieldValue(task.item, 'issuelinks') as IssueLink[] | null) ?? []) {
      if (link.direction !== 'outward' || seen.has(link.id)) continue;
      const target = `issue/${link.key}`;
      if (!tasks.has(target)) continue;
      const type = typeOfLink.get(link.typeId);
      if (!type && !soft.has(link.typeId)) continue;
      seen.add(link.id);
      const id = `link:${link.id}`;
      const meta = config.deps[id];
      deps.push({
        id,
        source: task.id,
        target,
        type: type ?? 'FS',
        lag: meta?.lag ?? 0,
        asap: meta?.asap ?? false,
        soft: !type,
        linkId: link.id,
        linkTypeId: link.typeId,
      });
    }
  }
  // Dependencies kept in the app.
  for (const local of config.localDeps) {
    if (!tasks.has(local.source) || !tasks.has(local.target)) continue;
    const id = `local:${local.id}`;
    const meta = config.deps[id];
    deps.push({ id, source: local.source, target: local.target, type: local.type, lag: meta?.lag ?? 0, asap: meta?.asap ?? false, soft: false });
  }

  const calendar = makeCalendar(config.calendar);
  const input = toScheduleInput(tasks, deps, calendar);

  // Settle: roll bottom-up parents up from their children and find broken dependencies.
  const settled = reschedule(input, []);
  const unsynced = new Map<string, { start: number | null; end: number | null }>();
  for (const [id, dates] of settled.changes) {
    const task = tasks.get(id);
    if (!task) continue;
    task.start = dates.start;
    task.end = dates.end;
    if (!task.virtual) unsynced.set(id, dates);
  }
  return {
    tasks,
    taskOfRow,
    deps,
    calendar,
    input: toScheduleInput(tasks, deps, calendar),
    broken: settled.broken,
    periodWarnings: settled.periodWarnings,
    unsynced,
  };
}

function toScheduleInput(tasks: Map<string, GanttTask>, deps: GanttDep[], calendar: WorkCalendar): ScheduleInput {
  const schedTasks: SchedTask[] = [...tasks.values()].map((t) => ({
    id: t.id,
    start: t.start,
    end: t.end,
    mode: t.mode,
    milestone: t.milestone,
    done: t.done,
    parents: t.parents,
  }));
  const schedDeps: SchedDep[] = deps
    .filter((d) => !d.soft)
    .map((d) => ({ id: d.id, source: d.source, target: d.target, type: d.type, lag: d.lag, asap: d.asap }));
  return { tasks: schedTasks, deps: schedDeps, calendar };
}

/** Applies user edits to the model's plan and returns what would change, without changing the model. */
export function planEdits(model: GanttModel, edits: TaskEdit[]): ScheduleResult {
  return reschedule(model.input, edits);
}

/** A copy of the model's schedule input with some dates replaced; for previewing a drag in progress. */
export function inputWith(model: GanttModel, changes: Map<string, { start: number | null; end: number | null }>): ScheduleInput {
  return {
    ...model.input,
    tasks: model.input.tasks.map((t) => {
      const c = changes.get(t.id);
      return c ? { ...t, start: c.start, end: c.end } : t;
    }),
  };
}

/** Text such as "PLAT-3FS+2d, PLAT-9" describing what a task depends on. */
export function predecessorText(model: GanttModel, taskId: string): string {
  return model.deps
    .filter((d) => d.target === taskId && !d.soft)
    .map((d) => {
      const name = d.source.startsWith('issue/') ? d.source.slice(6) : d.source;
      const type = d.type === 'FS' ? '' : d.type;
      const lag = d.lag ? `${d.lag > 0 ? '+' : ''}${d.lag}d` : '';
      return `${name}${type}${lag}`;
    })
    .join(', ');
}

export const MODE_LABELS: Record<ScheduleMode, string> = {
  auto: 'Auto',
  bottomUp: 'Auto (follows children)',
  topDown: 'Auto (contains children)',
  manual: 'Manual',
  locked: 'Locked',
};

export const DEPENDENCY_LABELS: Record<DependencyType, string> = {
  FS: 'Finish to start',
  SS: 'Start to start',
  FF: 'Finish to finish',
  SF: 'Start to finish',
};
