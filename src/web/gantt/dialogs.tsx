import { useState } from 'react';
import type { GanttPatch } from '../../shared/api';
import { isIsoDate } from '../../shared/dates';
import { defaultGantt } from '../../shared/defaults';
import { DEPENDENCY_LABELS, MODE_LABELS } from '../../shared/gantt/model';
import type { GanttDep } from '../../shared/gantt/model';
import type { DependencyType, FieldDef, GanttConfig, GanttMarker, ScheduleMode } from '../../shared/types';
import { issueKeyOf } from '../../shared/values';
import { toast, useStructure } from '../store';
import type { Derived } from '../structure/derived';
import { ProgressFields } from '../structure/dialogs';
import { Dialog, Field } from '../ui';
import { deleteDependency, fixDependency, updateDependency } from './actions';
import { BAR_COLORS } from './Timeline';

const TYPES: DependencyType[] = ['FS', 'SS', 'FF', 'SF'];

function taskName(d: Derived, taskId: string): string {
  const task = d.values.gantt?.tasks.get(taskId);
  const key = issueKeyOf(taskId);
  const summary = task?.item ? d.stage.src.summary(task.item) : '';
  return key ? `${key} ${summary}` : summary || taskId;
}

export function DependencyDialog({ d, dep, onClose }: { d: Derived; dep: GanttDep; onClose: () => void }) {
  const config = d.payload.structure.gantt;
  const [type, setType] = useState<DependencyType>(dep.type);
  const [lag, setLag] = useState(dep.lag);
  const [asap, setAsap] = useState(dep.asap);
  const broken = d.values.gantt?.broken.has(dep.id);
  const linkType = dep.linkTypeId ? d.meta.linkTypes.find((t) => t.id === dep.linkTypeId) : undefined;
  const willBeLink = (t: DependencyType) => Boolean(config.linkTypes[t] && issueKeyOf(dep.source) && issueKeyOf(dep.target));

  return (
    <Dialog
      title={dep.soft ? 'Jira link' : 'Dependency'}
      width={500}
      onClose={onClose}
      footer={
        <>
          <span className="foot-start">
            <button className="btn btn-danger-quiet" onClick={() => void deleteDependency(d, dep).then(onClose)}>
              {dep.linkId ? 'Remove (deletes the Jira link)' : 'Remove'}
            </button>
          </span>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          {!dep.soft && (
            <button className="btn btn-primary" onClick={() => void updateDependency(d, dep, { type, lag, asap }).then(onClose)}>
              Save dependency
            </button>
          )}
        </>
      }
    >
      <dl className="dep-ends">
        <dt>From</dt>
        <dd>{taskName(d, dep.source)}</dd>
        <dt>To</dt>
        <dd>{taskName(d, dep.target)}</dd>
      </dl>
      {dep.soft ? (
        <p className="dialog-lede">This is a “{linkType?.name}” link in Jira, shown for information. It does not move tasks. To make this link type schedule tasks, map it to a dependency type in the Gantt settings.</p>
      ) : (
        <>
          {broken && (
            <div className="notice notice-error">
              <span>This dependency is not met: the second task is placed earlier than it allows.</span>
              <button className="btn" onClick={() => void fixDependency(d, dep).then(onClose)}>
                Move the second task
              </button>
            </div>
          )}
          <Field label="Type">
            <select value={type} onChange={(e) => setType(e.target.value as DependencyType)}>
              {TYPES.map((t) => (
                <option key={t} value={t}>
                  {DEPENDENCY_LABELS[t]} ({t})
                </option>
              ))}
            </select>
          </Field>
          <p className="small muted">
            {willBeLink(type)
              ? `Kept in Jira as a "${d.meta.linkTypes.find((t) => t.id === config.linkTypes[type])?.name}" link.`
              : 'Kept in this structure only: no Jira link type is mapped to this dependency type, or one end is not an issue.'}
          </p>
          <Field label="Lag in days" hint="Days to wait after the first task. Use a negative number to overlap.">
            <input type="number" className="narrow" value={lag} onChange={(e) => setLag(Math.round(Number(e.target.value) || 0))} />
          </Field>
          <label className="check">
            <input type="checkbox" checked={asap} onChange={(e) => setAsap(e.target.checked)} />
            <span>
              As soon as possible
              <span className="field-hint">The second task follows the first exactly, moving earlier as well as later.</span>
            </span>
          </label>
        </>
      )}
    </Dialog>
  );
}

export function MarkerDialog({ d, marker, onClose }: { d: Derived; marker: GanttMarker | { date: string }; onClose: () => void }) {
  const existing = 'id' in marker ? marker : null;
  const [name, setName] = useState(existing?.name ?? '');
  const [date, setDate] = useState(marker.date);
  const [color, setColor] = useState(existing?.color ?? 'purple');
  const [description, setDescription] = useState(existing?.description ?? '');
  const markers = d.payload.structure.gantt.markers;
  const save = async () => {
    if (!name.trim() || !isIsoDate(date)) return toast('A marker needs a name and a date.', 'error');
    const next: GanttMarker = { id: existing?.id ?? `m${Date.now().toString(36)}`, name: name.trim(), date, color, ...(description.trim() ? { description: description.trim() } : {}) };
    const list = existing ? markers.map((m) => (m.id === existing.id ? next : m)) : [...markers, next];
    if (await useStructure.getState().patchGantt({ markers: list })) onClose();
  };
  return (
    <Dialog
      title={existing ? 'Marker' : 'New marker'}
      width={440}
      onClose={onClose}
      footer={
        <>
          {existing && (
            <span className="foot-start">
              <button className="btn btn-danger-quiet" onClick={() => void useStructure.getState().patchGantt({ markers: markers.filter((m) => m.id !== existing.id) }).then(onClose)}>
                Remove marker
              </button>
            </span>
          )}
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn btn-primary" onClick={() => void save()}>
            Save marker
          </button>
        </>
      }
    >
      <p className="dialog-lede">A marker is a labelled line on the chart for a date that matters, such as a release or a freeze.</p>
      <Field label="Name">
        <input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Code freeze" />
      </Field>
      <div className="inline-row">
        <Field label="Date">
          <input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
        </Field>
        <Field label="Colour">
          <select value={color} onChange={(e) => setColor(e.target.value)}>
            {BAR_COLORS.map((c) => (
              <option key={c.key} value={c.key}>
                {c.name}
              </option>
            ))}
          </select>
        </Field>
      </div>
      <Field label="Note">
        <input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Optional" />
      </Field>
    </Dialog>
  );
}

const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const LEAF_MODES: ScheduleMode[] = ['auto', 'manual'];
const PARENT_MODES: ScheduleMode[] = ['bottomUp', 'topDown', 'auto', 'manual'];

export function GanttSettingsDialog({ d, onClose }: { d: Derived; onClose: () => void }) {
  const meta = d.meta;
  const stored = d.payload.structure.gantt;
  // A structure that never had a chart starts from the defaults for this Jira.
  const [cfg, setCfg] = useState<GanttConfig>(() => (stored.enabled || stored.startField ? stored : { ...defaultGantt(meta, false), ...stored, startField: stored.startField || defaultGantt(meta).startField }));
  const [holidays, setHolidays] = useState(stored.calendar.holidays.join('\n'));
  const patch = (p: Partial<GanttConfig>) => setCfg({ ...cfg, ...p });
  const dateField = (f: FieldDef) => f.kind === 'date' && !f.array;
  const mapped = new Set(Object.values(cfg.linkTypes).filter(Boolean));

  const save = async (enabled: boolean) => {
    const dates = holidays.split(/[\s,;]+/).filter(Boolean);
    const bad = dates.find((x) => !/^\d{4}-\d{2}-\d{2}$/.test(x));
    if (bad) return toast(`"${bad}" is not a date. Write holidays as YYYY-MM-DD, one per line.`, 'error');
    if (enabled && (!cfg.startField || !cfg.endField)) return toast('Choose the fields that hold start and finish dates.', 'error');
    if (enabled && cfg.startField === cfg.endField) return toast('Start and finish need two different fields.', 'error');
    if (!cfg.calendar.workdays.length) return toast('Choose at least one working day.', 'error');
    const body: GanttPatch = {
      enabled,
      startField: cfg.startField,
      endField: cfg.endField,
      progress: cfg.progress,
      linkTypes: cfg.linkTypes,
      softLinkTypes: cfg.softLinkTypes.filter((id) => !mapped.has(id)),
      defaultLeafMode: cfg.defaultLeafMode,
      defaultParentMode: cfg.defaultParentMode,
      calendar: { workdays: cfg.calendar.workdays, holidays: [...new Set(dates)].sort() },
      hoursPerDay: cfg.hoursPerDay,
    };
    const s = useStructure.getState();
    if (await s.patchGantt(body)) {
      if (enabled && !stored.enabled) s.set({ showGantt: true });
      onClose();
    }
  };

  return (
    <Dialog
      title="Gantt settings"
      width={620}
      onClose={onClose}
      footer={
        <>
          {stored.enabled && (
            <span className="foot-start">
              <button className="btn btn-danger-quiet" onClick={() => void save(false)}>
                Turn the chart off
              </button>
            </span>
          )}
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn btn-primary" onClick={() => void save(true)}>
            {stored.enabled ? 'Save settings' : 'Turn on the Gantt chart'}
          </button>
        </>
      }
    >
      <h3 className="dialog-section">Dates</h3>
      <p className="dialog-lede">Bars are drawn from two Jira date fields. Moving a bar writes to them.</p>
      <div className="inline-row">
        <Field label="Start date field">
          <select value={cfg.startField} onChange={(e) => patch({ startField: e.target.value })}>
            <option value="">Choose a field</option>
            {meta.fields.filter(dateField).map((f) => (
              <option key={f.id} value={f.id}>
                {f.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Finish date field">
          <select value={cfg.endField} onChange={(e) => patch({ endField: e.target.value })}>
            <option value="">Choose a field</option>
            {meta.fields.filter(dateField).map((f) => (
              <option key={f.id} value={f.id}>
                {f.name}
              </option>
            ))}
          </select>
        </Field>
      </div>

      <h3 className="dialog-section">Scheduling</h3>
      <div className="inline-row">
        <Field label="Tasks without children">
          <select value={cfg.defaultLeafMode} onChange={(e) => patch({ defaultLeafMode: e.target.value as ScheduleMode })}>
            {LEAF_MODES.map((m) => (
              <option key={m} value={m}>
                {m === 'auto' ? 'Auto: moved by dependencies' : 'Manual: stay where they are put'}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Parents">
          <select value={cfg.defaultParentMode} onChange={(e) => patch({ defaultParentMode: e.target.value as ScheduleMode })}>
            {PARENT_MODES.map((m) => (
              <option key={m} value={m}>
                {MODE_LABELS[m]}
              </option>
            ))}
          </select>
        </Field>
      </div>
      <p className="small muted">Any task can be given its own mode from its menu on the chart.</p>

      <h3 className="dialog-section">Dependencies and Jira links</h3>
      <p className="dialog-lede">A dependency type mapped to a Jira link type is stored as that link, so it is visible in Jira. Unmapped types are stored in this structure.</p>
      <div className="map-grid">
        {TYPES.map((t) => (
          <Field key={t} label={`${DEPENDENCY_LABELS[t]} (${t})`}>
            <select
              value={cfg.linkTypes[t] ?? ''}
              onChange={(e) => {
                const next = { ...cfg.linkTypes };
                if (e.target.value) next[t] = e.target.value;
                else delete next[t];
                patch({ linkTypes: next });
              }}
            >
              <option value="">Keep in this structure</option>
              {meta.linkTypes.map((lt) => (
                <option key={lt.id} value={lt.id} disabled={Object.entries(cfg.linkTypes).some(([k, v]) => v === lt.id && k !== t)}>
                  {lt.name} ("{lt.outward}")
                </option>
              ))}
            </select>
          </Field>
        ))}
      </div>
      <fieldset className="check-row">
        <legend>Also draw these links, without scheduling by them</legend>
        {meta.linkTypes
          .filter((lt) => !mapped.has(lt.id))
          .map((lt) => (
            <label key={lt.id} className="check">
              <input
                type="checkbox"
                checked={cfg.softLinkTypes.includes(lt.id)}
                onChange={(e) => patch({ softLinkTypes: e.target.checked ? [...cfg.softLinkTypes, lt.id] : cfg.softLinkTypes.filter((id) => id !== lt.id) })}
              />
              {lt.name}
            </label>
          ))}
      </fieldset>

      <h3 className="dialog-section">Working time</h3>
      <fieldset className="check-row">
        <legend>Working days</legend>
        {WEEKDAYS.map((name, i) => (
          <label key={name} className="check">
            <input
              type="checkbox"
              checked={cfg.calendar.workdays.includes(i + 1)}
              onChange={(e) =>
                patch({ calendar: { ...cfg.calendar, workdays: e.target.checked ? [...cfg.calendar.workdays, i + 1].sort() : cfg.calendar.workdays.filter((w) => w !== i + 1) } })
              }
            />
            {name.slice(0, 3)}
          </label>
        ))}
      </fieldset>
      <div className="inline-row">
        <Field label="Holidays" hint="One date per line, as YYYY-MM-DD.">
          <textarea rows={3} value={holidays} spellCheck={false} onChange={(e) => setHolidays(e.target.value)} placeholder="2026-12-25" />
        </Field>
        <Field label="Hours in a working day" hint="Capacity per person, for the workload panel.">
          <input type="number" className="narrow" min={1} max={24} value={cfg.hoursPerDay} onChange={(e) => patch({ hoursPerDay: Math.max(1, Math.min(24, Number(e.target.value) || 8)) })} />
        </Field>
      </div>

      <h3 className="dialog-section">Progress on bars</h3>
      <ProgressFields meta={meta} value={cfg.progress} onChange={(progress) => patch({ progress })} />
    </Dialog>
  );
}
