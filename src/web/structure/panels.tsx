/**
 * The panel beside the grid: details of the selected row, a Jira search for
 * adding issues, the change history, and the schedule overview.
 */
import { useEffect, useMemo, useState } from 'react';
import { formatDate, formatDateTime, formatDuration, fromDay, isIsoDate, parseDuration, toDay, todayIso } from '../../shared/dates';
import { criticalPath } from '../../shared/gantt';
import { DEPENDENCY_LABELS, MODE_LABELS } from '../../shared/gantt/model';
import type { FieldDef, Issue, IssueDetail, IssueLink, IssueType, ItemId, Named, Priority, Status, User } from '../../shared/types';
import { formatFieldValue, isEmptyValue, issueItem, issueKeyOf, itemType } from '../../shared/values';
import { api, errorMessage } from '../api';
import { syncRollups } from '../gantt/actions';
import { loadComponents, loadSprints, loadUsers, loadVersions, useAsync } from '../hooks';
import { canEdit, toast, useStructure } from '../store';
import { Avatar, Icon, IconButton, StatusLozenge, TypeIcon } from '../ui';
import { addItems, rearrangeBlocker } from './actions';
import { FieldValue, PickList } from './cells';
import type { Derived } from './derived';
import { DRAG_ITEMS } from './Grid';

export function SidePanel({ d, onConvertTask }: { d: Derived; onConvertTask: (item: ItemId) => void }) {
  const panel = useStructure((s) => s.panel);
  const width = 380;
  if (!panel) return null;
  const close = () => useStructure.getState().set({ panel: null });
  const title = panel.kind === 'details' ? 'Details' : panel.kind === 'search' ? 'Add issues from Jira' : panel.kind === 'history' ? 'History' : 'Schedule';
  return (
    <aside className="side" style={{ width }} aria-label={title}>
      <header className="side-head">
        <h2>{title}</h2>
        <IconButton icon="x" label="Close panel" onClick={close} />
      </header>
      <div className="side-body">
        {panel.kind === 'details' && <Details key={panel.item} d={d} item={panel.item} onConvertTask={onConvertTask} />}
        {panel.kind === 'search' && <SearchPanel d={d} />}
        {panel.kind === 'history' && <HistoryPanel d={d} />}
        {panel.kind === 'info' && <SchedulePanel d={d} />}
      </div>
    </aside>
  );
}

// ---------------------------------------------------------------------------
// Details
// ---------------------------------------------------------------------------

const DETAIL_FIELDS = ['assignee', 'reporter', 'priority', 'labels', 'components', 'fixVersions'];

function Details({ d, item, onConvertTask }: { d: Derived; item: ItemId; onConvertTask: (item: ItemId) => void }) {
  const type = itemType(item);
  if (type === 'issue') return <IssueDetails d={d} issueKey={issueKeyOf(item)!} />;
  if (type === 'task') return <TaskDetails d={d} item={item} onConvertTask={onConvertTask} />;
  if (type === 'folder') {
    return (
      <div className="detail">
        <h3 className="detail-title">
          <Icon name="folder" /> {d.stage.src.summary(item) || 'Untitled folder'}
        </h3>
        <p className="muted">A folder exists only in this structure. Rename it in the grid.</p>
        <NoteEditor d={d} item={item} />
      </div>
    );
  }
  return <p className="muted">Select an issue, task or folder to see its details.</p>;
}

function NoteEditor({ d, item }: { d: Derived; item: ItemId }) {
  const saved = d.payload.structure.notes[item] ?? '';
  const [text, setText] = useState(saved);
  useEffect(() => setText(saved), [saved]);
  const editable = canEdit(d.payload);
  return (
    <section className="detail-section">
      <h4>Note in this structure</h4>
      <textarea
        rows={3}
        value={text}
        readOnly={!editable}
        placeholder={editable ? 'Visible to everyone using this structure. Not saved to Jira.' : 'No note.'}
        onChange={(e) => setText(e.target.value)}
        onBlur={() => {
          if (text.trim() !== saved) void useStructure.getState().ops([{ op: 'setNote', item, text }], { quiet: true });
        }}
      />
    </section>
  );
}

/** One labelled value that can be clicked to edit, for the fields a picker or simple input can handle. */
function DetailField({ d, item, def, value }: { d: Derived; item: ItemId; def: FieldDef; value: unknown }) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [text, setText] = useState<string | null>(null);
  const isTask = itemType(item) === 'task';
  const editable = canEdit(d.payload) && (isTask ? !['datetime', 'parent', 'links', 'project', 'issuetype', 'resolution'].includes(def.kind) : def.editable);
  const set = (v: unknown) => void useStructure.getState().setField(item, def.id, v);
  const projectKey = (d.stage.src.fieldValue(item, 'project') as { key?: string } | null)?.key ?? '';
  const options = useAsync<Named[] | User[]>(async () => {
    if (!anchor) return [];
    switch (def.kind) {
      case 'user':
        return (await loadUsers()).filter((u) => u.active !== false);
      case 'priority':
        return d.meta.priorities;
      case 'option':
        return def.options ?? [];
      case 'version':
        return projectKey ? (await loadVersions(projectKey)).filter((v) => !v.archived) : [];
      case 'component':
        return projectKey ? loadComponents(projectKey) : [];
      case 'sprint':
        return (await loadSprints()).filter((sp) => sp.state !== 'closed');
      default:
        return [];
    }
  }, [anchor, def.kind, projectKey]);
  const picker = ['user', 'priority', 'option', 'version', 'component', 'sprint'].includes(def.kind);
  const current = (Array.isArray(value) ? value : isEmptyValue(value) ? [] : [value]) as Named[];
  const multi = Boolean(def.array) && def.kind !== 'sprint';

  const commitText = () => {
    const t = text ?? '';
    setText(null);
    if (def.kind === 'number') {
      if (!t.trim()) return set(null);
      const n = Number(t.replace(',', '.'));
      return Number.isNaN(n) ? toast(`"${t}" is not a number.`, 'error') : set(n);
    }
    if (def.kind === 'duration') {
      if (!t.trim()) return set(null);
      const sec = parseDuration(t);
      return sec === null ? toast(`"${t}" is not a duration. Use a form like 3d 4h.`, 'error') : set(sec);
    }
    if (def.kind === 'label') return set(t.split(/[\s,]+/).filter(Boolean));
    if (def.kind === 'date') return set(isIsoDate(t) ? t : null);
    set(t);
  };
  const startText = () => {
    if (def.kind === 'duration') setText(typeof value === 'number' ? formatDuration(value) : '');
    else if (def.kind === 'label') setText(((value as string[] | null) ?? []).join(' '));
    else setText(isEmptyValue(value) ? '' : String(value));
  };

  return (
    <div className="detail-field">
      <dt>{def.name}</dt>
      <dd>
        {text !== null ? (
          <input
            autoFocus
            type={def.kind === 'date' ? 'date' : 'text'}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onBlur={commitText}
            onKeyDown={(e) => {
              if (e.key === 'Enter') commitText();
              if (e.key === 'Escape') setText(null);
            }}
          />
        ) : (
          <button
            type="button"
            className="detail-value"
            disabled={!editable}
            onClick={(e) => (picker ? setAnchor(e.currentTarget) : startText())}
            title={editable ? `Change ${def.name}` : undefined}
          >
            {isEmptyValue(value) ? <span className="muted">None</span> : <FieldValue value={value} def={def} text={formatFieldValue(value, def.kind)} item={item} d={d} />}
          </button>
        )}
        {anchor && (
          <PickList
            anchor={anchor}
            options={(options.data ?? []).map((o) => ({ id: o.id, name: o.name }))}
            selected={current.map((c) => c.id)}
            multi={multi}
            allowNone
            noneLabel={def.kind === 'user' ? 'Unassigned' : 'None'}
            loading={options.loading}
            onPick={(ids) => {
              const all = (options.data ?? []) as Named[];
              const picked = ids.map((id) => all.find((o) => o.id === id) ?? current.find((c) => c.id === id)).filter(Boolean);
              set(def.array ? picked : picked[0] ?? null);
            }}
            onClose={() => setAnchor(null)}
          />
        )}
      </dd>
    </div>
  );
}

function fieldsFor(d: Derived): FieldDef[] {
  const wk = d.meta.wellKnown;
  const config = d.payload.structure.gantt;
  const ids = [
    ...DETAIL_FIELDS,
    wk.sprint,
    wk.storyPoints,
    config.startField || wk.startDate,
    config.endField || 'duedate',
    'timeoriginalestimate',
    'timeestimate',
    'timespent',
  ].filter((id): id is string => Boolean(id));
  const seen = new Set<string>();
  const out: FieldDef[] = [];
  for (const id of ids) {
    const def = d.meta.fields.find((f) => f.id === id);
    if (def && !seen.has(id)) {
      seen.add(id);
      out.push(def);
    }
  }
  // Custom fields the instance has, after the standard ones.
  for (const def of d.meta.fields) {
    if (def.custom && !seen.has(def.id) && def.id !== wk.rank && def.id !== wk.epicName && def.kind !== 'text') out.push(def);
  }
  return out;
}

function IssueDetails({ d, issueKey }: { d: Derived; issueKey: string }) {
  const item = issueItem(issueKey);
  const etag = d.payload.etag;
  const { data, error, reload } = useAsync<IssueDetail>(() => api.issue(issueKey), [issueKey, etag]);
  const live: Issue | undefined = d.payload.issues[issueKey] ?? data;
  const [comment, setComment] = useState('');
  const [statusAnchor, setStatusAnchor] = useState<HTMLElement | null>(null);
  const [editDesc, setEditDesc] = useState<string | null>(null);
  const [linking, setLinking] = useState(false);
  const editable = canEdit(d.payload);
  const s = useStructure.getState();

  if (error && !live) return <div className="notice notice-error">{error}</div>;
  if (!live) return <p className="muted">Loading…</p>;
  const f = live.fields;
  const status = f.status as Status | null;
  const type = f.issuetype as IssueType | null;
  const description = (data?.fields.description as string | null) ?? (f.description as string | null) ?? '';
  const links = (f.issuelinks as IssueLink[] | null) ?? [];
  const parent = f.parent as { key: string } | null;

  return (
    <div className="detail">
      <div className="detail-key">
        {type && <TypeIcon type={type} />}
        {d.meta.browseUrl ? (
          <a href={`${d.meta.browseUrl}/browse/${issueKey}`} target="_blank" rel="noreferrer">
            {issueKey}
          </a>
        ) : (
          <span>{issueKey}</span>
        )}
        {parent && <span className="muted">in {parent.key}</span>}
      </div>
      <h3 className="detail-title">{String(f.summary ?? '')}</h3>
      <div className="detail-status">
        {status && (
          <button type="button" className="status-btn" disabled={!editable} onClick={(e) => setStatusAnchor(e.currentTarget)} title="Change status">
            <StatusLozenge status={status} />
            {editable && <Icon name="chevronDown" size={12} />}
          </button>
        )}
        {statusAnchor && (
          <PickList
            anchor={statusAnchor}
            options={(data?.transitions ?? []).map((t) => ({ id: t.id, name: t.name, node: <StatusLozenge status={t.to} /> }))}
            selected={[]}
            loading={!data}
            onPick={(ids) => ids[0] && void s.transition(issueKey, ids[0])}
            onClose={() => setStatusAnchor(null)}
          />
        )}
      </div>

      <dl className="detail-fields">
        {fieldsFor(d).map((def) => (
          <DetailField key={def.id} d={d} item={item} def={def} value={f[def.id] ?? null} />
        ))}
      </dl>

      <section className="detail-section">
        <h4>Description</h4>
        {editDesc !== null ? (
          <>
            <textarea autoFocus rows={8} value={editDesc} onChange={(e) => setEditDesc(e.target.value)} />
            <div className="inline-row">
              <button
                className="btn btn-primary"
                onClick={() => {
                  const text = editDesc;
                  setEditDesc(null);
                  void s.updateIssue(issueKey, { description: text }).then(reload);
                }}
              >
                Save description
              </button>
              <button className="btn" onClick={() => setEditDesc(null)}>
                Cancel
              </button>
            </div>
          </>
        ) : (
          <div className="detail-text" onDoubleClick={() => editable && setEditDesc(description)}>
            {description ? description : <span className="muted">No description.</span>}
            {editable && (
              <button className="link small" onClick={() => setEditDesc(description)}>
                Edit
              </button>
            )}
          </div>
        )}
      </section>

      <section className="detail-section">
        <h4>Links</h4>
        <ul className="plain-list">
          {links.map((l) => {
            const lt = d.meta.linkTypes.find((t) => t.id === l.typeId);
            const other = d.payload.issues[l.key];
            return (
              <li key={`${l.id}-${l.direction}`} className="link-row">
                <span className="muted">{l.direction === 'outward' ? lt?.outward : lt?.inward}</span>
                <button className="link" onClick={() => s.set({ panel: { kind: 'details', item: issueItem(l.key) } })}>
                  {l.key}
                </button>
                <span className="link-summary">{other ? String(other.fields.summary ?? '') : ''}</span>
                {editable && <IconButton icon="x" label={`Remove link to ${l.key}`} onClick={() => void s.run(() => api.deleteLink(l.id))} />}
              </li>
            );
          })}
          {links.length === 0 && <li className="muted">No links.</li>}
        </ul>
        {editable && !linking && (
          <button className="link small" onClick={() => setLinking(true)}>
            Add a link
          </button>
        )}
        {linking && <AddLink d={d} issueKey={issueKey} onDone={() => setLinking(false)} />}
      </section>

      <NoteEditor d={d} item={item} />

      <section className="detail-section">
        <h4>Comments</h4>
        <ul className="comments">
          {(data?.comments ?? []).map((c) => (
            <li key={c.id}>
              <div className="comment-head">
                <Avatar user={c.author} size={18} />
                <strong>{c.author.name}</strong>
                <span className="muted">{formatDateTime(c.created)}</span>
              </div>
              <p>{c.body}</p>
            </li>
          ))}
          {data && data.comments.length === 0 && <li className="muted">No comments.</li>}
        </ul>
        {editable && (
          <>
            <textarea rows={2} value={comment} placeholder="Add a comment" onChange={(e) => setComment(e.target.value)} />
            <button
              className="btn"
              disabled={!comment.trim()}
              onClick={() => {
                const body = comment.trim();
                setComment('');
                api.addComment(issueKey, body).then(reload, (err) => toast(errorMessage(err), 'error'));
              }}
            >
              Add comment
            </button>
          </>
        )}
      </section>
      <p className="small muted">
        Created {f.created ? formatDateTime(String(f.created)) : ''}
        {f.updated ? `, updated ${formatDateTime(String(f.updated))}` : ''}
      </p>
    </div>
  );
}

function AddLink({ d, issueKey, onDone }: { d: Derived; issueKey: string; onDone: () => void }) {
  const [choice, setChoice] = useState(`${d.meta.linkTypes[0]?.id ?? ''}:outward`);
  const [other, setOther] = useState('');
  const add = () => {
    const [typeId, direction] = choice.split(':');
    const key = other.trim().toUpperCase();
    if (!typeId || !key) return;
    const [source, target] = direction === 'outward' ? [issueKey, key] : [key, issueKey];
    void useStructure.getState().run(() => api.createLink(typeId, source, target)).then((ok) => ok && onDone());
  };
  return (
    <div className="inline-row">
      <select value={choice} onChange={(e) => setChoice(e.target.value)} aria-label="Link type">
        {d.meta.linkTypes.flatMap((t) => [
          <option key={`${t.id}:outward`} value={`${t.id}:outward`}>
            {t.outward}
          </option>,
          ...(t.inward !== t.outward
            ? [
                <option key={`${t.id}:inward`} value={`${t.id}:inward`}>
                  {t.inward}
                </option>,
              ]
            : []),
        ])}
      </select>
      <input className="narrow-key" value={other} placeholder="Issue key" aria-label="Issue key" onChange={(e) => setOther(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && add()} />
      <button className="btn" onClick={add}>
        Link
      </button>
      <IconButton icon="x" label="Cancel" onClick={onDone} />
    </div>
  );
}

function TaskDetails({ d, item, onConvertTask }: { d: Derived; item: ItemId; onConvertTask: (item: ItemId) => void }) {
  const task = d.stage.src.local(item);
  if (task?.type !== 'task') return <p className="muted">This task no longer exists.</p>;
  const statusDef = d.meta.fields.find((f) => f.id === 'status');
  return (
    <div className="detail">
      <div className="detail-key">
        <span className="glyph glyph-task" />
        <span className="muted">Task in this structure only</span>
      </div>
      <h3 className="detail-title">{d.stage.src.summary(item) || 'Untitled task'}</h3>
      <dl className="detail-fields">
        {statusDef && <TaskStatus d={d} item={item} value={(task.fields.status as Status | null) ?? null} />}
        {fieldsFor(d)
          .filter((def) => !['reporter', 'timespent'].includes(def.id) && !['version', 'component', 'sprint'].includes(def.kind))
          .map((def) => (
            <DetailField key={def.id} d={d} item={item} def={def} value={task.fields[def.id] ?? null} />
          ))}
      </dl>
      <NoteEditor d={d} item={item} />
      {canEdit(d.payload) && (
        <section className="detail-section">
          <button className="btn" onClick={() => onConvertTask(item)}>
            Turn into a Jira issue
          </button>
          <p className="small muted">Use tasks to sketch a plan, then create the real issues once it is agreed.</p>
        </section>
      )}
    </div>
  );
}

function TaskStatus({ d, item, value }: { d: Derived; item: ItemId; value: Status | null }) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  return (
    <div className="detail-field">
      <dt>Status</dt>
      <dd>
        <button type="button" className="detail-value" disabled={!canEdit(d.payload)} onClick={(e) => setAnchor(e.currentTarget)}>
          {value ? <StatusLozenge status={value} /> : <span className="muted">None</span>}
        </button>
        {anchor && (
          <PickList
            anchor={anchor}
            options={d.meta.statuses.map((st) => ({ id: st.id, name: st.name, node: <StatusLozenge status={st} /> }))}
            selected={value ? [value.id] : []}
            allowNone
            onPick={(ids) => void useStructure.getState().setField(item, 'status', d.meta.statuses.find((st) => st.id === ids[0]) ?? null)}
            onClose={() => setAnchor(null)}
          />
        )}
      </dd>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Search and add
// ---------------------------------------------------------------------------

function SearchPanel({ d }: { d: Derived }) {
  const [text, setText] = useState('');
  const [jql, setJql] = useState<string | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const { data, error, loading } = useAsync(async () => (jql === null ? null : api.search(jql, 100)), [jql]);
  const inStructure = useMemo(() => new Set(d.payload.rows.map((r) => r.item)), [d.payload.rows]);
  const blocker = rearrangeBlocker(d);

  const run = () => {
    const t = text.trim();
    if (!t) return setJql(null);
    setPicked(new Set());
    // A bare key or plain words are turned into JQL; anything with an operator is taken as JQL.
    if (/^[A-Za-z][A-Za-z0-9_]*-\d+$/.test(t)) setJql(`key = ${t.toUpperCase()}`);
    else if (/[=~<>!]|\b(in|is|and|or|not|order by)\b/i.test(t)) setJql(t);
    else setJql(`summary ~ "${t.replace(/"/g, '\\"')}" ORDER BY updated DESC`);
  };
  const add = (keys: string[]) => {
    void addItems(d, keys.map(issueItem), null, 'after').then((ok) => {
      if (ok) setPicked(new Set());
    });
  };

  return (
    <div className="search-panel">
      <div className="inline-row">
        <input autoFocus value={text} placeholder="Words, an issue key, or JQL" aria-label="Search Jira" spellCheck={false} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && run()} />
        <button className="btn btn-primary" onClick={run}>
          Search
        </button>
      </div>
      {blocker && <div className="notice">{blocker}</div>}
      {error && <div className="notice notice-error">{error}</div>}
      {loading && jql !== null && <p className="muted">Searching…</p>}
      {data && (
        <>
          <div className="search-meta">
            <span className="muted">
              {data.issues.length === 0 ? 'No issues found.' : `${data.issues.length}${data.truncated ? '+' : ''} found. Drag into the structure, or tick and add.`}
            </span>
            {picked.size > 0 && (
              <button className="btn btn-primary" disabled={Boolean(blocker)} onClick={() => add([...picked])}>
                Add {picked.size}
              </button>
            )}
          </div>
          <ul className="search-results">
            {data.issues.map((issue) => {
              const type = issue.fields.issuetype as IssueType | null;
              const status = issue.fields.status as Status | null;
              const present = inStructure.has(issueItem(issue.key));
              return (
                <li
                  key={issue.key}
                  draggable={!blocker}
                  onDragStart={(e) => {
                    const keys = picked.has(issue.key) ? [...picked] : [issue.key];
                    e.dataTransfer.setData(DRAG_ITEMS, JSON.stringify(keys.map(issueItem)));
                    e.dataTransfer.effectAllowed = 'copy';
                  }}
                >
                  <input
                    type="checkbox"
                    aria-label={`Select ${issue.key}`}
                    checked={picked.has(issue.key)}
                    onChange={(e) => {
                      const next = new Set(picked);
                      if (e.target.checked) next.add(issue.key);
                      else next.delete(issue.key);
                      setPicked(next);
                    }}
                  />
                  {type && <TypeIcon type={type} />}
                  <span className="search-key">{issue.key}</span>
                  <span className="search-summary" title={String(issue.fields.summary ?? '')}>
                    {String(issue.fields.summary ?? '')}
                  </span>
                  {present ? <span className="muted small">in structure</span> : status && <StatusLozenge status={status} />}
                </li>
              );
            })}
          </ul>
        </>
      )}
      {jql === null && (
        <p className="muted">
          Issues you add this way stay where you put them. To keep a structure filled from a query automatically, add an automation rule instead.
        </p>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// History
// ---------------------------------------------------------------------------

function HistoryPanel({ d }: { d: Derived }) {
  const version = d.payload.structure.version;
  const { data, error } = useAsync(() => api.history(d.payload.structure.id), [d.payload.structure.id, version]);
  const s = useStructure.getState();
  const editable = canEdit(d.payload);
  return (
    <div>
      <div className="inline-row">
        <button className="btn" disabled={!editable || !data?.canUndo} onClick={() => void s.undo()}>
          <Icon name="undo" /> Undo
        </button>
        <button className="btn" disabled={!editable || !data?.canRedo} onClick={() => void s.undo(true)}>
          <Icon name="redo" /> Redo
        </button>
      </div>
      <p className="small muted">Undo restores the structure's own rows, folders and notes. A change that was written to Jira, such as a new parent or status, stays in Jira.</p>
      {error && <div className="notice notice-error">{error}</div>}
      <ol className="history">
        {(data?.entries ?? []).map((e) => (
          <li key={e.id}>
            <span>{e.summary}</span>
            <span className="muted small">
              {e.user.name}, {formatDateTime(e.at)}
            </span>
          </li>
        ))}
        {data && data.entries.length === 0 && <li className="muted">No changes recorded yet.</li>}
      </ol>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Schedule overview
// ---------------------------------------------------------------------------

function SchedulePanel({ d }: { d: Derived }) {
  const model = d.values.gantt;
  const today = toDay(todayIso(new Date(d.input.now)));
  const critical = useMemo(() => (model ? criticalPath(model.input) : null), [model]);
  if (!model) return <p className="muted">Turn on the Gantt chart for this structure to see its schedule.</p>;
  const name = (taskId: string) => {
    const t = model.tasks.get(taskId);
    const key = t?.item ? issueKeyOf(t.item) : null;
    const item = t?.item ?? d.stage.index.byId.get(t?.rowIds[0] ?? '')?.item ?? '';
    return `${key ? `${key} ` : ''}${d.stage.src.summary(item)}`;
  };
  const goto = (taskId: string) => {
    const rowId = model.tasks.get(taskId)?.rowIds[0];
    if (!rowId) return;
    const s = useStructure.getState();
    // Open the ancestors so the row can be seen.
    const collapsed = new Set(s.collapsed);
    let p = d.stage.index.parent.get(rowId) ?? null;
    while (p) {
      collapsed.delete(p);
      p = d.stage.index.parent.get(p) ?? null;
    }
    s.setCollapsed(collapsed);
    s.setSelection([rowId], rowId);
    s.set({ reveal: rowId });
  };
  const real = [...model.tasks.values()].filter((t) => !t.virtual);
  const overdue = real.filter((t) => !t.done && t.end !== null && t.end < today && !t.hasChildren).sort((a, b) => a.end! - b.end!);
  const milestones = real.filter((t) => t.milestone && t.end !== null).sort((a, b) => a.end! - b.end!);
  const undated = real.filter((t) => t.start === null && t.end === null && !t.hasChildren);
  const broken = model.deps.filter((x) => model.broken.has(x.id));
  const criticalTasks = critical ? real.filter((t) => critical.tasks.has(t.id) && !t.hasChildren).sort((a, b) => (a.start ?? 0) - (b.start ?? 0)) : [];
  const list = (tasks: typeof real, extra: (t: (typeof real)[number]) => string) => (
    <ul className="plain-list schedule-list">
      {tasks.slice(0, 60).map((t) => (
        <li key={t.id}>
          <button className="link" onClick={() => goto(t.id)}>
            {name(t.id)}
          </button>
          <span className="muted small">{extra(t)}</span>
        </li>
      ))}
      {tasks.length > 60 && <li className="muted small">and {tasks.length - 60} more</li>}
    </ul>
  );
  return (
    <div className="schedule">
      {model.unsynced.size > 0 && canEdit(d.payload) && (
        <div className="notice">
          <p>
            {model.unsynced.size === 1 ? 'One parent has' : `${model.unsynced.size} parents have`} dates in Jira that no longer span their children. The chart shows the correct span.
          </p>
          <button className="btn" onClick={() => void syncRollups(d)}>
            Write the dates to Jira
          </button>
        </div>
      )}
      <details open={broken.length > 0}>
        <summary>
          Dependencies not met <span className="count">{broken.length}</span>
        </summary>
        <ul className="plain-list schedule-list">
          {broken.map((x) => (
            <li key={x.id}>
              <button className="link" onClick={() => goto(x.target)}>
                {name(x.target)}
              </button>
              <span className="muted small">
                {DEPENDENCY_LABELS[x.type].toLowerCase()} after {name(x.source)}
              </span>
            </li>
          ))}
          {broken.length === 0 && <li className="muted">Every dependency is satisfied.</li>}
        </ul>
      </details>
      <details open={overdue.length > 0}>
        <summary>
          Overdue <span className="count">{overdue.length}</span>
        </summary>
        {overdue.length ? list(overdue, (t) => `due ${formatDate(fromDay(t.end!))}, ${today - t.end!} days ago`) : <p className="muted">Nothing is past its finish date.</p>}
      </details>
      <details>
        <summary>
          Critical path <span className="count">{criticalTasks.length}</span>
        </summary>
        <p className="small muted">The chain of tasks that decides the finish date: delay any of them and the end moves.</p>
        {list(criticalTasks, (t) => (t.start !== null && t.end !== null ? `${formatDate(fromDay(t.start))} to ${formatDate(fromDay(t.end))}` : ''))}
      </details>
      <details>
        <summary>
          Milestones <span className="count">{milestones.length}</span>
        </summary>
        {milestones.length ? list(milestones, (t) => formatDate(fromDay(t.end!))) : <p className="muted">Mark a task as a milestone from its menu on the chart.</p>}
      </details>
      <details>
        <summary>
          Without dates <span className="count">{undated.length}</span>
        </summary>
        {undated.length ? list(undated, () => '') : <p className="muted">Every task has dates.</p>}
        {undated.length > 0 && <p className="small muted">Drag across a task's row on the chart to give it dates.</p>}
      </details>
      <details>
        <summary>
          Outside their parent <span className="count">{model.periodWarnings.size}</span>
        </summary>
        <ul className="plain-list schedule-list">
          {[...model.periodWarnings].map(([id, span]) => (
            <li key={id}>
              <button className="link" onClick={() => goto(id)}>
                {name(id)}
              </button>
              <span className="muted small">
                children run {formatDate(fromDay(span.start))} to {formatDate(fromDay(span.end))} ({MODE_LABELS[model.tasks.get(id)!.mode]})
              </span>
            </li>
          ))}
          {model.periodWarnings.size === 0 && <li className="muted">Every parent covers its children.</li>}
        </ul>
      </details>
    </div>
  );
}
