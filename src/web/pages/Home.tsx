import { useMemo, useState } from 'react';
import type { CreateStructureRequest, StructureTemplate } from '../../shared/api';
import { formatDateTime } from '../../shared/dates';
import { atLeast } from '../../shared/defaults';
import { hierarchyLevels } from '../../shared/forest/data';
import type { AccessLevel, StructureSummary } from '../../shared/types';
import { api, errorMessage } from '../api';
import { useAsync, useUsers } from '../hooks';
import { toast, useApp } from '../store';
import { Dialog, Field, Icon, MenuButton } from '../ui';

type Tab = 'current' | 'favorites' | 'archived';

const ACCESS_LABEL: Record<AccessLevel, string> = {
  none: 'No access',
  view: 'Can view',
  edit: 'Can edit',
  automate: 'Can edit and automate',
  control: 'Full control',
};

export function Home() {
  const session = useApp((s) => s.session)!;
  const { data, error, loading, reload } = useAsync(() => api.structures(), []);
  const users = useUsers();
  const [tab, setTab] = useState<Tab>('current');
  const [query, setQuery] = useState('');
  const [creating, setCreating] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<StructureSummary | null>(null);

  const ownerName = (id: string) => (id === session.user.id ? 'You' : users.find((u) => u.id === id)?.name ?? id);
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (data ?? [])
      .filter((s) => (tab === 'archived' ? s.archived : !s.archived && (tab === 'current' || s.favorite)))
      .filter((s) => !q || s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q))
      .sort((a, b) => Number(b.favorite) - Number(a.favorite) || a.name.localeCompare(b.name));
  }, [data, tab, query]);

  const act = async (work: () => Promise<unknown>, done?: string) => {
    try {
      await work();
      if (done) toast(done, 'success');
      reload();
    } catch (err) {
      toast(errorMessage(err), 'error');
    }
  };

  const count = (t: Tab) =>
    (data ?? []).filter((s) => (t === 'archived' ? s.archived : !s.archived && (t === 'current' || s.favorite))).length;

  return (
    <main className="home">
      <div className="home-head">
        <div>
          <h1>Structures</h1>
          <p className="home-lede">
            A structure arranges Jira issues into a hierarchy you choose. Any structure can also be planned as a Gantt chart.
          </p>
        </div>
        <button className="btn btn-primary" onClick={() => setCreating(true)}>
          <Icon name="plus" />
          New structure
        </button>
      </div>

      <div className="home-tools">
        <div className="tabs" role="tablist">
          {(['current', 'favorites', 'archived'] as Tab[]).map((t) => (
            <button key={t} role="tab" aria-selected={tab === t} className={`tab${tab === t ? ' is-active' : ''}`} onClick={() => setTab(t)}>
              {t === 'current' ? 'All' : t === 'favorites' ? 'Favourites' : 'Archived'}
              <span className="tab-count">{count(t)}</span>
            </button>
          ))}
        </div>
        <label className="search-box">
          <Icon name="search" />
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Find a structure" aria-label="Find a structure" />
        </label>
      </div>

      {error && (
        <div className="notice notice-error">
          {error} <button className="link" onClick={reload}>Try again</button>
        </div>
      )}
      {!error && !loading && shown.length === 0 && (
        <div className="empty">
          {data?.length === 0 || (tab === 'current' && !query) ? (
            <>
              <h2>No structures yet</h2>
              <p>Start from a Jira query, or from an empty structure and add issues by hand.</p>
              <button className="btn btn-primary" onClick={() => setCreating(true)}>
                New structure
              </button>
            </>
          ) : (
            <p>{query ? `Nothing matches "${query}".` : tab === 'favorites' ? 'Star a structure to keep it here.' : 'No archived structures.'}</p>
          )}
        </div>
      )}
      {shown.length > 0 && (
        <table className="ledger">
          <thead>
            <tr>
              <th className="ledger-star" />
              <th>Name</th>
              <th>Owner</th>
              <th>Your access</th>
              <th>Last changed</th>
              <th className="ledger-actions" />
            </tr>
          </thead>
          <tbody>
            {shown.map((s) => (
              <tr key={s.id}>
                <td className="ledger-star">
                  <button
                    className={`star${s.favorite ? ' is-on' : ''}`}
                    aria-label={s.favorite ? 'Remove from favourites' : 'Add to favourites'}
                    aria-pressed={s.favorite}
                    onClick={() => void act(() => api.setFavorite(s.id, !s.favorite))}
                  >
                    <Icon name="star" />
                  </button>
                </td>
                <td>
                  <a className="ledger-name" href={`#/s/${s.id}`}>
                    <span className={`kind-glyph${s.ganttEnabled ? ' is-gantt' : ''}`} aria-hidden="true">
                      <i />
                      <i />
                      <i />
                    </span>
                    {s.name}
                  </a>
                  <span className="ledger-kind">{s.ganttEnabled ? 'Gantt chart' : 'Structure'}</span>
                  {s.description && <p className="ledger-desc">{s.description}</p>}
                </td>
                <td>{ownerName(s.ownerId)}</td>
                <td>{ACCESS_LABEL[s.access]}</td>
                <td className="num">{formatDateTime(s.updatedAt)}</td>
                <td className="ledger-actions">
                  <MenuButton
                    className="icon-btn"
                    icon="more"
                    title={`Actions for ${s.name}`}
                    align="right"
                    items={[
                      { label: 'Open', onSelect: () => (location.hash = `#/s/${s.id}`) },
                      { label: 'Make a copy', icon: 'copy', onSelect: () => void act(() => api.copyStructure(s.id), 'Copied') },
                      {
                        label: s.archived ? 'Restore from archive' : 'Archive',
                        disabled: !atLeast(s.access, 'control'),
                        onSelect: () => void act(() => api.updateStructure(s.id, { archived: !s.archived }), s.archived ? 'Restored' : 'Archived'),
                      },
                      { label: '', separator: true },
                      { label: 'Delete', icon: 'trash', danger: true, disabled: !atLeast(s.access, 'control'), onSelect: () => setConfirmDelete(s) },
                    ]}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {creating && <CreateStructureDialog onClose={() => setCreating(false)} />}
      {confirmDelete && (
        <Dialog
          title={`Delete "${confirmDelete.name}"?`}
          width={440}
          onClose={() => setConfirmDelete(null)}
          footer={
            <>
              <button className="btn" onClick={() => setConfirmDelete(null)}>
                Cancel
              </button>
              <button
                className="btn btn-danger"
                onClick={() => {
                  const id = confirmDelete.id;
                  setConfirmDelete(null);
                  void act(() => api.deleteStructure(id), 'Deleted');
                }}
              >
                Delete structure
              </button>
            </>
          }
        >
          <p>The structure, its folders, notes and Gantt settings are removed for everyone. The Jira issues in it are not touched.</p>
        </Dialog>
      )}
    </main>
  );
}

type TemplateKind = StructureTemplate['kind'];

const TEMPLATES: { kind: TemplateKind; title: string; text: string }[] = [
  { kind: 'gantt', title: 'Gantt chart', text: 'The issue hierarchy on a timeline, with dependencies and scheduling: epics, their issues and sub-tasks, and any levels above epics.' },
  { kind: 'agile', title: 'Epics and their issues', text: 'A hierarchy of epics, the issues in them and their sub-tasks, under initiatives or other higher levels where Jira has them.' },
  { kind: 'jql', title: 'Issues from a query', text: 'A flat list from JQL. Group, sort and extend it afterwards.' },
  { kind: 'empty', title: 'Empty', text: 'Add folders and issues by hand, or build your own automation.' },
];

function CreateStructureDialog({ onClose }: { onClose: () => void }) {
  const meta = useApp((s) => s.meta)!;
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [kind, setKind] = useState<TemplateKind>('gantt');
  const [projects, setProjects] = useState<string[]>(meta.projects[0] ? [meta.projects[0].key] : []);
  const [extraJql, setExtraJql] = useState('');
  const [minLevel, setMinLevel] = useState(-1);
  // Lowest first. A roadmap may stop at epics, or at any level that still has one above it.
  const levels = useMemo(() => hierarchyLevels(meta.issueTypes).reverse(), [meta.issueTypes]);
  const topLevel = levels[levels.length - 1]?.level ?? 0;
  const above = levels.filter((l) => l.level >= 2);
  const [everyone, setEveryone] = useState<AccessLevel>('edit');
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const jql = useMemo(() => {
    const parts: string[] = [];
    if (projects.length === 1) parts.push(`project = ${projects[0]}`);
    else if (projects.length > 1) parts.push(`project in (${projects.join(', ')})`);
    if (extraJql.trim()) parts.push(projects.length ? `(${extraJql.trim()})` : extraJql.trim());
    return parts.join(' AND ');
  }, [projects, extraJql]);

  const create = async () => {
    if (!name.trim()) return setProblem('Give the structure a name.');
    if (kind !== 'empty' && !jql) return setProblem('Choose at least one project, or enter a query.');
    setBusy(true);
    setProblem(null);
    try {
      if (kind !== 'empty') {
        const errors = await api.validateJql(jql);
        if (errors.length) {
          setProblem(`The query has a problem: ${errors.join(' ')}`);
          return;
        }
      }
      const template: StructureTemplate =
        kind === 'empty' ? { kind } : kind === 'jql' ? { kind, jql } : { kind, jql, subtasks: minLevel < 0, minLevel };
      const req: CreateStructureRequest = { name: name.trim(), description: description.trim(), template, everyone };
      const doc = await api.createStructure(req);
      location.hash = `#/s/${doc.id}`;
    } catch (err) {
      setProblem(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      title="New structure"
      width={620}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn btn-primary" disabled={busy} onClick={() => void create()}>
            Create structure
          </button>
        </>
      }
    >
      <Field label="Name">
        <input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Q1 delivery plan" />
      </Field>
      <Field label="Description">
        <input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Optional" />
      </Field>
      <fieldset className="choice-set">
        <legend>Start from</legend>
        {TEMPLATES.map((t) => (
          <label key={t.kind} className={`choice${kind === t.kind ? ' is-on' : ''}`}>
            <input type="radio" name="template" checked={kind === t.kind} onChange={() => setKind(t.kind)} />
            <span>
              <strong>{t.title}</strong>
              <span>{t.text}</span>
            </span>
          </label>
        ))}
      </fieldset>
      {kind !== 'empty' && (
        <>
          <fieldset className="check-row">
            <legend>Projects</legend>
            {meta.projects.map((p) => (
              <label key={p.key} className="check">
                <input
                  type="checkbox"
                  checked={projects.includes(p.key)}
                  onChange={(e) => setProjects(e.target.checked ? [...projects, p.key] : projects.filter((k) => k !== p.key))}
                />
                {p.name} <span className="muted">{p.key}</span>
              </label>
            ))}
          </fieldset>
          <Field label="Narrow it down with JQL" hint={jql ? <>Issues come from: <code>{jql}</code></> : undefined}>
            <input value={extraJql} onChange={(e) => setExtraJql(e.target.value)} placeholder='Optional, e.g. fixVersion = "2027.1"' spellCheck={false} />
          </Field>
          {kind !== 'jql' && (
            <Field
              label="Show down to"
              hint={above.length ? `${above.map((l) => l.names.join(', ')).reverse().join(' and ')} rows appear when the project that holds them is ticked.` : undefined}
            >
              <select value={minLevel} onChange={(e) => setMinLevel(Number(e.target.value))}>
                {levels
                  .filter((l) => l.level <= Math.max(1, topLevel - 1))
                  .map((l) => (
                    <option key={l.level} value={l.level}>
                      {l.level < 0 ? 'Sub-tasks (every level)' : l.names.join(', ')}
                    </option>
                  ))}
              </select>
            </Field>
          )}
        </>
      )}
      <Field label="Everyone else">
        <select value={everyone} onChange={(e) => setEveryone(e.target.value as AccessLevel)}>
          <option value="none">Cannot see this structure</option>
          <option value="view">Can view</option>
          <option value="edit">Can edit</option>
          <option value="automate">Can edit and change automation</option>
        </select>
      </Field>
      {problem && <div className="notice notice-error">{problem}</div>}
    </Dialog>
  );
}
