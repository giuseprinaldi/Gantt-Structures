/**
 * How each kind of value looks in the grid, and how it is edited in place.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { Cell } from '../../shared/columns/compute';
import { formatDuration, isIsoDate, parseDuration, toDay, todayIso } from '../../shared/dates';
import { MODE_LABELS } from '../../shared/gantt/model';
import type {
  ColumnSpec,
  FieldDef,
  IssueType,
  ItemId,
  Named,
  Priority,
  ScheduleMode,
  Sprint,
  Status,
  User,
} from '../../shared/types';
import { isEmptyValue, issueKeyOf, itemType, valueLabel } from '../../shared/values';
import { api, errorMessage } from '../api';
import { applyEdits, setTaskMeta } from '../gantt/actions';
import { loadComponents, loadSprints, loadUsers, loadVersions, useAsync } from '../hooks';
import { canEdit, toast, useStructure } from '../store';
import { Avatar, Icon, Popover, PriorityIcon, ProgressBar, StatusLozenge, TypeIcon } from '../ui';
import type { Derived } from './derived';

export const DEFAULT_WIDTH: Record<ColumnSpec['type'], number> = {
  summary: 380,
  key: 96,
  field: 130,
  progress: 120,
  formula: 120,
  notes: 200,
  index: 64,
  count: 80,
  links: 180,
  gantt: 110,
};

export function columnWidth(col: ColumnSpec, d: Pick<Derived, 'stage'>): number {
  if (col.width) return col.width;
  if (col.type === 'field') {
    const kind = d.stage.src.fieldKind(col.fieldId);
    if (kind === 'number' || kind === 'duration') return 104;
    if (kind === 'date') return 110;
    if (kind === 'user') return 150;
  }
  return DEFAULT_WIDTH[col.type];
}

/** Whether a column's values read better right-aligned. */
export function isNumeric(col: ColumnSpec, d: Pick<Derived, 'stage'>): boolean {
  if (col.type === 'count' || (col.type === 'gantt' && col.attr === 'duration')) return true;
  if (col.type === 'formula') return col.format !== undefined && col.format !== 'general' ? col.format !== 'date' && col.format !== 'datetime' : false;
  if (col.type !== 'field') return false;
  const kind = d.stage.src.fieldKind(col.fieldId);
  return kind === 'number' || kind === 'duration' || col.aggregate === 'count';
}

// ---------------------------------------------------------------------------
// Display
// ---------------------------------------------------------------------------

export function CellView({ col, cell, d, item }: { col: ColumnSpec; cell: Cell | undefined; d: Derived; item: ItemId }) {
  if (!cell) return null;
  if (cell.error) {
    return (
      <span className="cell-error" title={cell.error}>
        <Icon name="warning" size={14} /> {cell.error}
      </span>
    );
  }
  if (cell.value === undefined && !cell.text) return null;
  switch (col.type) {
    case 'key': {
      const key = String(cell.value);
      return d.meta.browseUrl ? (
        <a className="cell-key" href={`${d.meta.browseUrl}/browse/${key}`} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}>
          {key}
        </a>
      ) : (
        <span className="cell-key">{key}</span>
      );
    }
    case 'progress':
      return cell.percent === undefined ? null : <ProgressBar percent={cell.percent} />;
    case 'field': {
      if (col.aggregate) {
        return (
          <span className={cell.rolledUp ? 'cell-total' : undefined} title={cell.ownText ? `Own value: ${cell.ownText}` : undefined}>
            {cell.text}
          </span>
        );
      }
      return <FieldValue value={cell.value} def={d.stage.src.field(col.fieldId)} text={cell.text} item={item} d={d} />;
    }
    case 'notes':
      return <span className="cell-note">{cell.text}</span>;
    case 'gantt':
      if (col.attr === 'start' || col.attr === 'end') return <span className={cell.rolledUp ? 'cell-computed' : undefined}>{cell.text}</span>;
      return <span>{cell.text}</span>;
    default:
      return <span>{cell.text}</span>;
  }
}

export function FieldValue({ value, def, text, item, d }: { value: unknown; def: FieldDef | undefined; text: string; item?: ItemId; d?: Derived }) {
  if (isEmptyValue(value)) return null;
  const one = (v: unknown, i = 0): ReactNode => {
    switch (def?.kind) {
      case 'status':
        return <StatusLozenge key={i} status={v as Status} />;
      case 'user':
        return (
          <span key={i} className="cell-user">
            <Avatar user={v as User} size={18} />
            <span>{(v as User).name}</span>
          </span>
        );
      case 'priority':
        return (
          <span key={i} className="cell-icon-text">
            <PriorityIcon priority={v as Priority} />
            <span>{(v as Priority).name}</span>
          </span>
        );
      case 'issuetype':
        return (
          <span key={i} className="cell-icon-text">
            <TypeIcon type={v as IssueType} />
            <span>{(v as IssueType).name}</span>
          </span>
        );
      case 'label':
      case 'component':
      case 'version':
      case 'sprint':
        return (
          <span key={i} className="chip">
            {valueLabel(v)}
          </span>
        );
      default:
        return null;
    }
  };
  if (def && ['status', 'user', 'priority', 'issuetype', 'label', 'component', 'version', 'sprint'].includes(def.kind)) {
    return Array.isArray(value) ? <span className="chips">{value.map((v, i) => one(v, i))}</span> : <>{one(value)}</>;
  }
  if (def?.id === 'duedate' && isIsoDate(value) && item && d && isOverdue(value, item, d)) {
    return (
      <span className="cell-overdue" title="Past its due date and not done">
        {text}
      </span>
    );
  }
  return <span>{text}</span>;
}

function isOverdue(date: string, item: ItemId, d: Derived): boolean {
  const status = d.stage.src.fieldValue(item, 'status') as Status | null;
  return status?.category !== 'done' && toDay(date) < toDay(todayIso(new Date(d.input.now)));
}

// ---------------------------------------------------------------------------
// Editing
// ---------------------------------------------------------------------------

/** Whether a cell can be edited in place, given what the row is and what the viewer may do. */
export function isEditable(col: ColumnSpec, item: ItemId, d: Derived): boolean {
  if (!canEdit(d.payload)) return false;
  const type = itemType(item);
  if (type === 'generator' || type === 'group') return false;
  switch (col.type) {
    case 'summary':
      return true;
    case 'notes':
      return true;
    case 'field': {
      if (col.aggregate || type === 'folder') return false;
      const def = d.stage.src.field(col.fieldId);
      if (!def) return false;
      if (def.kind === 'status') return true;
      if (def.kind === 'parent' || def.kind === 'links' || def.kind === 'project' || def.kind === 'issuetype' || def.kind === 'resolution') return false;
      return type === 'task' ? def.kind !== 'datetime' : def.editable;
    }
    case 'gantt': {
      if (type === 'folder' || !d.values.gantt) return false;
      const task = d.values.gantt.tasks.get(item);
      if (!task) return false;
      if (col.attr === 'mode' || col.attr === 'milestone') return true;
      if (col.attr === 'start' || col.attr === 'end') return task.mode !== 'locked' && !(task.mode === 'bottomUp' && task.hasChildren);
      return false;
    }
    default:
      return false;
  }
}

interface EditorProps {
  col: ColumnSpec;
  item: ItemId;
  rowId: string;
  d: Derived;
  /** The cell element, for anchoring pickers. */
  anchor: HTMLElement;
  /** Text typed to start editing, replacing the current value. */
  initial?: string;
  onDone: () => void;
}

export function CellEditor(props: EditorProps) {
  const { col, item, d, onDone } = props;
  const s = useStructure.getState();
  const type = itemType(item);

  if (col.type === 'summary') {
    return <TextEditor {...props} value={d.stage.src.summary(item)} commit={(text) => (text.trim() ? s.setField(item, 'summary', text.trim()) : undefined)} />;
  }
  if (col.type === 'notes') {
    return <TextEditor {...props} value={d.payload.structure.notes[item] ?? ''} commit={(text) => s.ops([{ op: 'setNote', item, text: text.trim() }], { quiet: true })} />;
  }
  if (col.type === 'gantt') {
    const task = d.values.gantt?.tasks.get(item);
    if (!task) return null;
    if (col.attr === 'mode') {
      const modes: ScheduleMode[] = task.hasChildren ? ['bottomUp', 'topDown', 'auto', 'manual', 'locked'] : ['auto', 'manual', 'locked'];
      return (
        <OptionPicker
          {...props}
          options={modes.map((m) => ({ id: m, name: MODE_LABELS[m] }))}
          selected={[task.mode]}
          onPick={(ids) => void setTaskMeta(d, [item], { mode: ids[0] as ScheduleMode })}
        />
      );
    }
    // Milestone is a plain toggle, done by the grid without opening an editor.
    if (col.attr === 'milestone') return null;
    const which = col.attr === 'start' ? 'start' : 'end';
    const current = which === 'start' ? task.start : task.end;
    return (
      <DateEditor
        {...props}
        value={current === null ? '' : new Date(current * 86400000).toISOString().slice(0, 10)}
        commit={(iso) => {
          const day = iso ? toDay(iso) : null;
          let start = which === 'start' ? day : task.start;
          let end = which === 'end' ? day : task.end;
          // Setting one date on an undated task gives it a single day; keep the pair in order.
          if (start !== null && end === null) end = start;
          if (end !== null && start === null) start = end;
          if (start !== null && end !== null && end < start) {
            if (which === 'start') end = start;
            else start = end;
          }
          void applyEdits(d, [{ id: item, kind: 'set', start, end }], which === 'start' ? 'Change start date' : 'Change finish date');
        }}
      />
    );
  }
  if (col.type !== 'field') return null;
  const def = d.stage.src.field(col.fieldId);
  if (!def) return null;
  const value = d.stage.src.fieldValue(item, col.fieldId);
  const set = (v: unknown) => void s.setField(item, def.id, v);
  const projectKey = (d.stage.src.fieldValue(item, 'project') as { key?: string } | null)?.key ?? '';

  switch (def.kind) {
    case 'status': {
      const key = issueKeyOf(item);
      if (key) return <TransitionPicker {...props} issueKey={key} />;
      return (
        <OptionPicker {...props} options={d.meta.statuses} selected={value ? [(value as Status).id] : []} onPick={(ids) => set(d.meta.statuses.find((x) => x.id === ids[0]) ?? null)} />
      );
    }
    case 'user':
      return <UserPicker {...props} selected={(value as User | null)?.id ?? null} onPick={(u) => set(u)} />;
    case 'priority':
      return <OptionPicker {...props} options={d.meta.priorities} selected={value ? [(value as Priority).id] : []} onPick={(ids) => set(d.meta.priorities.find((x) => x.id === ids[0]) ?? null)} />;
    case 'option':
      return (
        <OptionPicker
          {...props}
          options={def.options ?? []}
          selected={value ? [(value as Named).id] : []}
          allowNone
          onPick={(ids) => set((def.options ?? []).find((x) => x.id === ids[0]) ?? null)}
        />
      );
    case 'version':
    case 'component':
    case 'sprint':
      return <RemotePicker {...props} def={def} projectKey={projectKey} value={value} onPick={set} />;
    case 'label':
      return (
        <TextEditor
          {...props}
          value={((value as string[] | null) ?? []).join(' ')}
          commit={(text) => set(text.split(/[\s,]+/).filter(Boolean))}
        />
      );
    case 'date':
      return <DateEditor {...props} value={isIsoDate(value) ? value : ''} commit={(iso) => set(iso || null)} />;
    case 'number':
      return (
        <TextEditor
          {...props}
          numeric
          value={typeof value === 'number' ? String(value) : ''}
          commit={(text) => {
            if (!text.trim()) return set(null);
            const n = Number(text.replace(',', '.'));
            if (Number.isNaN(n)) return toast(`"${text}" is not a number.`, 'error');
            set(n);
          }}
        />
      );
    case 'duration':
      return (
        <TextEditor
          {...props}
          value={typeof value === 'number' ? formatDuration(value) : ''}
          commit={(text) => {
            if (!text.trim()) return set(null);
            const seconds = parseDuration(text);
            if (seconds === null) return toast(`"${text}" is not a duration. Use a form like 3d 4h.`, 'error');
            set(seconds);
          }}
        />
      );
    default:
      if (type === 'folder') return null;
      return <TextEditor {...props} value={typeof value === 'string' ? value : ''} commit={(text) => set(text)} />;
  }
}

function TextEditor(props: EditorProps & { value: string; numeric?: boolean; commit: (text: string) => unknown }) {
  const [text, setText] = useState(props.initial ?? props.value);
  const ref = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  useEffect(() => {
    ref.current?.focus();
    if (props.initial === undefined) ref.current?.select();
  }, [props.initial]);
  const finish = (save: boolean) => {
    if (done.current) return;
    done.current = true;
    if (save && text !== props.value) props.commit(text);
    props.onDone();
  };
  return (
    <input
      ref={ref}
      className={`cell-input${props.numeric ? ' is-numeric' : ''}`}
      value={text}
      inputMode={props.numeric ? 'decimal' : undefined}
      onChange={(e) => setText(e.target.value)}
      onBlur={() => finish(true)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Enter') finish(true);
        else if (e.key === 'Escape') finish(false);
      }}
      onMouseDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
    />
  );
}

function DateEditor(props: EditorProps & { value: string; commit: (iso: string) => void }) {
  const [text, setText] = useState(props.value);
  const ref = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  useEffect(() => ref.current?.focus(), []);
  const finish = (save: boolean) => {
    if (done.current) return;
    done.current = true;
    if (save && text !== props.value && (text === '' || isIsoDate(text))) props.commit(text);
    props.onDone();
  };
  return (
    <input
      ref={ref}
      type="date"
      className="cell-input"
      value={text}
      onChange={(e) => setText(e.target.value)}
      onBlur={() => finish(true)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Enter') finish(true);
        else if (e.key === 'Escape') finish(false);
      }}
      onMouseDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
    />
  );
}

interface PickOption {
  id: string;
  name: string;
  hint?: string;
  node?: ReactNode;
}

/** A searchable list in a popover. With `multi`, choices toggle and are applied when it closes. */
export function PickList(props: {
  anchor: HTMLElement | { x: number; y: number };
  options: PickOption[];
  selected: string[];
  multi?: boolean;
  allowNone?: boolean;
  noneLabel?: string;
  loading?: boolean;
  onPick: (ids: string[]) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState('');
  const [chosen, setChosen] = useState(props.selected);
  const [active, setActive] = useState(0);
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return props.options.filter((o) => !q || o.name.toLowerCase().includes(q));
  }, [props.options, query]);
  const close = () => {
    if (props.multi && (chosen.length !== props.selected.length || chosen.some((id) => !props.selected.includes(id)))) props.onPick(chosen);
    props.onClose();
  };
  const pick = (id: string | null) => {
    if (props.multi && id !== null) {
      setChosen(chosen.includes(id) ? chosen.filter((x) => x !== id) : [...chosen, id]);
      return;
    }
    props.onPick(id === null ? [] : [id]);
    props.onClose();
  };
  return (
    <Popover anchor={props.anchor} onClose={close} className="picklist">
      <input
        autoFocus
        className="picklist-search"
        value={query}
        placeholder="Type to narrow"
        aria-label="Narrow the list"
        onChange={(e) => {
          setQuery(e.target.value);
          setActive(0);
        }}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'ArrowDown') setActive(Math.min(active + 1, shown.length - 1));
          else if (e.key === 'ArrowUp') setActive(Math.max(active - 1, 0));
          else if (e.key === 'Enter') {
            if (shown[active]) pick(shown[active]!.id);
            if (props.multi) close();
          } else if (e.key === 'Escape') props.onClose();
          else return;
          e.preventDefault();
        }}
      />
      <ul role="listbox" aria-multiselectable={props.multi}>
        {props.allowNone && !query && (
          <li>
            <button type="button" className="menu-item" onClick={() => (props.multi ? (setChosen([]), props.onPick([]), props.onClose()) : pick(null))}>
              <span className="menu-icon" />
              <span className="menu-label muted">{props.noneLabel ?? 'None'}</span>
            </button>
          </li>
        )}
        {shown.map((o, i) => (
          <li key={o.id}>
            <button
              type="button"
              role="option"
              aria-selected={chosen.includes(o.id)}
              className={`menu-item${i === active ? ' is-active' : ''}`}
              onMouseEnter={() => setActive(i)}
              onClick={() => pick(o.id)}
            >
              <span className="menu-icon">{chosen.includes(o.id) && <Icon name="check" />}</span>
              <span className="menu-label">{o.node ?? o.name}</span>
              {o.hint && <span className="menu-hint">{o.hint}</span>}
            </button>
          </li>
        ))}
        {props.loading && <li className="picklist-empty">Loading…</li>}
        {!props.loading && shown.length === 0 && <li className="picklist-empty">Nothing matches.</li>}
      </ul>
    </Popover>
  );
}

function OptionPicker(props: EditorProps & { options: Named[]; selected: string[]; allowNone?: boolean; onPick: (ids: string[]) => void }) {
  return <PickList anchor={props.anchor} options={props.options} selected={props.selected} allowNone={props.allowNone} onPick={props.onPick} onClose={props.onDone} />;
}

function UserPicker(props: EditorProps & { selected: string | null; onPick: (user: User | null) => void }) {
  const { data, loading } = useAsync(loadUsers, []);
  const users = (data ?? []).filter((u) => u.active !== false);
  return (
    <PickList
      anchor={props.anchor}
      options={users.map((u) => ({ id: u.id, name: u.name, node: <span className="cell-user"><Avatar user={u} size={18} /><span>{u.name}</span></span> }))}
      selected={props.selected ? [props.selected] : []}
      allowNone
      noneLabel="Unassigned"
      loading={loading}
      onPick={(ids) => props.onPick(users.find((u) => u.id === ids[0]) ?? null)}
      onClose={props.onDone}
    />
  );
}

/** Versions, components and sprints: lists that come from Jira per project. */
function RemotePicker(props: EditorProps & { def: FieldDef; projectKey: string; value: unknown; onPick: (value: unknown) => void }) {
  const { def, projectKey } = props;
  const { data, loading } = useAsync<Named[]>(
    async () =>
      def.kind === 'version'
        ? (await loadVersions(projectKey)).filter((v) => !v.archived)
        : def.kind === 'component'
          ? loadComponents(projectKey)
          : (await loadSprints()).filter((sp: Sprint) => sp.state !== 'closed'),
    [def.kind, projectKey],
  );
  const current = (Array.isArray(props.value) ? props.value : props.value ? [props.value] : []) as Named[];
  // An issue is in at most one open sprint; versions and components take several values.
  const multi = Boolean(def.array) && def.kind !== 'sprint';
  const options = data ?? [];
  return (
    <PickList
      anchor={props.anchor}
      options={options.map((o) => ({ id: o.id, name: o.name }))}
      selected={current.map((c) => c.id)}
      multi={multi}
      allowNone
      loading={loading}
      onPick={(ids) => {
        const picked = ids.map((id) => options.find((o) => o.id === id) ?? current.find((c) => c.id === id)).filter(Boolean);
        props.onPick(def.array ? picked : picked[0] ?? null);
      }}
      onClose={props.onDone}
    />
  );
}

function TransitionPicker(props: EditorProps & { issueKey: string }) {
  const { data, loading, error } = useAsync(() => api.issue(props.issueKey), [props.issueKey]);
  useEffect(() => {
    if (error) {
      toast(error, 'error');
      props.onDone();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [error]);
  const transitions = data?.transitions ?? [];
  return (
    <PickList
      anchor={props.anchor}
      options={transitions.map((t) => ({ id: t.id, name: t.name === t.to.name ? t.name : `${t.name} → ${t.to.name}`, node: <StatusLozenge status={t.to} /> }))}
      selected={[]}
      loading={loading}
      onPick={(ids) => {
        if (ids[0]) void useStructure.getState().transition(props.issueKey, ids[0]).catch((err) => toast(errorMessage(err), 'error'));
      }}
      onClose={props.onDone}
    />
  );
}
