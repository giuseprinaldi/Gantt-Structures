/**
 * Default settings derived from what the connected Jira offers, plus the access-level rules.
 */
import type {
  AccessLevel,
  ColumnSpec,
  FieldDef,
  GanttConfig,
  JiraMeta,
  PermissionRule,
  ProgressSpec,
  StructureDoc,
  User,
  ViewDoc,
} from './types';
import { isEmptyValue } from './values';

export const ACCESS_ORDER: AccessLevel[] = ['none', 'view', 'edit', 'automate', 'control'];

export function atLeast(level: AccessLevel, needed: AccessLevel): boolean {
  return ACCESS_ORDER.indexOf(level) >= ACCESS_ORDER.indexOf(needed);
}

/** The owner and admins have control; otherwise the last matching rule decides; no match means no access. */
export function accessLevel(
  doc: Pick<StructureDoc, 'ownerId' | 'permissions'>,
  user: User,
  isAdmin = false,
): AccessLevel {
  if (isAdmin || doc.ownerId === user.id) return 'control';
  let level: AccessLevel = 'none';
  for (const rule of doc.permissions) {
    const s = rule.subject;
    const applies =
      s.type === 'anyone' ||
      (s.type === 'user' && s.id === user.id) ||
      (s.type === 'group' && (user.groups ?? []).includes(s.name));
    if (applies) level = rule.level;
  }
  return level;
}

export function everyoneRule(level: AccessLevel): PermissionRule[] {
  return level === 'none' ? [] : [{ subject: { type: 'anyone' }, level }];
}

export const DEFAULT_PROGRESS: ProgressSpec = {
  basedOn: 'status',
  weight: 'equal',
  statusPercent: { new: 0, indeterminate: 50, done: 100 },
  applyResolution: true,
};

export function defaultGantt(meta: JiraMeta, enabled = false): GanttConfig {
  const blocks = meta.linkTypes.find((t) => t.name.toLowerCase() === 'blocks');
  return {
    enabled,
    startField: meta.wellKnown.startDate ?? '',
    endField: 'duedate',
    progress: DEFAULT_PROGRESS,
    // A stock Jira has no link types for start-to-start and the like, so only
    // finish-to-start is mapped by default; the other types are kept in the app.
    linkTypes: blocks ? { FS: blocks.id } : {},
    softLinkTypes: [],
    defaultLeafMode: 'auto',
    defaultParentMode: 'bottomUp',
    calendar: { workdays: [1, 2, 3, 4, 5], holidays: [] },
    tasks: {},
    deps: {},
    localDeps: [],
    markers: [],
    hoursPerDay: 8,
  };
}

/** The views every installation starts with. They can be used and copied, not overwritten. */
export function builtInViews(meta: JiraMeta): ViewDoc[] {
  const wk = meta.wellKnown;
  const has = (id: string | undefined): id is string => Boolean(id) && meta.fields.some((f) => f.id === id);
  const field = (fieldId: string, extra: Partial<Extract<ColumnSpec, { type: 'field' }>> = {}): ColumnSpec => ({
    id: `c-${fieldId}`,
    type: 'field',
    fieldId,
    ...extra,
  });
  const key: ColumnSpec = { id: 'c-key', type: 'key' };
  const summary: ColumnSpec = { id: 'c-summary', type: 'summary' };
  const progress: ColumnSpec = { id: 'c-progress', type: 'progress', progress: DEFAULT_PROGRESS };
  const points = has(wk.storyPoints) ? [field(wk.storyPoints, { aggregate: 'sum', name: 'Σ Story Points' })] : [];
  const start = has(wk.startDate) ? [field(wk.startDate)] : [];
  const stamp = '2026-01-01T00:00:00.000Z';
  const view = (id: string, name: string, columns: ColumnSpec[]): ViewDoc => ({
    id,
    name,
    ownerId: '',
    shared: true,
    builtIn: true,
    columns,
    updatedAt: stamp,
  });
  return [
    view('builtin-basic', 'Basic', [key, summary, field('status'), field('assignee'), progress]),
    view('builtin-planning', 'Planning', [
      key, summary, field('status'), field('assignee'), field('priority'), ...points, ...start, field('duedate'), progress,
    ]),
    view('builtin-time', 'Time tracking', [
      key, summary, field('status'), field('assignee'),
      field('timeoriginalestimate', { aggregate: 'sum', name: 'Σ Original Estimate' }),
      field('timeestimate', { aggregate: 'sum', name: 'Σ Remaining' }),
      field('timespent', { aggregate: 'sum', name: 'Σ Time Spent' }),
      { id: 'c-progress-time', type: 'progress', name: 'Progress (time)', progress: { basedOn: 'time', weight: 'time', applyResolution: true } },
    ]),
    view('builtin-gantt', 'Gantt', [
      key, summary,
      { id: 'c-g-start', type: 'gantt', attr: 'start' },
      { id: 'c-g-end', type: 'gantt', attr: 'end' },
      { id: 'c-g-duration', type: 'gantt', attr: 'duration' },
      field('assignee'),
      field('status'),
    ]),
    view('builtin-entry', 'Triage', [
      key, summary, field('issuetype'), field('priority'), field('assignee'), field('labels'), field('fixVersions'),
      { id: 'c-notes', type: 'notes' },
    ]),
  ];
}

/**
 * Converts a normalized field value into the flat "write form" the Jira client
 * accepts (ids instead of objects). See FieldWrites.
 */
export function toWriteForm(def: FieldDef, value: unknown): unknown {
  const one = (v: unknown): unknown => {
    if (isEmptyValue(v)) return null;
    if (typeof v === 'object') {
      const o = v as Record<string, unknown>;
      return def.kind === 'parent' ? o.key ?? null : o.id ?? o.name ?? null;
    }
    return v;
  };
  if (def.array) {
    const list = isEmptyValue(value) ? [] : Array.isArray(value) ? value : [value];
    return list.map(one).filter((v) => v !== null);
  }
  return Array.isArray(value) ? one(value[value.length - 1]) : one(value);
}
