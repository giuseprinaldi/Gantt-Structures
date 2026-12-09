/**
 * Schedule changes: runs an edit through the scheduling rules, writes the
 * resulting dates to Jira (or to local tasks), and remembers how to undo it.
 */
import type { GanttPatch, IssueUpdate, StructureOp } from '../../shared/api';
import { isoOrNull, planEdits } from '../../shared/gantt/model';
import type { GanttDep, GanttModel } from '../../shared/gantt/model';
import { enforce, wouldCreateCycle } from '../../shared/gantt';
import type { SchedDep, TaskDates, TaskEdit } from '../../shared/gantt';
import type { DependencyType, GanttTaskMeta, LocalDependency } from '../../shared/types';
import { issueKeyOf, itemType } from '../../shared/values';
import { api } from '../api';
import { noteChange, toast, useStructure, useUndoLog } from '../store';
import type { Derived } from '../structure/derived';

function plural(n: number, one: string): string {
  return n === 1 ? `1 ${one}` : `${n} ${one}s`;
}

/** Writes task dates. Virtual tasks (folders, groups) have no stored dates and are skipped. */
async function writeDates(d: Derived, changes: Map<string, TaskDates>): Promise<boolean> {
  const config = d.payload.structure.gantt;
  if (!config.startField || !config.endField) {
    toast('Choose which Jira fields hold start and finish dates in the Gantt settings first.', 'error');
    return false;
  }
  const updates: IssueUpdate[] = [];
  const ops: StructureOp[] = [];
  for (const [id, dates] of changes) {
    const fields = { [config.startField]: isoOrNull(dates.start), [config.endField]: isoOrNull(dates.end) };
    const key = issueKeyOf(id);
    if (key) updates.push({ key, fields });
    else if (itemType(id) === 'task') ops.push({ op: 'updateItem', item: id, fields });
  }
  if (!updates.length && !ops.length) return true;
  const s = useStructure.getState();
  let failed = 0;
  const ok = await s.run(async () => {
    if (updates.length) {
      const res = await api.bulkUpdate(updates);
      failed = res.failed.length;
      if (res.failed.length) {
        const first = res.failed[0]!;
        toast(`${plural(res.failed.length, 'issue')} could not be updated. ${first.key}: ${first.message}`, 'error');
      }
    }
    // Kept out of the structure's own history: these dates are undone from here, like the Jira ones.
    if (ops.length && s.id) await api.ops(s.id, ops, false);
  });
  return ok && failed === 0;
}

function previousDates(model: GanttModel, ids: Iterable<string>): Map<string, TaskDates> {
  const out = new Map<string, TaskDates>();
  for (const id of ids) {
    const t = model.tasks.get(id);
    if (t && !t.virtual) out.set(id, { start: t.storedStart, end: t.storedEnd });
  }
  return out;
}

/** Applies date changes that have already been through the scheduler. */
export async function commitChanges(d: Derived, changes: Map<string, TaskDates>, label: string): Promise<boolean> {
  const model = d.values.gantt;
  if (!model || !changes.size) return false;
  const restore = previousDates(model, changes.keys());
  const ok = await writeDates(d, changes);
  if (restore.size) noteChange('dates', { label, restore });
  return ok;
}

/** Runs edits through the scheduling rules and writes what they change. */
export async function applyEdits(d: Derived, edits: TaskEdit[], label: string): Promise<boolean> {
  const model = d.values.gantt;
  if (!model) return false;
  const result = planEdits(model, edits);
  for (const r of result.rejected) toast(r.reason, 'info');
  if (!result.changes.size) return false;
  const others = [...result.changes.keys()].filter((id) => !edits.some((e) => e.id === id) && !model.tasks.get(id)?.virtual).length;
  const ok = await commitChanges(d, result.changes, label);
  if (ok && others > 0) toast(`${plural(others, 'other task')} rescheduled to keep dependencies and parents consistent.`, 'info');
  return ok;
}

/**
 * Undoes or redoes the most recent change, whichever kind it was. Changes to the
 * structure are reversed by the server; date changes by writing the earlier dates
 * back. Changes from before this page was opened are structure changes.
 */
export async function undoLast(d: Derived, redo = false): Promise<void> {
  const log = useUndoLog.getState();
  const order = redo ? log.redo : log.undo;
  const entries = redo ? log.redoDates : log.dates;
  const model = d.values.gantt;
  if (order[order.length - 1] === 'dates' && entries.length && model) {
    const entry = entries[entries.length - 1]!;
    // What the tasks hold now, so the step can be taken back again.
    const back = { label: entry.label, restore: previousDates(model, entry.restore.keys()) };
    if (!(await writeDates(d, entry.restore))) return;
    useUndoLog.setState((s) =>
      redo
        ? { redo: s.redo.slice(0, -1), redoDates: s.redoDates.slice(0, -1), undo: [...s.undo, 'dates'], dates: [...s.dates, back] }
        : { undo: s.undo.slice(0, -1), dates: s.dates.slice(0, -1), redo: [...s.redo, 'dates'], redoDates: [...s.redoDates, back] },
    );
    toast(`${redo ? 'Redone' : 'Undone'}: ${entry.label}`, 'success');
    return;
  }
  if (!(await useStructure.getState().undo(redo))) return;
  useUndoLog.setState((s) =>
    redo
      ? { redo: s.redo[s.redo.length - 1] === 'structure' ? s.redo.slice(0, -1) : s.redo, undo: [...s.undo, 'structure'] }
      : { undo: s.undo[s.undo.length - 1] === 'structure' ? s.undo.slice(0, -1) : s.undo, redo: [...s.redo, 'structure'] },
  );
}

/** Writes the rolled-up dates of parents that follow their children, where Jira still holds older dates. */
export async function syncRollups(d: Derived): Promise<void> {
  const model = d.values.gantt;
  if (!model?.unsynced.size) return;
  const n = model.unsynced.size;
  if (await commitChanges(d, model.unsynced, 'Update parent dates')) toast(`Dates of ${plural(n, 'parent')} updated in Jira.`, 'success');
}

export async function setTaskMeta(d: Derived, taskIds: string[], patch: Partial<GanttTaskMeta> | null): Promise<boolean> {
  const tasks: NonNullable<GanttPatch['tasks']> = {};
  const current = d.payload.structure.gantt.tasks;
  for (const id of taskIds) {
    if (id.startsWith('row:')) continue;
    if (patch === null) tasks[id] = null;
    else {
      const next: GanttTaskMeta = { ...(current[id] ?? {}), ...patch };
      for (const k of Object.keys(next) as (keyof GanttTaskMeta)[]) if (next[k] === undefined || next[k] === false) delete next[k];
      tasks[id] = Object.keys(next).length ? next : null;
    }
  }
  if (!Object.keys(tasks).length) return false;
  return useStructure.getState().patchGantt({ tasks });
}

/** Records the current dates of the given tasks (or all dated tasks) as their baseline. */
export async function setBaseline(d: Derived, taskIds: string[] | null, clear = false): Promise<void> {
  const model = d.values.gantt;
  if (!model) return;
  const current = d.payload.structure.gantt.tasks;
  const tasks: NonNullable<GanttPatch['tasks']> = {};
  let n = 0;
  for (const t of model.tasks.values()) {
    if (t.virtual || (taskIds && !taskIds.includes(t.id))) continue;
    const next: GanttTaskMeta = { ...(current[t.id] ?? {}) };
    delete next.baselineStart;
    delete next.baselineEnd;
    if (!clear) {
      if (t.start === null || t.end === null) continue;
      next.baselineStart = isoOrNull(t.start)!;
      next.baselineEnd = isoOrNull(t.end)!;
    } else if (!current[t.id]?.baselineStart) continue;
    tasks[t.id] = Object.keys(next).length ? next : null;
    n++;
  }
  if (!n) {
    toast(clear ? 'No baseline to clear.' : 'Nothing with dates to take a baseline of.', 'info');
    return;
  }
  if (await useStructure.getState().patchGantt({ tasks })) {
    toast(clear ? 'Baseline cleared.' : `Baseline saved for ${plural(n, 'task')}.`, 'success');
    if (!clear) useStructure.getState().setGantt({ showBaseline: true });
  }
}

/**
 * Creates a dependency. It becomes a Jira issue link when both ends are issues
 * and the dependency type is mapped to a link type; otherwise it is kept in the app.
 */
/**
 * Moves whatever a set of dependencies requires, starting from one task, and
 * writes the new dates. Returns how many real tasks moved and what stays unmet.
 */
async function follow(d: Derived, deps: SchedDep[], target: string, label: string): Promise<{ moved: number; broken: Set<string> }> {
  const model = d.values.gantt;
  if (!model) return { moved: 0, broken: new Set() };
  const planned = enforce({ ...model.input, deps }, [target]);
  if (!planned.changes.size) return { moved: 0, broken: planned.broken };
  const moved = [...planned.changes.keys()].filter((id) => !model.tasks.get(id)?.virtual).length;
  const ok = await commitChanges(d, planned.changes, label);
  return { moved: ok ? moved : 0, broken: planned.broken };
}

/** Brings the dates back in line with a dependency that is not met. */
export async function fixDependency(d: Derived, dep: GanttDep): Promise<void> {
  const model = d.values.gantt;
  if (!model) return;
  const result = await follow(d, model.input.deps, dep.target, 'Follow dependency');
  if (result.moved) toast(`${plural(result.moved, 'task')} moved to follow the dependency.`, 'success');
  else toast('Nothing could be moved: the second task is scheduled by hand, locked or already done.', 'info');
}

export async function createDependency(d: Derived, source: string, target: string, type: DependencyType): Promise<void> {
  const model = d.values.gantt;
  if (!model || source === target) return;
  const real = (id: string) => model.tasks.get(id) && !model.tasks.get(id)!.virtual;
  if (!real(source) || !real(target)) {
    toast('Dependencies connect issues and tasks, not folders or groups.', 'info');
    return;
  }
  if (model.deps.some((x) => !x.soft && x.source === source && x.target === target)) {
    toast('These two tasks are already connected.', 'info');
    return;
  }
  if (wouldCreateCycle(model.input, source, target)) {
    toast('That would make a loop: the second task already leads back to the first.', 'error');
    return;
  }
  const config = d.payload.structure.gantt;
  const s = useStructure.getState();
  const linkTypeId = config.linkTypes[type];
  const sourceKey = issueKeyOf(source);
  const targetKey = issueKeyOf(target);
  if (linkTypeId && sourceKey && targetKey) {
    await s.run(() => api.createLink(linkTypeId, sourceKey, targetKey));
  } else {
    const local: LocalDependency = { id: `d${Date.now().toString(36)}`, source, target, type };
    await s.patchGantt({ localDeps: [...config.localDeps, local] });
  }
  // The dates follow the new dependency at once, worked out from the plan as it was plus the new line.
  const result = await follow(d, [...model.input.deps, { id: 'new', source, target, type, lag: 0, asap: false }], target, 'Connect tasks');
  if (result.moved) toast(`${plural(result.moved, 'task')} moved to follow the new dependency. Undo puts the dates back.`, 'info');
  else if (result.broken.has('new')) toast('Connected, but the dates do not follow the dependency: the second task is scheduled by hand, locked or already done.', 'info');
}

/** Changes a dependency's type, lag or ASAP setting. Changing type recreates it, since the type decides where it is stored. */
export async function updateDependency(
  d: Derived,
  dep: GanttDep,
  next: { type: DependencyType; lag: number; asap: boolean },
): Promise<void> {
  const s = useStructure.getState();
  const config = d.payload.structure.gantt;
  if (next.type !== dep.type && !dep.soft) {
    await deleteDependency(d, dep, true);
    const fresh = useStructure.getState().payload;
    if (!fresh) return;
    await createDependency({ ...d, payload: fresh }, dep.source, dep.target, next.type);
    // The new dependency has a new id; lag and ASAP are set on it by finding it again.
    const after = useStructure.getState().payload;
    const localId = after?.structure.gantt.localDeps.find((l) => l.source === dep.source && l.target === dep.target && l.type === next.type)?.id;
    const key = localId ? `local:${localId}` : null;
    if (key && (next.lag || next.asap)) await s.patchGantt({ deps: { [key]: { lag: next.lag, asap: next.asap } } });
    else if (!key && (next.lag || next.asap)) toast('Open the new dependency to set its lag.', 'info');
    return;
  }
  const meta = next.lag || next.asap ? { ...(next.lag ? { lag: next.lag } : {}), ...(next.asap ? { asap: true } : {}) } : null;
  if (!meta && !config.deps[dep.id]) return;
  await s.patchGantt({ deps: { [dep.id]: meta } });
  const model = d.values.gantt;
  if (!model) return;
  const deps = model.input.deps.map((x) => (x.id === dep.id ? { ...x, lag: next.lag, asap: next.asap } : x));
  const result = await follow(d, deps, dep.target, 'Change dependency');
  if (result.moved) toast(`${plural(result.moved, 'task')} moved to follow the dependency.`, 'info');
}

export async function deleteDependency(d: Derived, dep: GanttDep, quiet = false): Promise<void> {
  const s = useStructure.getState();
  const config = d.payload.structure.gantt;
  if (dep.linkId) {
    const linkId = dep.linkId;
    await s.run(() => api.deleteLink(linkId));
    if (config.deps[dep.id]) await s.patchGantt({ deps: { [dep.id]: null } });
  } else {
    const localId = dep.id.replace(/^local:/, '');
    await s.patchGantt({ localDeps: config.localDeps.filter((l) => l.id !== localId), deps: { [dep.id]: null } });
  }
  if (!quiet) toast('Dependency removed.', 'success');
}
