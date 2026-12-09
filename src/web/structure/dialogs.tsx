/**
 * Dialogs for setting up a structure: automation rules, columns, filters,
 * saved views, sharing, and creating issues.
 */
import { useMemo, useState } from 'react';
import type { Position } from '../../shared/api';
import { AGGREGATE_SYMBOL, columnTitle } from '../../shared/columns/compute';
import { DEFAULT_PROGRESS } from '../../shared/defaults';
import { AGGREGATE_NAMES, FUNCTION_NAMES, compile } from '../../shared/expr';
import { generatorCategory, hierarchyLevels } from '../../shared/forest/data';
import { SjqlError, parseSjql } from '../../shared/sjql';
import type {
  AccessLevel,
  AggregateKind,
  ColumnSpec,
  FieldDef,
  FormulaFormat,
  GeneratorCategory,
  GeneratorSpec,
  JiraMeta,
  LevelRange,
  PermissionRule,
  ProgressSpec,
  TransformSpec,
} from '../../shared/types';
import { itemType } from '../../shared/values';
import { api, errorMessage } from '../api';
import { loadBoards, useAsync, useUsers } from '../hooks';
import { toast, useApp, useStructure } from '../store';
import { Dialog, Field, Icon, IconButton } from '../ui';
import type { Derived } from './derived';

const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);

function FieldSelect(props: { meta: JiraMeta; value: string; onChange: (id: string) => void; accept?: (f: FieldDef) => boolean; allowNone?: string }) {
  const fields = useMemo(() => props.meta.fields.filter(props.accept ?? (() => true)).sort(byName), [props.meta, props.accept]);
  return (
    <select value={props.value} onChange={(e) => props.onChange(e.target.value)}>
      {props.allowNone !== undefined && <option value="">{props.allowNone}</option>}
      {fields.map((f) => (
        <option key={f.id} value={f.id}>
          {f.name}
        </option>
      ))}
    </select>
  );
}

const groupable = (f: FieldDef) => !['text', 'links', 'parent', 'datetime', 'duration'].includes(f.kind) && f.id !== 'summary';
const sortable = (f: FieldDef) => !['text', 'links'].includes(f.kind);

function Buttons(props: { onClose: () => void; onSave: () => void; save: string; busy?: boolean; extra?: React.ReactNode }) {
  return (
    <>
      {props.extra}
      <button className="btn" onClick={props.onClose}>
        Cancel
      </button>
      <button className="btn btn-primary" disabled={props.busy} onClick={props.onSave}>
        {props.save}
      </button>
    </>
  );
}

async function jqlProblem(jql: string): Promise<string | null> {
  if (!jql.trim()) return 'Enter a query.';
  const errors = await api.validateJql(jql);
  return errors.length ? errors.join(' ') : null;
}

function sjqlProblem(text: string): string | null {
  try {
    parseSjql(text);
    return null;
  } catch (err) {
    return err instanceof SjqlError ? err.message : String(err);
  }
}

// ---------------------------------------------------------------------------
// Automation rules
// ---------------------------------------------------------------------------

const RULE_KINDS: { kind: string; category: GeneratorCategory; title: string; text: string; make: (meta: JiraMeta) => GeneratorSpec }[] = [
  { kind: 'insert-jql', category: 'insert', title: 'Issues from a query', text: 'Adds every issue that matches JQL, and keeps the list current.', make: () => ({ kind: 'insert-jql', jql: '' }) },
  { kind: 'insert-board', category: 'insert', title: 'Issues from a board', text: 'Adds the issues on an agile board.', make: () => ({ kind: 'insert-board', boardId: '' }) },
  { kind: 'extend-epic', category: 'extend', title: 'Child issues', text: 'Puts stories, tasks and bugs under their epic, and epics under the levels above them.', make: () => ({ kind: 'extend-children', mode: 'epic' }) },
  { kind: 'extend-subtasks', category: 'extend', title: 'Sub-tasks', text: 'Puts sub-tasks under their parent issue.', make: () => ({ kind: 'extend-children', mode: 'subtasks' }) },
  { kind: 'extend-all', category: 'extend', title: 'All child issues', text: 'Follows the parent field at every level, sub-tasks included.', make: () => ({ kind: 'extend-children', mode: 'all' }) },
  { kind: 'extend-links', category: 'extend', title: 'Linked issues', text: 'Puts linked issues under the issue they are linked from.', make: (m) => ({ kind: 'extend-links', linkTypeId: m.linkTypes[0]?.id ?? '', direction: 'outward' }) },
  { kind: 'group-field', category: 'group', title: 'Group by a field', text: 'Collects issues under a row for each value.', make: () => ({ kind: 'group-field', fieldId: 'assignee' }) },
  { kind: 'sort-field', category: 'sort', title: 'Sort by a field', text: 'Orders siblings by a field.', make: () => ({ kind: 'sort-field', fieldId: 'priority' }) },
  { kind: 'sort-formula', category: 'sort', title: 'Sort by a formula', text: 'Orders siblings by a calculated value.', make: () => ({ kind: 'sort-formula', formula: '' }) },
  { kind: 'filter-jql', category: 'filter', title: 'Keep issues matching a query', text: 'Hides issues that do not match JQL. Parents of matches stay.', make: () => ({ kind: 'filter-jql', jql: '' }) },
  { kind: 'filter-sjql', category: 'filter', title: 'Keep rows by position', text: 'Uses a position query, such as leaf, or child of a matching issue.', make: () => ({ kind: 'filter-sjql', sjql: '' }) },
  { kind: 'filter-text', category: 'filter', title: 'Keep rows containing text', text: 'Matches the summary and key.', make: () => ({ kind: 'filter-text', text: '' }) },
  { kind: 'filter-duplicates', category: 'filter', title: 'Remove top-level duplicates', text: 'Hides an issue at the top level when it also appears under a parent.', make: () => ({ kind: 'filter-duplicates' }) },
];

function ruleKindOf(spec: GeneratorSpec): string {
  return spec.kind === 'extend-children' ? `extend-${spec.mode === 'epic' ? 'epic' : spec.mode === 'subtasks' ? 'subtasks' : 'all'}` : spec.kind;
}

const CATEGORY_TITLE: Record<GeneratorCategory, string> = { insert: 'Insert', extend: 'Extend', group: 'Group', sort: 'Sort', filter: 'Filter' };

function LevelsInput({ value, onChange }: { value: LevelRange | undefined; onChange: (v: LevelRange | undefined) => void }) {
  const mode = !value || (value.from === undefined && value.to === undefined) ? 'all' : 'range';
  return (
    <Field label="Applies to" hint="Level 1 is the level this rule sits on.">
      <div className="inline-row">
        <select value={mode} onChange={(e) => onChange(e.target.value === 'all' ? undefined : { from: 1, to: 1 })}>
          <option value="all">Every level</option>
          <option value="range">Chosen levels</option>
        </select>
        {mode === 'range' && (
          <>
            <span>from</span>
            <input type="number" min={1} className="narrow" value={value?.from ?? 1} onChange={(e) => onChange({ ...value, from: Math.max(1, Number(e.target.value) || 1) })} />
            <span>to</span>
            <input
              type="number"
              min={1}
              className="narrow"
              placeholder="end"
              value={value?.to ?? ''}
              onChange={(e) => onChange({ from: value?.from, ...(e.target.value ? { to: Math.max(1, Number(e.target.value)) } : {}) })}
            />
          </>
        )}
      </div>
    </Field>
  );
}

export function GeneratorDialog(props: { d: Derived; parentId: string | null; existing?: { id: string; rowId: string; spec: GeneratorSpec; disabled: boolean }; onClose: () => void }) {
  const { d, existing } = props;
  const meta = d.meta;
  const [spec, setSpec] = useState<GeneratorSpec | null>(existing?.spec ?? null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const boards = useAsync(loadBoards, []).data ?? [];
  const patch = (p: Partial<GeneratorSpec>) => setSpec({ ...spec!, ...p } as GeneratorSpec);

  const save = async () => {
    if (!spec) return;
    setBusy(true);
    setProblem(null);
    try {
      let bad: string | null = null;
      if (spec.kind === 'insert-jql' || spec.kind === 'filter-jql') bad = await jqlProblem(spec.jql);
      else if (spec.kind === 'insert-board' && !spec.boardId) bad = 'Choose a board.';
      else if (spec.kind === 'filter-sjql') bad = spec.sjql.trim() ? sjqlProblem(spec.sjql) : 'Enter a position query.';
      else if (spec.kind === 'filter-text' && !spec.text.trim()) bad = 'Enter the text to look for.';
      else if (spec.kind === 'sort-formula') bad = spec.formula.trim() ? compile(spec.formula).error?.message ?? null : 'Enter a formula.';
      else if (spec.kind === 'extend-links' && !spec.linkTypeId) bad = 'Choose a link type.';
      if (bad) return setProblem(bad);
      const s = useStructure.getState();
      const ok = existing
        ? await s.ops([{ op: 'updateGenerator', id: existing.id, spec }])
        : await s.ops([{ op: 'addGenerator', spec, parentId: props.parentId }]);
      if (ok) {
        if (!s.automationMode) s.set({ automationMode: true });
        props.onClose();
      }
    } catch (err) {
      setProblem(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  if (!spec) {
    return (
      <Dialog title="Add automation" width={640} onClose={props.onClose}>
        <p className="dialog-lede">
          Automation keeps a structure filled and arranged as Jira changes. Rules run in a fixed order: insert, extend, filter, group, sort.
          {props.parentId ? ' This rule will apply inside the selected row.' : ''}
        </p>
        {(Object.keys(CATEGORY_TITLE) as GeneratorCategory[]).map((cat) => (
          <section key={cat} className="rule-pick">
            <h3>
              <span className={`rule-tag rule-${cat}`}>
                <Icon name="bolt" size={12} />
                {CATEGORY_TITLE[cat]}
              </span>
            </h3>
            <div className="rule-pick-list">
              {RULE_KINDS.filter((k) => k.category === cat).map((k) => (
                <button key={k.kind} type="button" className="rule-pick-item" onClick={() => setSpec(k.make(meta))}>
                  <strong>{k.title}</strong>
                  <span>{k.text}</span>
                </button>
              ))}
            </div>
          </section>
        ))}
      </Dialog>
    );
  }

  const kind = RULE_KINDS.find((k) => k.kind === ruleKindOf(spec))!;
  return (
    <Dialog
      title={`${existing ? 'Change' : 'Add'} rule: ${kind.title}`}
      width={560}
      onClose={props.onClose}
      footer={
        <Buttons
          onClose={props.onClose}
          onSave={() => void save()}
          save={existing ? 'Save rule' : 'Add rule'}
          busy={busy}
          extra={
            existing ? (
              <span className="foot-start">
                <button
                  className="btn"
                  onClick={() => void useStructure.getState().ops([{ op: 'updateGenerator', id: existing.id, disabled: !existing.disabled }]).then(props.onClose)}
                >
                  {existing.disabled ? 'Resume rule' : 'Pause rule'}
                </button>
                <button className="btn btn-danger-quiet" onClick={() => void useStructure.getState().ops([{ op: 'remove', rowIds: [existing.rowId] }]).then(props.onClose)}>
                  Remove rule
                </button>
              </span>
            ) : (
              <span className="foot-start">
                <button className="btn" onClick={() => setSpec(null)}>
                  Back
                </button>
              </span>
            )
          }
        />
      }
    >
      <p className="dialog-lede">{kind.text}</p>
      {(spec.kind === 'insert-jql' || spec.kind === 'filter-jql') && (
        <Field label="JQL">
          <textarea autoFocus rows={3} value={spec.jql} spellCheck={false} onChange={(e) => patch({ jql: e.target.value })} placeholder="project = PLAT AND statusCategory != Done" />
        </Field>
      )}
      {spec.kind === 'insert-jql' && (
        <Field label="Most issues to insert" hint="Protects against a query that matches far more than intended.">
          <input type="number" className="narrow" min={1} max={5000} value={spec.limit ?? 1000} onChange={(e) => patch({ limit: Math.max(1, Number(e.target.value) || 1000) })} />
        </Field>
      )}
      {spec.kind === 'insert-board' && (
        <Field label="Board">
          <select value={spec.boardId} onChange={(e) => patch({ boardId: e.target.value })}>
            <option value="">Choose a board</option>
            {boards.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
          </select>
        </Field>
      )}
      {spec.kind === 'extend-links' && (
        <>
          <Field label="Link type">
            <select value={spec.linkTypeId} onChange={(e) => patch({ linkTypeId: e.target.value })}>
              {meta.linkTypes.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Children are the issues that the parent">
            <select value={spec.direction} onChange={(e) => patch({ direction: e.target.value as 'outward' | 'inward' | 'both' })}>
              {(() => {
                const t = meta.linkTypes.find((x) => x.id === spec.linkTypeId);
                return (
                  <>
                    <option value="outward">{t?.outward ?? 'links to'}</option>
                    <option value="inward">{t?.inward ?? 'is linked from'}</option>
                    <option value="both">either way</option>
                  </>
                );
              })()}
            </select>
          </Field>
        </>
      )}
      {spec.kind === 'filter-sjql' && (
        <Field label="Position query" hint={<>For example <code>leaf</code>, <code>child of [type = Epic]</code> or <code>descendant in folder("Release")</code>.</>}>
          <textarea autoFocus rows={2} value={spec.sjql} spellCheck={false} onChange={(e) => patch({ sjql: e.target.value })} />
        </Field>
      )}
      {spec.kind === 'filter-text' && (
        <Field label="Text">
          <input autoFocus value={spec.text} onChange={(e) => patch({ text: e.target.value })} />
        </Field>
      )}
      {spec.kind === 'group-field' && (
        <>
          <Field label="Field">
            <FieldSelect meta={meta} value={spec.fieldId} accept={groupable} onChange={(fieldId) => patch({ fieldId })} />
          </Field>
          <Field label="Group the rows at level" hint="1 groups the top level. 2 groups what is inside each top-level row, and so on.">
            <input type="number" className="narrow" min={1} max={10} value={spec.level ?? 1} onChange={(e) => patch({ level: Math.max(1, Number(e.target.value) || 1) })} />
          </Field>
        </>
      )}
      {spec.kind === 'sort-field' && (
        <Field label="Field">
          <FieldSelect meta={meta} value={spec.fieldId} accept={sortable} onChange={(fieldId) => patch({ fieldId })} />
        </Field>
      )}
      {spec.kind === 'sort-formula' && (
        <Field label="Formula" hint="Rows are ordered by the value this gives for each of them.">
          <textarea autoFocus rows={3} value={spec.formula} spellCheck={false} onChange={(e) => patch({ formula: e.target.value })} placeholder="story_points / business_value" />
        </Field>
      )}
      {(spec.kind === 'sort-field' || spec.kind === 'sort-formula') && (
        <label className="check">
          <input type="checkbox" checked={spec.descending ?? false} onChange={(e) => patch({ descending: e.target.checked })} />
          Largest first
        </label>
      )}
      {spec.kind === 'extend-children' && spec.mode !== 'subtasks' && (
        <Field label="Go down to" hint="For a roadmap, stop at epics or at a level above them.">
          <select value={spec.minLevel ?? ''} onChange={(e) => patch({ minLevel: e.target.value === '' ? undefined : Number(e.target.value) })}>
            <option value="">{spec.mode === 'all' ? 'The lowest level, sub-tasks included' : 'The lowest level above sub-tasks'}</option>
            {hierarchyLevels(meta.issueTypes)
              // The top level is nobody's child, so stopping there would add nothing.
              .filter((l, i) => l.level >= 1 && (i > 0 || l.level === spec.minLevel))
              .reverse()
              .map((l) => (
                <option key={l.level} value={l.level}>
                  {l.names.join(', ')}
                </option>
              ))}
          </select>
        </Field>
      )}
      {(spec.kind === 'extend-children' || spec.kind === 'extend-links' || spec.kind === 'filter-jql' || spec.kind === 'sort-field' || spec.kind === 'sort-formula') && (
        <LevelsInput value={spec.levels} onChange={(levels) => patch({ levels })} />
      )}
      {(spec.kind === 'extend-children' || spec.kind === 'extend-links' || spec.kind === 'group-field') && (
        <label className="check">
          <input type="checkbox" checked={spec.allowChanges !== false} onChange={(e) => patch({ allowChanges: e.target.checked })} />
          <span>
            Dragging a row updates Jira
            <span className="field-hint">
              {spec.kind === 'group-field'
                ? 'Moving an issue to another group changes the field to that value.'
                : spec.kind === 'extend-links'
                  ? 'Moving an issue under another creates the link there and removes the old one.'
                  : 'Moving an issue under another parent changes its parent in Jira.'}
            </span>
          </span>
        </label>
      )}
      {(spec.kind === 'filter-jql' || spec.kind === 'filter-sjql' || spec.kind === 'filter-text') && (
        <label className="check">
          <input type="checkbox" checked={spec.keepNonIssues !== false} onChange={(e) => patch({ keepNonIssues: e.target.checked })} />
          Always keep folders and local tasks
        </label>
      )}
      {problem && <div className="notice notice-error">{problem}</div>}
      <p className="muted small">Category: {CATEGORY_TITLE[generatorCategory(spec)]}</p>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Columns
// ---------------------------------------------------------------------------

type ColumnType = ColumnSpec['type'];

const COLUMN_TYPES: { type: ColumnType; title: string; text: string }[] = [
  { type: 'field', title: 'Jira field', text: 'Any field, optionally totalled up the hierarchy.' },
  { type: 'progress', title: 'Progress', text: 'Completion rolled up from children.' },
  { type: 'formula', title: 'Formula', text: 'A value calculated from fields and other rows.' },
  { type: 'gantt', title: 'Schedule', text: 'Start, finish, duration and other Gantt values.' },
  { type: 'notes', title: 'Notes', text: 'Free text kept in this structure.' },
  { type: 'links', title: 'Links', text: 'Issues linked to each row.' },
  { type: 'count', title: 'Count', text: 'How many rows are beneath each row.' },
  { type: 'index', title: 'Outline number', text: '1, 1.1, 1.2 and so on.' },
  { type: 'key', title: 'Key', text: 'The issue key.' },
  { type: 'summary', title: 'Summary', text: 'The hierarchy itself.' },
];

const GANTT_ATTRS: { attr: Extract<ColumnSpec, { type: 'gantt' }>['attr']; title: string }[] = [
  { attr: 'start', title: 'Start' },
  { attr: 'end', title: 'Finish' },
  { attr: 'duration', title: 'Duration (working days)' },
  { attr: 'mode', title: 'Scheduling mode' },
  { attr: 'predecessors', title: 'Predecessors' },
  { attr: 'milestone', title: 'Milestone' },
  { attr: 'baselineStart', title: 'Baseline start' },
  { attr: 'baselineEnd', title: 'Baseline finish' },
];

const aggregatable = (f: FieldDef | undefined) => Boolean(f && !f.array && ['number', 'duration', 'date', 'datetime'].includes(f.kind));

function newColumn(type: ColumnType, meta: JiraMeta): ColumnSpec {
  const id = `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
  switch (type) {
    case 'field':
      return { id, type, fieldId: 'status' };
    case 'progress':
      return { id, type, progress: DEFAULT_PROGRESS };
    case 'formula':
      return { id, type, formula: '', name: 'Formula' };
    case 'gantt':
      return { id, type, attr: 'start' };
    default:
      void meta;
      return { id, type } as ColumnSpec;
  }
}

export function ProgressFields({ meta, value, onChange }: { meta: JiraMeta; value: ProgressSpec; onChange: (v: ProgressSpec) => void }) {
  const numberField = (f: FieldDef) => f.kind === 'number';
  return (
    <>
      <Field label="Progress of an issue comes from">
        <select value={value.basedOn} onChange={(e) => onChange({ ...value, basedOn: e.target.value as ProgressSpec['basedOn'] })}>
          <option value="status">Its status (to do 0%, in progress 50%, done 100%)</option>
          <option value="time">Time tracking (logged against remaining)</option>
          <option value="resolution">Whether it is resolved</option>
          <option value="field">A number field holding a percentage</option>
        </select>
      </Field>
      {value.basedOn === 'status' && (
        <Field label="Percent while in progress">
          <input
            type="number"
            className="narrow"
            min={0}
            max={100}
            value={value.statusPercent?.indeterminate ?? 50}
            onChange={(e) => onChange({ ...value, statusPercent: { new: 0, done: 100, ...value.statusPercent, indeterminate: Math.max(0, Math.min(100, Number(e.target.value) || 0)) } })}
          />
        </Field>
      )}
      {value.basedOn === 'field' && (
        <Field label="Percentage field">
          <FieldSelect meta={meta} value={value.fieldId ?? ''} accept={numberField} allowNone="Choose a field" onChange={(fieldId) => onChange({ ...value, fieldId })} />
        </Field>
      )}
      <Field label="A parent's progress weighs its children">
        <select value={value.weight} onChange={(e) => onChange({ ...value, weight: e.target.value as ProgressSpec['weight'] })}>
          <option value="equal">Equally</option>
          <option value="field">By a number field, such as story points</option>
          <option value="time">By their estimates</option>
        </select>
      </Field>
      {value.weight === 'field' && (
        <Field label="Weight field">
          <FieldSelect meta={meta} value={value.weightFieldId ?? ''} accept={numberField} allowNone="Choose a field" onChange={(weightFieldId) => onChange({ ...value, weightFieldId })} />
        </Field>
      )}
      <label className="check">
        <input type="checkbox" checked={value.applyResolution !== false} onChange={(e) => onChange({ ...value, applyResolution: e.target.checked })} />
        A resolved issue is always 100%
      </label>
      <label className="check">
        <input type="checkbox" checked={value.ignoreParent ?? false} onChange={(e) => onChange({ ...value, ignoreParent: e.target.checked })} />
        Leave a parent's own state out of its total
      </label>
    </>
  );
}

export function ColumnDialog({ d, columnId, onClose }: { d: Derived; columnId: string | null; onClose: () => void }) {
  const meta = d.meta;
  const columns = useStructure((s) => s.columns);
  const existing = columns.find((c) => c.id === columnId);
  const [col, setCol] = useState<ColumnSpec | null>(existing ?? null);
  const [query, setQuery] = useState('');
  const patch = (p: Record<string, unknown>) => setCol({ ...col!, ...p } as ColumnSpec);

  const save = () => {
    if (!col) return;
    if (col.type === 'formula') {
      const err = compile(col.formula).error;
      if (!col.formula.trim()) return toast('Enter a formula.', 'error');
      if (err) return toast(err.message, 'error');
    }
    const s = useStructure.getState();
    const clean = { ...col, name: col.name?.trim() || undefined } as ColumnSpec;
    if (!clean.name) delete (clean as { name?: string }).name;
    s.setColumns(existing ? columns.map((c) => (c.id === existing.id ? clean : c)) : [...columns, clean]);
    onClose();
  };

  if (!col) {
    const q = query.trim().toLowerCase();
    const fields = meta.fields.filter((f) => f.kind !== 'links' && f.id !== 'summary' && (!q || f.name.toLowerCase().includes(q))).sort(byName);
    const shown = new Set(columns.filter((c) => c.type === 'field' && !c.aggregate).map((c) => (c as { fieldId: string }).fieldId));
    return (
      <Dialog title="Add a column" width={640} onClose={onClose}>
        <div className="column-pick">
          <div>
            <h3>Jira fields</h3>
            <input autoFocus className="column-pick-search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Find a field" aria-label="Find a field" />
            <ul className="column-pick-fields">
              {fields.map((f) => (
                <li key={f.id}>
                  <button
                    type="button"
                    onClick={() => {
                      const next = { ...newColumn('field', meta), fieldId: f.id } as ColumnSpec;
                      useStructure.getState().setColumns([...columns, next]);
                      onClose();
                    }}
                  >
                    {f.name}
                    {shown.has(f.id) && <span className="muted"> shown</span>}
                  </button>
                  {aggregatable(f) && (
                    <button
                      type="button"
                      className="column-pick-sum"
                      title={`Add ${f.name} totalled up the hierarchy`}
                      onClick={() => setCol({ ...newColumn('field', meta), fieldId: f.id, aggregate: f.kind === 'date' || f.kind === 'datetime' ? 'max' : 'sum' } as ColumnSpec)}
                    >
                      Σ
                    </button>
                  )}
                </li>
              ))}
              {fields.length === 0 && <li className="muted">No field matches.</li>}
            </ul>
          </div>
          <div>
            <h3>Calculated and structure columns</h3>
            <div className="rule-pick-list is-single">
              {COLUMN_TYPES.filter((t) => t.type !== 'field' && (t.type !== 'gantt' || d.payload.structure.gantt.enabled)).map((t) => (
                <button
                  key={t.type}
                  type="button"
                  className="rule-pick-item"
                  onClick={() => {
                    const next = newColumn(t.type, meta);
                    if (['notes', 'links', 'count', 'index', 'key', 'summary'].includes(t.type)) {
                      useStructure.getState().setColumns([...columns, next]);
                      onClose();
                    } else setCol(next);
                  }}
                >
                  <strong>{t.title}</strong>
                  <span>{t.text}</span>
                </button>
              ))}
            </div>
          </div>
        </div>
      </Dialog>
    );
  }

  const def = col.type === 'field' ? meta.fields.find((f) => f.id === col.fieldId) : undefined;
  const compiled = col.type === 'formula' && col.formula.trim() ? compile(col.formula) : null;
  return (
    <Dialog title={existing ? 'Change column' : 'Add a column'} width={560} onClose={onClose} footer={<Buttons onClose={onClose} onSave={save} save={existing ? 'Save column' : 'Add column'} />}>
      <Field label="Heading">
        <input value={col.name ?? ''} placeholder={columnTitle({ ...col, name: undefined } as ColumnSpec, meta)} onChange={(e) => patch({ name: e.target.value })} />
      </Field>
      {col.type === 'field' && (
        <>
          <Field label="Field">
            <FieldSelect meta={meta} value={col.fieldId} accept={(f) => f.kind !== 'links'} onChange={(fieldId) => patch({ fieldId, aggregate: undefined })} />
          </Field>
          {aggregatable(def) && (
            <Field label="Roll up the hierarchy" hint="Each row then shows the value for itself and everything beneath it.">
              <select value={col.aggregate ?? ''} onChange={(e) => patch({ aggregate: (e.target.value || undefined) as AggregateKind | undefined })}>
                <option value="">No, show each row's own value</option>
                {(def!.kind === 'number' || def!.kind === 'duration' ? (['sum', 'avg', 'min', 'max', 'count'] as AggregateKind[]) : (['min', 'max', 'count'] as AggregateKind[])).map((a) => (
                  <option key={a} value={a}>
                    {a === 'sum' ? 'Total (Σ)' : a === 'avg' ? 'Average' : a === 'min' ? (def!.kind.startsWith('date') ? 'Earliest' : 'Smallest') : a === 'max' ? (def!.kind.startsWith('date') ? 'Latest' : 'Largest') : 'Count of rows with a value'}
                  </option>
                ))}
              </select>
            </Field>
          )}
          {col.aggregate && (
            <label className="check">
              <input type="checkbox" checked={col.excludeDuplicates ?? false} onChange={(e) => patch({ excludeDuplicates: e.target.checked })} />
              Count an issue that appears more than once only once
            </label>
          )}
        </>
      )}
      {col.type === 'progress' && <ProgressFields meta={meta} value={col.progress} onChange={(progress) => patch({ progress })} />}
      {col.type === 'gantt' && (
        <Field label="Value">
          <select value={col.attr} onChange={(e) => patch({ attr: e.target.value })}>
            {GANTT_ATTRS.map((a) => (
              <option key={a.attr} value={a.attr}>
                {a.title}
              </option>
            ))}
          </select>
        </Field>
      )}
      {col.type === 'count' && (
        <label className="check">
          <input type="checkbox" checked={col.leavesOnly ?? false} onChange={(e) => patch({ leavesOnly: e.target.checked })} />
          Count only rows with nothing beneath them
        </label>
      )}
      {col.type === 'links' && (
        <Field label="Link type">
          <select value={col.linkTypeId ?? ''} onChange={(e) => patch({ linkTypeId: e.target.value || undefined })}>
            <option value="">Every type</option>
            {meta.linkTypes.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </select>
        </Field>
      )}
      {col.type === 'formula' && (
        <>
          <Field
            label="Formula"
            hint={
              compiled?.error ? (
                <span className="text-error">{compiled.error.message}</span>
              ) : compiled ? (
                <>Uses: {compiled.variables.length ? compiled.variables.join(', ') : 'no fields'}</>
              ) : (
                <>
                  Name fields in lower case with underscores, such as <code>story_points</code> or <code>due_date</code>. Aggregates such as <code>SUM{'{'}story_points{'}'}</code> work over a row and everything beneath it.
                </>
              )
            }
          >
            <textarea autoFocus rows={4} className="formula-input" value={col.formula} spellCheck={false} onChange={(e) => patch({ formula: e.target.value })} placeholder='IF(due_date < TODAY() AND NOT done, "Late", "")' />
          </Field>
          <details className="formula-help">
            <summary>Functions and examples</summary>
            <p>
              <code>SUM{'{'}remaining_estimate{'}'} / 3600</code> hours remaining beneath a row
              <br />
              <code>COUNT#leaves{'{'}key{'}'}</code> issues at the bottom of a branch
              <br />
              <code>DAYS_BETWEEN(TODAY(), due_date)</code> days until due
              <br />
              <code>PARENT{'{'}priority{'}'}</code> a value from the parent row
              <br />
              <code>JQL{'{'}assignee = currentUser(){'}'}</code> whether the row's issue matches a query
            </p>
            <p className="small muted">Aggregates: {AGGREGATE_NAMES.join(', ')}</p>
            <p className="small muted">Functions: {FUNCTION_NAMES.join(', ')}</p>
          </details>
          <div className="inline-row">
            <Field label="Show as">
              <select value={col.format ?? 'general'} onChange={(e) => patch({ format: e.target.value as FormulaFormat })}>
                <option value="general">As calculated</option>
                <option value="number">Number</option>
                <option value="percent">Percent</option>
                <option value="date">Date</option>
                <option value="datetime">Date and time</option>
                <option value="duration">Duration</option>
              </select>
            </Field>
            {(col.format === 'number' || col.format === 'percent') && (
              <Field label="Decimals">
                <input type="number" className="narrow" min={0} max={6} value={col.decimals ?? (col.format === 'percent' ? 0 : 2)} onChange={(e) => patch({ decimals: Math.max(0, Math.min(6, Number(e.target.value) || 0)) })} />
              </Field>
            )}
            <Field label="Then roll up">
              <select value={col.aggregate ?? ''} onChange={(e) => patch({ aggregate: (e.target.value || undefined) as AggregateKind | undefined })}>
                <option value="">No</option>
                {(['sum', 'avg', 'min', 'max', 'count'] as AggregateKind[]).map((a) => (
                  <option key={a} value={a}>
                    {AGGREGATE_SYMBOL[a]}
                  </option>
                ))}
              </select>
            </Field>
          </div>
        </>
      )}
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Transformations
// ---------------------------------------------------------------------------

export function FilterDialog({ onClose }: { onClose: () => void }) {
  const [mode, setMode] = useState<'jql' | 'text' | 'sjql'>('jql');
  const [text, setText] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const add = async () => {
    const bad = mode === 'jql' ? await jqlProblem(text).catch(errorMessage) : mode === 'sjql' ? (text.trim() ? sjqlProblem(text) : 'Enter a position query.') : text.trim() ? null : 'Enter some text.';
    if (bad) return setProblem(bad);
    const t: TransformSpec = mode === 'jql' ? { kind: 'filter-jql', jql: text.trim() } : mode === 'sjql' ? { kind: 'filter-sjql', sjql: text.trim() } : { kind: 'filter-text', text: text.trim() };
    const s = useStructure.getState();
    s.setTransforms([...s.transforms, t]);
    onClose();
  };
  return (
    <Dialog title="Filter what you see" width={520} onClose={onClose} footer={<Buttons onClose={onClose} onSave={() => void add()} save="Apply filter" />}>
      <p className="dialog-lede">This changes only your own view. Parents of matching rows stay visible, dimmed.</p>
      <Field label="Match by">
        <select value={mode} onChange={(e) => setMode(e.target.value as typeof mode)}>
          <option value="jql">JQL</option>
          <option value="text">Text in the summary or key</option>
          <option value="sjql">Position in the structure</option>
        </select>
      </Field>
      <Field label={mode === 'jql' ? 'Query' : mode === 'text' ? 'Text' : 'Position query'} hint={mode === 'sjql' ? <>For example <code>leaf and [status = "In Progress"]</code> or <code>descendant of [priority = Highest]</code>.</> : undefined}>
        <textarea autoFocus rows={2} value={text} spellCheck={false} onChange={(e) => setText(e.target.value)} />
      </Field>
      {problem && <div className="notice notice-error">{problem}</div>}
    </Dialog>
  );
}

export function describeTransform(t: TransformSpec, meta: JiraMeta, columns: ColumnSpec[]): string {
  const fieldName = (id: string) => meta.fields.find((f) => f.id === id)?.name ?? id;
  switch (t.kind) {
    case 'filter-jql':
      return `Filter: ${t.jql}`;
    case 'filter-sjql':
      return `Filter: ${t.sjql}`;
    case 'filter-text':
      return `Filter: "${t.text}"`;
    case 'group-field':
      return `Group: ${fieldName(t.fieldId)}`;
    case 'sort-field':
      return `Sort: ${fieldName(t.fieldId)}${t.descending ? ', descending' : ''}`;
    case 'sort-column': {
      const col = columns.find((c) => c.id === t.columnId);
      return `Sort: ${col ? columnTitle(col, meta) : 'column'}${t.descending ? ', descending' : ''}`;
    }
  }
}

/** Saves the transformations now in use as a named button everyone with the structure can switch on. */
export function QuickTransformDialog({ d, onClose }: { d: Derived; onClose: () => void }) {
  const [name, setName] = useState('');
  const transforms = useStructure((s) => s.transforms);
  const columns = useStructure((s) => s.columns);
  // A sort by a column of the viewer's own view would mean nothing to someone else.
  const portable = transforms.filter((t) => t.kind !== 'sort-column');
  const save = async () => {
    if (!name.trim()) return toast('Give the button a name.', 'error');
    const s = useStructure.getState();
    const id = `q${Date.now().toString(36)}`;
    await s.saveQuickTransforms([...d.payload.structure.quickTransforms, { id, name: name.trim(), transforms: portable }]);
    s.setTransforms(transforms.filter((t) => t.kind === 'sort-column'));
    s.toggleQuick(id);
    onClose();
  };
  return (
    <Dialog title="Save as a quick filter" width={480} onClose={onClose} footer={<Buttons onClose={onClose} onSave={() => void save()} save="Save quick filter" />}>
      <p className="dialog-lede">A quick filter is a button above the grid that anyone using this structure can switch on and off.</p>
      <Field label="Name">
        <input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="My open work" />
      </Field>
      <ul className="plain-list">
        {portable.map((t, i) => (
          <li key={i}>{describeTransform(t, d.meta, columns)}</li>
        ))}
        {portable.length === 0 && <li className="muted">Apply a filter or grouping first.</li>}
      </ul>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

export function SaveViewDialog({ onClose }: { onClose: () => void }) {
  const [name, setName] = useState('');
  const [shared, setShared] = useState(true);
  const save = async () => {
    if (!name.trim()) return toast('Give the view a name.', 'error');
    try {
      const view = await api.createView(name.trim(), shared, useStructure.getState().columns);
      await useApp.getState().reloadViews();
      useStructure.getState().markViewSaved(view);
      toast(`View "${view.name}" saved.`, 'success');
      onClose();
    } catch (err) {
      toast(errorMessage(err), 'error');
    }
  };
  return (
    <Dialog title="Save columns as a new view" width={440} onClose={onClose} footer={<Buttons onClose={onClose} onSave={() => void save()} save="Save view" />}>
      <Field label="Name">
        <input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Release review" />
      </Field>
      <label className="check">
        <input type="checkbox" checked={shared} onChange={(e) => setShared(e.target.checked)} />
        Let everyone use this view
      </label>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Sharing
// ---------------------------------------------------------------------------

export function ShareDialog({ d, onClose }: { d: Derived; onClose: () => void }) {
  const doc = d.payload.structure;
  const users = useUsers();
  const views = useApp((s) => s.views);
  const [name, setName] = useState(doc.name);
  const [description, setDescription] = useState(doc.description);
  const [rules, setRules] = useState<PermissionRule[]>(doc.permissions);
  const [defaultViewId, setDefaultViewId] = useState(doc.defaultViewId ?? '');
  const groups = useMemo(() => [...new Set(users.flatMap((u) => u.groups ?? []))].sort(), [users]);
  const owner = users.find((u) => u.id === doc.ownerId)?.name ?? doc.ownerId;

  const setRule = (i: number, rule: PermissionRule) => setRules(rules.map((r, k) => (k === i ? rule : r)));
  const move = (i: number, by: number) => {
    const next = [...rules];
    const [r] = next.splice(i, 1);
    next.splice(i + by, 0, r!);
    setRules(next);
  };
  const save = async () => {
    if (!name.trim()) return toast('A structure needs a name.', 'error');
    const s = useStructure.getState();
    const ok = await s.run(async () => {
      await api.updateStructure(doc.id, { name: name.trim(), description: description.trim(), permissions: rules, defaultViewId: defaultViewId || null });
    });
    if (ok) {
      await s.refresh(true);
      onClose();
    }
  };

  return (
    <Dialog title="Structure settings" width={600} onClose={onClose} footer={<Buttons onClose={onClose} onSave={() => void save()} save="Save settings" />}>
      <Field label="Name">
        <input value={name} onChange={(e) => setName(e.target.value)} />
      </Field>
      <Field label="Description">
        <input value={description} onChange={(e) => setDescription(e.target.value)} />
      </Field>
      <Field label="View people start with">
        <select value={defaultViewId} onChange={(e) => setDefaultViewId(e.target.value)}>
          <option value="">Chosen automatically</option>
          {views.filter((v) => v.shared).map((v) => (
            <option key={v.id} value={v.id}>
              {v.name}
            </option>
          ))}
        </select>
      </Field>
      <h3 className="dialog-section">Who can use this structure</h3>
      <p className="dialog-lede">
        {owner} owns it and has full control. For everyone else the rules are read top to bottom and the last one that applies wins, so put exceptions below general rules.
      </p>
      <ul className="rule-list">
        {rules.map((rule, i) => (
          <li key={i}>
            <select
              value={rule.subject.type}
              onChange={(e) => {
                const type = e.target.value as PermissionRule['subject']['type'];
                setRule(i, {
                  ...rule,
                  subject: type === 'anyone' ? { type } : type === 'user' ? { type, id: users[0]?.id ?? '' } : { type, name: groups[0] ?? '' },
                });
              }}
            >
              <option value="anyone">Everyone</option>
              <option value="group">Group</option>
              <option value="user">Person</option>
            </select>
            {rule.subject.type === 'user' && (
              <select value={rule.subject.id} onChange={(e) => setRule(i, { ...rule, subject: { type: 'user', id: e.target.value } })}>
                {users.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.name}
                  </option>
                ))}
              </select>
            )}
            {rule.subject.type === 'group' &&
              (groups.length ? (
                <select value={rule.subject.name} onChange={(e) => setRule(i, { ...rule, subject: { type: 'group', name: e.target.value } })}>
                  {groups.map((g) => (
                    <option key={g} value={g}>
                      {g}
                    </option>
                  ))}
                </select>
              ) : (
                <input value={rule.subject.name} placeholder="Jira group name" onChange={(e) => setRule(i, { ...rule, subject: { type: 'group', name: e.target.value } })} />
              ))}
            {rule.subject.type === 'anyone' && <span className="rule-list-fill" />}
            <select value={rule.level} onChange={(e) => setRule(i, { ...rule, level: e.target.value as AccessLevel })}>
              <option value="none">No access</option>
              <option value="view">View</option>
              <option value="edit">Edit</option>
              <option value="automate">Edit and automate</option>
              <option value="control">Full control</option>
            </select>
            <IconButton icon="up" label="Move rule up" disabled={i === 0} onClick={() => move(i, -1)} />
            <IconButton icon="down" label="Move rule down" disabled={i === rules.length - 1} onClick={() => move(i, 1)} />
            <IconButton icon="x" label="Remove rule" onClick={() => setRules(rules.filter((_, k) => k !== i))} />
          </li>
        ))}
        {rules.length === 0 && <li className="muted">No rules: only the owner can open this structure.</li>}
      </ul>
      <button className="btn" onClick={() => setRules([...rules, { subject: { type: 'anyone' }, level: 'view' }])}>
        <Icon name="plus" />
        Add a rule
      </button>
      <p className="small muted">
        View lets people read. Edit adds rearranging rows and editing issues here. Automate adds changing automation rules. Full control adds these settings. What
        someone can do to an issue is still decided by Jira.
      </p>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Creating issues
// ---------------------------------------------------------------------------

export function CreateIssueDialog({ d, position, onClose }: { d: Derived; position: Position; onClose: () => void }) {
  const meta = d.meta;
  // Start from the project of a sibling where there is one: a parent may live in another project
  // than its children, as an initiative does. Failing that, the parent's own project.
  const firstChild = position.parentId ? d.stage.index.children.get(position.parentId)?.find((id) => itemType(d.stage.index.byId.get(id)!.item) === 'issue') : undefined;
  const near = position.afterId ?? firstChild ?? position.parentId ?? null;
  const nearItem = near ? d.stage.index.byId.get(near)?.item : undefined;
  const nearProject = nearItem ? (d.stage.src.fieldValue(nearItem, 'project') as { key?: string } | null)?.key : undefined;
  const parentItem = position.parentId ? d.stage.index.byId.get(position.parentId)?.item : undefined;
  const parentType = parentItem ? (d.stage.src.fieldValue(parentItem, 'issuetype') as { level?: number } | null) : null;
  const wantLevel = parentType?.level === undefined ? null : parentType.level - 1;
  const [projectKey, setProjectKey] = useState(nearProject ?? meta.projects[0]?.key ?? '');
  const [typeId, setTypeId] = useState(() => (meta.issueTypes.find((t) => wantLevel !== null && t.level === wantLevel) ?? meta.issueTypes.find((t) => t.level === 0) ?? meta.issueTypes[0])?.id ?? '');
  const [summary, setSummary] = useState('');
  const [again, setAgain] = useState(false);
  const [busy, setBusy] = useState(false);

  const create = async () => {
    if (!summary.trim()) return toast('Enter a summary.', 'error');
    setBusy(true);
    const ok = await useStructure.getState().ops([{ op: 'createIssue', projectKey, issueTypeId: typeId, fields: { summary: summary.trim() }, ...position }]);
    setBusy(false);
    if (!ok) return;
    if (again) setSummary('');
    else onClose();
  };

  return (
    <Dialog title="New Jira issue" width={520} onClose={onClose} footer={<Buttons onClose={onClose} onSave={() => void create()} save="Create issue" busy={busy} />}>
      <p className="dialog-lede">
        The issue is created in Jira and placed where you are in the structure. Fields implied by its place, such as its epic or the value of the group it lands in, are filled in.
      </p>
      <div className="inline-row">
        <Field label="Project">
          <select value={projectKey} onChange={(e) => setProjectKey(e.target.value)}>
            {meta.projects.map((p) => (
              <option key={p.key} value={p.key}>
                {p.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Type">
          <select value={typeId} onChange={(e) => setTypeId(e.target.value)}>
            {meta.issueTypes.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </select>
        </Field>
      </div>
      <Field label="Summary">
        <input
          autoFocus
          value={summary}
          onChange={(e) => setSummary(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void create();
          }}
        />
      </Field>
      <label className="check">
        <input type="checkbox" checked={again} onChange={(e) => setAgain(e.target.checked)} />
        Keep this open to create another
      </label>
    </Dialog>
  );
}

export function ConvertTaskDialog({ d, item, onClose }: { d: Derived; item: string; onClose: () => void }) {
  const meta = d.meta;
  const [projectKey, setProjectKey] = useState(meta.projects[0]?.key ?? '');
  const [typeId, setTypeId] = useState(meta.issueTypes.find((t) => t.level === 0)?.id ?? '');
  const convert = async () => {
    if (await useStructure.getState().ops([{ op: 'convertTask', item, projectKey, issueTypeId: typeId }])) onClose();
  };
  return (
    <Dialog title="Turn this task into a Jira issue" width={480} onClose={onClose} footer={<Buttons onClose={onClose} onSave={() => void convert()} save="Create issue" />}>
      <p className="dialog-lede">“{d.stage.src.summary(item)}” becomes a real issue with the same summary, dates and other values, and takes the task's place everywhere in this structure.</p>
      <div className="inline-row">
        <Field label="Project">
          <select value={projectKey} onChange={(e) => setProjectKey(e.target.value)}>
            {meta.projects.map((p) => (
              <option key={p.key} value={p.key}>
                {p.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Type">
          <select value={typeId} onChange={(e) => setTypeId(e.target.value)}>
            {meta.issueTypes.filter((t) => !t.subtask).map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </select>
        </Field>
      </div>
    </Dialog>
  );
}
