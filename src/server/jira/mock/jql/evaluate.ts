/**
 * Turns a parsed JQL query into a predicate and comparator over normalized issues.
 *
 * Semantics follow Jira where they are observable:
 *  - negative operators (!=, NOT IN, !~) never match an issue whose field is empty;
 *  - NOT is pushed down to the clauses (De Morgan), so `NOT assignee = x` behaves like `assignee != x`;
 *  - text fields such as summary support only ~ and !~;
 *  - a date-only field is treated as midnight local time, so `due < now()` includes issues due today.
 */
import { parseDuration } from '../../../../shared/dates';
import type {
  FieldDef,
  FieldKind,
  Issue,
  IssueLink,
  IssueType,
  LinkType,
  ParentRef,
  Priority,
  Sprint,
  Status,
  StatusCategory,
  User,
  Version,
  WellKnownFields,
} from '../../../../shared/types';
import { JqlError } from './errors';
import { parseJql, type ClauseNode, type Node, type Operator, type SingleOperand } from './parser';

export interface JqlContext {
  fields: FieldDef[];
  wellKnown: WellKnownFields;
  linkTypes: LinkType[];
  currentUser: User | null;
  now: Date;
  /** For membersOf() via User.groups. */
  users: User[];
  sprints: Sprint[];
  /** In release order per project; the order is used for `fixVersion > x` and ORDER BY. */
  versions: Version[];
  /** For linkedIssues(), and to look up an issue's parent. */
  getIssue(key: string): Issue | undefined;
  /** Optional: resolves priority names in ordering comparisons. Falls back to Jira's default names. */
  priorities?: Priority[];
  /** First day of the week for startOfWeek()/endOfWeek(). Jira takes this from the locale. Default 'monday'. */
  weekStartsOn?: 'monday' | 'sunday';
}

export interface CompiledJql {
  matches(issue: Issue): boolean;
  /** Comparator implementing ORDER BY; returns 0 when there is no ORDER BY. */
  compare(a: Issue, b: Issue): number;
  hasOrderBy: boolean;
}

// ---------------------------------------------------------------------------
// Fields
// ---------------------------------------------------------------------------

type EvalKind =
  | 'text' // contains-only (summary, description, multi-line text)
  | 'string' // exact match or contains
  | 'label'
  | 'number'
  | 'duration'
  | 'date'
  | 'datetime'
  | 'user'
  | 'project'
  | 'status'
  | 'priority'
  | 'issuetype'
  | 'resolution'
  | 'version'
  | 'sprint'
  | 'named'
  | 'key'
  | 'parent'
  | 'epic'
  | 'statusCategory';

interface FieldInfo {
  label: string;
  kind: EvalKind;
  sortable: boolean;
  /** The field's values for an issue; an empty array means the field is empty. */
  get(issue: Issue): unknown[];
}

interface Env {
  ctx: JqlContext;
  fieldCache: Map<string, FieldInfo>;
}

type Alias =
  | { special: 'key' | 'statusCategory' | 'parent' | 'epic' | 'text' }
  | { id: string; kind: EvalKind; force?: boolean }
  | { wellKnown: keyof WellKnownFields; kind: EvalKind };

const ALIASES: Record<string, Alias> = {
  key: { special: 'key' },
  issuekey: { special: 'key' },
  issue: { special: 'key' },
  id: { special: 'key' },
  type: { id: 'issuetype', kind: 'issuetype' },
  issuetype: { id: 'issuetype', kind: 'issuetype' },
  project: { id: 'project', kind: 'project' },
  status: { id: 'status', kind: 'status' },
  statuscategory: { special: 'statusCategory' },
  resolution: { id: 'resolution', kind: 'resolution' },
  assignee: { id: 'assignee', kind: 'user' },
  reporter: { id: 'reporter', kind: 'user' },
  creator: { id: 'creator', kind: 'user' },
  priority: { id: 'priority', kind: 'priority' },
  labels: { id: 'labels', kind: 'label' },
  component: { id: 'components', kind: 'named' },
  components: { id: 'components', kind: 'named' },
  fixversion: { id: 'fixVersions', kind: 'version' },
  fixversions: { id: 'fixVersions', kind: 'version' },
  affectedversion: { id: 'versions', kind: 'version' },
  affectsversion: { id: 'versions', kind: 'version' },
  affectedversions: { id: 'versions', kind: 'version' },
  sprint: { wellKnown: 'sprint', kind: 'sprint' },
  parent: { special: 'parent' },
  'epic link': { special: 'epic' },
  'epic name': { wellKnown: 'epicName', kind: 'string' },
  summary: { id: 'summary', kind: 'text', force: true },
  description: { id: 'description', kind: 'text', force: true },
  environment: { id: 'environment', kind: 'text', force: true },
  text: { special: 'text' },
  created: { id: 'created', kind: 'datetime' },
  createddate: { id: 'created', kind: 'datetime' },
  updated: { id: 'updated', kind: 'datetime' },
  updateddate: { id: 'updated', kind: 'datetime' },
  due: { id: 'duedate', kind: 'date' },
  duedate: { id: 'duedate', kind: 'date' },
  resolved: { id: 'resolutiondate', kind: 'datetime' },
  resolutiondate: { id: 'resolutiondate', kind: 'datetime' },
  originalestimate: { id: 'timeoriginalestimate', kind: 'duration' },
  timeoriginalestimate: { id: 'timeoriginalestimate', kind: 'duration' },
  remainingestimate: { id: 'timeestimate', kind: 'duration' },
  timeestimate: { id: 'timeestimate', kind: 'duration' },
  timespent: { id: 'timespent', kind: 'duration' },
  'story points': { wellKnown: 'storyPoints', kind: 'number' },
  storypoints: { wellKnown: 'storyPoints', kind: 'number' },
  'story point estimate': { wellKnown: 'storyPoints', kind: 'number' },
  'start date': { wellKnown: 'startDate', kind: 'date' },
  startdate: { wellKnown: 'startDate', kind: 'date' },
  rank: { wellKnown: 'rank', kind: 'string' },
};

const KIND_OF_DEF: Record<FieldKind, EvalKind | null> = {
  string: 'string',
  text: 'text',
  number: 'number',
  duration: 'duration',
  date: 'date',
  datetime: 'datetime',
  user: 'user',
  option: 'named',
  status: 'status',
  issuetype: 'issuetype',
  priority: 'priority',
  project: 'project',
  resolution: 'resolution',
  version: 'version',
  component: 'named',
  sprint: 'sprint',
  label: 'label',
  parent: 'parent',
  links: null,
};

const TEXT_ONLY_IDS = new Set(['summary', 'description', 'environment']);

function listOf(raw: unknown): unknown[] {
  if (raw === null || raw === undefined || raw === '') return [];
  if (Array.isArray(raw)) return raw.filter((x) => x !== null && x !== undefined && x !== '');
  return [raw];
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

function lower(v: unknown): string {
  return typeof v === 'string' ? v.toLowerCase() : v === null || v === undefined ? '' : String(v).toLowerCase();
}

function idOf(v: unknown): string {
  if (isObj(v)) return v.id === undefined || v.id === null ? '' : String(v.id);
  return v === null || v === undefined ? '' : String(v);
}

function fieldFromDef(def: FieldDef, label: string): FieldInfo {
  const mapped = KIND_OF_DEF[def.kind];
  if (!mapped) throw new JqlError(`Field '${label}' cannot be used in a search.`);
  const kind: EvalKind = TEXT_ONLY_IDS.has(def.id) ? 'text' : mapped;
  return { label, kind, sortable: true, get: (issue) => listOf(issue.fields[def.id]) };
}

function fieldFromAlias(alias: Alias, label: string, env: Env): FieldInfo | undefined {
  const { ctx } = env;
  if ('special' in alias) {
    switch (alias.special) {
      case 'key':
        return { label, kind: 'key', sortable: true, get: (issue) => [issue] };
      case 'statusCategory':
        return {
          label,
          kind: 'statusCategory',
          sortable: true,
          get: (issue) => {
            const status = issue.fields.status as Status | null | undefined;
            return status?.category ? [status.category] : [];
          },
        };
      case 'parent':
        return { label, kind: 'parent', sortable: true, get: (issue) => listOf(issue.fields.parent) };
      case 'epic':
        return {
          label,
          kind: 'epic',
          sortable: true,
          get: (issue) => {
            const parent = issue.fields.parent as ParentRef | null | undefined;
            if (!parent) return [];
            const parentIssue = ctx.getIssue(parent.key);
            const type = parentIssue?.fields.issuetype as IssueType | undefined;
            return parentIssue && type?.level === 1 ? [parentIssue] : [];
          },
        };
      case 'text': {
        const ids = new Set<string>(['summary', 'description', 'environment']);
        for (const def of ctx.fields) {
          if ((def.kind === 'string' || def.kind === 'text') && !def.array) ids.add(def.id);
        }
        return {
          label,
          kind: 'text',
          sortable: false,
          get: (issue) => {
            const out: unknown[] = [];
            for (const id of ids) {
              const v = issue.fields[id];
              if (typeof v === 'string' && v !== '') out.push(v);
            }
            return out;
          },
        };
      }
    }
  }
  let id: string | undefined;
  let force = false;
  if ('wellKnown' in alias) {
    id = ctx.wellKnown[alias.wellKnown];
    if (!id) return undefined;
  } else {
    id = alias.id;
    force = alias.force === true;
  }
  const def = ctx.fields.find((d) => d.id === id);
  const fromDef = def ? KIND_OF_DEF[def.kind] : null;
  const kind = force || !fromDef ? alias.kind : fromDef;
  const fieldId = id;
  return { label, kind, sortable: true, get: (issue) => listOf(issue.fields[fieldId]) };
}

function resolveField(name: string, pos: number, env: Env): FieldInfo {
  const lc = name.trim().toLowerCase();
  const cached = env.fieldCache.get(lc);
  if (cached) return cached;
  const { fields } = env.ctx;
  let info: FieldInfo | undefined;
  try {
    const cf = /^cf\[(\d+)\]$/.exec(lc);
    if (cf) {
      const def = fields.find((d) => d.id === `customfield_${cf[1]}`);
      if (def) info = fieldFromDef(def, name);
    } else {
      const alias = Object.hasOwn(ALIASES, lc) ? ALIASES[lc] : undefined;
      if (alias) info = fieldFromAlias(alias, name, env);
      if (!info) {
        const def =
          fields.find((d) => d.jqlNames.some((n) => n.toLowerCase() === lc)) ??
          fields.find((d) => d.id.toLowerCase() === lc) ??
          fields.find((d) => d.name.toLowerCase() === lc);
        if (def) info = fieldFromDef(def, name);
      }
    }
  } catch (err) {
    if (err instanceof JqlError && err.position === undefined) err.position = pos;
    throw err;
  }
  if (!info) {
    throw new JqlError(`Field '${name}' does not exist or you do not have permission to view it.`, pos);
  }
  env.fieldCache.set(lc, info);
  return info;
}

// ---------------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------------

type OffsetUnit = 'minute' | 'hour' | 'day' | 'week' | 'month' | 'year';

interface OffsetPart {
  amount: number;
  unit: OffsetUnit;
}

const RELATIVE_RE = /^[+-]?\d+[mhdwMyHDWY](\s+[+-]?\d+[mhdwMyHDWY])*$/;

function unitOf(letter: string): OffsetUnit {
  if (letter === 'm') return 'minute';
  if (letter === 'M') return 'month';
  switch (letter.toLowerCase()) {
    case 'h':
      return 'hour';
    case 'd':
      return 'day';
    case 'w':
      return 'week';
    default:
      return 'year';
  }
}

/** Parses "-1d", "+1M", "-1w 2d" or, with a default unit, a bare "-1". A leading sign carries to later parts. */
function parseOffset(text: string, defaultUnit: OffsetUnit | null): OffsetPart[] | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const re = /([+-]?)\s*(\d+)\s*([mhdwMyHDWY]?)\s*/y;
  const parts: OffsetPart[] = [];
  let sign = 1;
  let index = 0;
  while (index < trimmed.length) {
    re.lastIndex = index;
    const m = re.exec(trimmed);
    if (!m || m[0].length === 0) return null;
    if (m[1] === '-') sign = -1;
    else if (m[1] === '+') sign = 1;
    let unit: OffsetUnit;
    if (m[3]) unit = unitOf(m[3]);
    else if (defaultUnit) unit = defaultUnit;
    else return null;
    parts.push({ amount: sign * Number(m[2]), unit });
    index = re.lastIndex;
  }
  return parts.length ? parts : null;
}

function addMonths(d: Date, months: number): Date {
  const target = new Date(d.getTime());
  const day = target.getDate();
  target.setDate(1);
  target.setMonth(target.getMonth() + months);
  const daysInMonth = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate();
  target.setDate(Math.min(day, daysInMonth));
  return target;
}

function applyOffset(date: Date, parts: OffsetPart[]): Date {
  let d = new Date(date.getTime());
  for (const p of parts) {
    switch (p.unit) {
      case 'minute':
        d = new Date(d.getTime() + p.amount * 60_000);
        break;
      case 'hour':
        d = new Date(d.getTime() + p.amount * 3_600_000);
        break;
      case 'day':
        d.setDate(d.getDate() + p.amount);
        break;
      case 'week':
        d.setDate(d.getDate() + p.amount * 7);
        break;
      case 'month':
        d = addMonths(d, p.amount);
        break;
      case 'year':
        d = addMonths(d, p.amount * 12);
        break;
    }
  }
  return d;
}

type Period = 'day' | 'week' | 'month' | 'year';

function snap(d: Date, period: Period, end: boolean, weekStartsOn: 'monday' | 'sunday'): Date {
  const y = d.getFullYear();
  const m = d.getMonth();
  const date = d.getDate();
  let start: Date;
  let next: Date;
  switch (period) {
    case 'day':
      start = new Date(y, m, date);
      next = new Date(y, m, date + 1);
      break;
    case 'week': {
      const dow = d.getDay(); // 0 = Sunday
      const back = weekStartsOn === 'sunday' ? dow : (dow + 6) % 7;
      start = new Date(y, m, date - back);
      next = new Date(y, m, date - back + 7);
      break;
    }
    case 'month':
      start = new Date(y, m, 1);
      next = new Date(y, m + 1, 1);
      break;
    case 'year':
      start = new Date(y, 0, 1);
      next = new Date(y + 1, 0, 1);
      break;
  }
  return end ? new Date(next.getTime() - 1) : start;
}

/** Milliseconds of a field value: a date-only value is midnight local time. */
function valueMs(v: unknown): number | null {
  if (v instanceof Date) return v.getTime();
  if (typeof v === 'number') return v;
  if (typeof v !== 'string') return null;
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (dateOnly) return new Date(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3])).getTime();
  const ms = Date.parse(v);
  return Number.isNaN(ms) ? null : ms;
}

function nextDayMs(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
}

// ---------------------------------------------------------------------------
// Operands
// ---------------------------------------------------------------------------

type Scalar =
  | { type: 'empty' }
  | { type: 'text'; text: string; quoted: boolean; pos: number }
  /** An instant. `day` is true for a date-only literal, which `=` matches as the whole day. */
  | { type: 'date'; ms: number; day: boolean }
  /** A function result that can only be tested for equality. */
  | { type: 'test'; test: (v: unknown) => boolean };

interface Scalars {
  scalars: Scalar[];
  /** True for functions that return a list and so need IN / NOT IN. */
  list: boolean;
  funcName?: string;
}

const UNSUPPORTED_FUNCTIONS = new Set([
  'issuehistory',
  'votedissues',
  'watchedissues',
  'updatedby',
  'lastlogin',
  'currentlogin',
  'componentsleadbyuser',
  'projectsleadbyuser',
  'projectswhereuserhaspermission',
  'projectswhereuserhasrole',
  'approved',
  'approver',
  'myapproval',
  'mypending',
  'breached',
  'completed',
  'paused',
  'running',
  'withincalendarhours',
  'elapsed',
  'remaining',
]);

function evalFunction(op: Extract<SingleOperand, { type: 'func' }>, env: Env): Scalars {
  const { ctx } = env;
  const name = op.name.toLowerCase();
  const args = op.args;
  const expectArgs = (min: number, max: number): void => {
    if (args.length < min || args.length > max) {
      const want = min === max ? `${min}` : `${min} to ${max}`;
      throw new JqlError(
        `Function '${op.name}' expects ${want} argument${max === 1 ? '' : 's'} but got ${args.length}.`,
        op.pos,
      );
    }
  };
  const idSet = (ids: Iterable<string>): Scalar => {
    const set = new Set(ids);
    return { type: 'test', test: (v) => set.has(idOf(v)) };
  };

  const dateFn = /^(startof|endof)(day|week|month|year)$/.exec(name);
  if (dateFn) {
    expectArgs(0, 1);
    const end = dateFn[1] === 'endof';
    const period = dateFn[2] as Period;
    const weekStartsOn = ctx.weekStartsOn ?? 'monday';
    let d = snap(ctx.now, period, end, weekStartsOn);
    if (args[0] !== undefined && args[0].trim() !== '') {
      const parts = parseOffset(args[0], period);
      if (!parts) {
        throw new JqlError(
          `'${args[0]}' is not a valid increment for function '${op.name}'. Use e.g. "-1d", "+2w" or "+1M".`,
          op.pos,
        );
      }
      d = applyOffset(d, parts);
      // Month lengths differ, so keep "end of month/year" at the end after a month or year step.
      if (end && (period === 'month' || period === 'year') && parts.some((p) => p.unit === 'month' || p.unit === 'year')) {
        d = snap(d, period, true, weekStartsOn);
      }
    }
    return { scalars: [{ type: 'date', ms: d.getTime(), day: false }], list: false };
  }

  switch (name) {
    case 'now':
      expectArgs(0, 0);
      return { scalars: [{ type: 'date', ms: ctx.now.getTime(), day: false }], list: false };

    case 'currentuser': {
      expectArgs(0, 0);
      const user = ctx.currentUser;
      return { scalars: [{ type: 'test', test: (v) => user !== null && idOf(v) === user.id }], list: false };
    }

    case 'membersof': {
      expectArgs(1, 1);
      const group = args[0]!.toLowerCase();
      const members = ctx.users.filter((u) => (u.groups ?? []).some((g) => g.toLowerCase() === group));
      return { scalars: [idSet(members.map((u) => u.id))], list: true, funcName: op.name };
    }

    case 'opensprints':
    case 'closedsprints':
    case 'futuresprints': {
      expectArgs(0, 0);
      const state: Sprint['state'] = name === 'opensprints' ? 'active' : name === 'closedsprints' ? 'closed' : 'future';
      return {
        scalars: [idSet(ctx.sprints.filter((s) => s.state === state).map((s) => s.id))],
        list: true,
        funcName: op.name,
      };
    }

    case 'releasedversions':
    case 'unreleasedversions':
    case 'latestreleasedversion':
    case 'earliestunreleasedversion': {
      const projects = args.map((a) => a.toLowerCase());
      const released = name === 'releasedversions' || name === 'latestreleasedversion';
      const pool = ctx.versions.filter(
        (v) =>
          !v.archived &&
          v.released === released &&
          (projects.length === 0 || projects.includes(v.projectKey.toLowerCase())),
      );
      if (name === 'releasedversions' || name === 'unreleasedversions') {
        return { scalars: [idSet(pool.map((v) => v.id))], list: true, funcName: op.name };
      }
      // One version per project: the last released or the first unreleased, in ctx.versions order.
      const perProject = new Map<string, Version>();
      for (const v of pool) {
        if (released || !perProject.has(v.projectKey)) perProject.set(v.projectKey, v);
      }
      return { scalars: [idSet([...perProject.values()].map((v) => v.id))], list: false };
    }

    case 'linkedissues': {
      expectArgs(1, 2);
      const key = args[0]!;
      const issue = ctx.getIssue(key) ?? ctx.getIssue(key.toUpperCase());
      if (!issue) throw new JqlError(`Issue '${key}' could not be found in function '${op.name}'.`, op.pos);
      let links = listOf(issue.fields.issuelinks) as IssueLink[];
      if (args[1] !== undefined) {
        const want = args[1].toLowerCase();
        const known = ctx.linkTypes.some(
          (t) => t.name.toLowerCase() === want || t.outward.toLowerCase() === want || t.inward.toLowerCase() === want,
        );
        if (!known) {
          throw new JqlError(`Issue link type '${args[1]}' could not be found in function '${op.name}'.`, op.pos);
        }
        links = links.filter((l) => {
          const type: LinkType | undefined = ctx.linkTypes.find((t) => t.id === l.typeId);
          if (!type) return false;
          const outward = type.outward.toLowerCase();
          const inward = type.inward.toLowerCase();
          // A description is directional and read from the named issue: "KEY <description> other".
          // Only an argument that is no description of the type is taken as its name (either direction).
          if (want === outward || want === inward) return (l.direction === 'outward' ? outward : inward) === want;
          return type.name.toLowerCase() === want;
        });
      }
      const keys = new Set(links.map((l) => l.key.toUpperCase()));
      const test = (v: unknown): boolean => {
        const k = isObj(v) && typeof v.key === 'string' ? v.key : typeof v === 'string' ? v : '';
        return keys.has(k.toUpperCase());
      };
      return { scalars: [{ type: 'test', test }], list: true, funcName: op.name };
    }

    case 'subtaskissuetypes':
    case 'standardissuetypes': {
      expectArgs(0, 0);
      const wantSubtask = name === 'subtaskissuetypes';
      const test = (v: unknown): boolean => isObj(v) && typeof v.subtask === 'boolean' && v.subtask === wantSubtask;
      return { scalars: [{ type: 'test', test }], list: true, funcName: op.name };
    }
  }

  if (UNSUPPORTED_FUNCTIONS.has(name)) {
    throw new JqlError(`Function '${op.name}' is not supported by the mock Jira search.`, op.pos);
  }
  throw new JqlError(`Unable to find JQL function '${op.name}'.`, op.pos);
}

function scalarsOf(operand: SingleOperand, env: Env): Scalars {
  switch (operand.type) {
    case 'empty':
      return { scalars: [{ type: 'empty' }], list: false };
    case 'value':
      return {
        scalars: [{ type: 'text', text: operand.text, quoted: operand.quoted, pos: operand.pos }],
        list: false,
      };
    case 'func':
      return evalFunction(operand, env);
  }
}

// ---------------------------------------------------------------------------
// Matching by kind
// ---------------------------------------------------------------------------

type TextScalar = Extract<Scalar, { type: 'text' }>;
type DateScalar = Extract<Scalar, { type: 'date' }>;

const CATEGORY_NAMES: Record<string, StatusCategory> = {
  new: 'new',
  'to do': 'new',
  todo: 'new',
  '2': 'new',
  indeterminate: 'indeterminate',
  'in progress': 'indeterminate',
  '4': 'indeterminate',
  done: 'done',
  complete: 'done',
  '3': 'done',
};

const CATEGORY_ORDER: Record<string, number> = { new: 0, indeterminate: 1, done: 2 };

const DEFAULT_PRIORITY_RANKS: Record<string, number> = {
  highest: 0,
  blocker: 0,
  high: 1,
  critical: 1,
  medium: 2,
  major: 2,
  low: 3,
  minor: 3,
  lowest: 4,
  trivial: 4,
};

function isDateKind(kind: EvalKind): boolean {
  return kind === 'date' || kind === 'datetime';
}

function dateScalar(s: TextScalar | DateScalar, f: FieldInfo, env: Env): DateScalar {
  if (s.type === 'date') return s;
  const text = s.text.trim();
  const abs = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{2}))?$/.exec(text);
  if (abs) {
    const hasTime = abs[4] !== undefined;
    const d = new Date(
      Number(abs[1]),
      Number(abs[2]) - 1,
      Number(abs[3]),
      hasTime ? Number(abs[4]) : 0,
      hasTime ? Number(abs[5]) : 0,
    );
    if (!Number.isNaN(d.getTime())) return { type: 'date', ms: d.getTime(), day: !hasTime };
  }
  if (RELATIVE_RE.test(text)) {
    const parts = parseOffset(text, null);
    if (parts) return { type: 'date', ms: applyOffset(env.ctx.now, parts).getTime(), day: false };
  }
  if (/^\d{10,}$/.test(text)) return { type: 'date', ms: Number(text), day: false };
  throw new JqlError(
    `Date value '${s.text}' for field '${f.label}' is invalid. Valid formats include: 'yyyy/MM/dd HH:mm', ` +
      `'yyyy-MM-dd HH:mm', 'yyyy/MM/dd', 'yyyy-MM-dd', or a period format e.g. '-5d', '4w 2d'.`,
    s.pos,
  );
}

function numberOperand(s: TextScalar, f: FieldInfo): number {
  const n = Number(s.text.trim());
  if (s.text.trim() === '' || !Number.isFinite(n)) {
    throw new JqlError(`Value '${s.text}' is not a number for field '${f.label}'.`, s.pos);
  }
  return n;
}

/** Seconds. As in Jira, a bare number is minutes. */
function durationOperand(s: TextScalar, f: FieldInfo): number {
  const text = s.text.trim();
  if (/^\d+(\.\d+)?$/.test(text)) return Math.round(Number(text) * 60);
  const seconds = parseDuration(text);
  if (seconds === null) {
    throw new JqlError(
      `Value '${s.text}' is not a valid duration for field '${f.label}'. Use e.g. '4h', '2d' or '1w 2d'.`,
      s.pos,
    );
  }
  return seconds;
}

function splitKey(key: string): { project: string; num: number } | null {
  const m = /^(.+)-(\d+)$/.exec(key.trim());
  return m ? { project: m[1]!.toUpperCase(), num: Number(m[2]) } : null;
}

function requireText(s: Scalar, f: FieldInfo): TextScalar {
  if (s.type === 'text') return s;
  throw new JqlError(`A date value cannot be compared with field '${f.label}'.`);
}

/** Words that mean "no value" for a field, such as `resolution = Unresolved`. */
function isEmptyWord(s: Scalar, f: FieldInfo): boolean {
  return f.kind === 'resolution' && s.type === 'text' && s.text.trim().toLowerCase() === 'unresolved';
}

function eqMatcher(s: Exclude<Scalar, { type: 'empty' }>, f: FieldInfo, env: Env, opName: string): (v: unknown) => boolean {
  if (s.type === 'test') return s.test;

  if (isDateKind(f.kind)) {
    const d = dateScalar(s, f, env);
    if (d.day) {
      const from = d.ms;
      const to = nextDayMs(d.ms);
      return (v) => {
        const ms = valueMs(v);
        return ms !== null && ms >= from && ms < to;
      };
    }
    const minute = Math.floor(d.ms / 60_000);
    return (v) => {
      const ms = valueMs(v);
      return ms !== null && Math.floor(ms / 60_000) === minute;
    };
  }

  const t = requireText(s, f);
  const text = t.text;
  const lc = text.trim().toLowerCase();

  switch (f.kind) {
    case 'text':
      throw new JqlError(
        `The operator '${opName}' is not supported by the '${f.label}' field. Use '~' to search text.`,
        t.pos,
      );
    case 'string':
    case 'label':
      return (v) => lower(v) === lc;
    case 'number': {
      const n = numberOperand(t, f);
      return (v) => typeof v === 'number' && v === n;
    }
    case 'duration': {
      const n = durationOperand(t, f);
      return (v) => typeof v === 'number' && v === n;
    }
    case 'user':
      return (v) => isObj(v) && (idOf(v) === text || lower(v.name) === lc || (v.email !== undefined && lower(v.email) === lc));
    case 'project':
      return (v) => isObj(v) && (idOf(v) === text || lower(v.key) === lc || lower(v.name) === lc);
    case 'key':
    case 'parent':
      return (v) => isObj(v) && (lower(v.key) === lc || idOf(v) === text);
    case 'epic': {
      const epicName = env.ctx.wellKnown.epicName;
      return (v) => {
        if (!isObj(v)) return false;
        if (lower(v.key) === lc || idOf(v) === text) return true;
        const fields = isObj(v.fields) ? v.fields : {};
        return (epicName !== undefined && lower(fields[epicName]) === lc && lc !== '') || lower(fields.summary) === lc;
      };
    }
    case 'statusCategory': {
      const category = CATEGORY_NAMES[lc];
      if (!category) {
        throw new JqlError(`The value '${text}' does not exist for the field '${f.label}'.`, t.pos);
      }
      return (v) => v === category;
    }
    case 'status':
    case 'priority':
    case 'issuetype':
    case 'resolution':
    case 'version':
    case 'sprint':
    case 'named':
      return (v) => (isObj(v) ? idOf(v) === text || lower(v.name) === lc : lower(v) === lc);
    case 'date':
    case 'datetime':
      // Handled above.
      return () => false;
  }
}

/** Builds `v -> sign(v - operand)`; null when the two cannot be ordered. */
function cmpFn(s: Exclude<Scalar, { type: 'empty' }>, f: FieldInfo, env: Env, opName: string): (v: unknown) => number | null {
  const unsupported = (): JqlError =>
    new JqlError(`The operator '${opName}' is not supported by the '${f.label}' field.`, s.type === 'text' ? s.pos : undefined);

  if (isDateKind(f.kind)) {
    if (s.type === 'test') throw unsupported();
    const d = dateScalar(s, f, env);
    return (v) => {
      const ms = valueMs(v);
      return ms === null ? null : ms - d.ms;
    };
  }
  if (s.type !== 'text') throw unsupported();

  switch (f.kind) {
    case 'number': {
      const n = numberOperand(s, f);
      return (v) => (typeof v === 'number' ? v - n : null);
    }
    case 'duration': {
      const n = durationOperand(s, f);
      return (v) => (typeof v === 'number' ? v - n : null);
    }
    case 'priority': {
      const lc = s.text.trim().toLowerCase();
      const known = env.ctx.priorities?.find((p) => p.id === s.text || p.name.toLowerCase() === lc);
      const rank = known ? known.rank : env.ctx.priorities ? undefined : DEFAULT_PRIORITY_RANKS[lc];
      if (rank === undefined) {
        throw new JqlError(`The value '${s.text}' does not exist for the field '${f.label}'.`, s.pos);
      }
      // A smaller rank is more urgent, and "greater" in JQL means more urgent.
      return (v) => (isObj(v) && typeof v.rank === 'number' ? rank - v.rank : null);
    }
    case 'version': {
      const lc = s.text.trim().toLowerCase();
      const versions = env.ctx.versions;
      const targets = versions.filter((v) => v.id === s.text || v.name.toLowerCase() === lc);
      if (targets.length === 0) {
        throw new JqlError(`The value '${s.text}' does not exist for the field '${f.label}'.`, s.pos);
      }
      const indexOf = (id: string): number => versions.findIndex((v) => v.id === id);
      return (v) => {
        if (!isObj(v)) return null;
        const target = targets.find((t) => t.projectKey === v.projectKey);
        if (!target) return null;
        const a = indexOf(idOf(v));
        const b = indexOf(target.id);
        return a < 0 || b < 0 ? null : a - b;
      };
    }
    case 'key': {
      const target = splitKey(s.text);
      if (!target) throw new JqlError(`'${s.text}' is not a valid issue key for the field '${f.label}'.`, s.pos);
      return (v) => {
        const own = isObj(v) && typeof v.key === 'string' ? splitKey(v.key) : null;
        return own && own.project === target.project ? own.num - target.num : null;
      };
    }
    default:
      throw unsupported();
  }
}

/**
 * Text search: every term must occur (case-insensitive substring); a part in double
 * quotes must occur as a phrase; `*` and `?` inside a term are wildcards.
 */
function containsMatcher(s: Exclude<Scalar, { type: 'empty' }>, f: FieldInfo, opName: string): (v: unknown) => boolean {
  if (f.kind !== 'text' && f.kind !== 'string') {
    throw new JqlError(
      `The operator '${opName}' is not supported by the '${f.label}' field.`,
      s.type === 'text' ? s.pos : undefined,
    );
  }
  if (s.type !== 'text') throw new JqlError(`The operator '${opName}' needs a text value for field '${f.label}'.`);
  const terms: ((text: string) => boolean)[] = [];
  const re = /"([^"]*)"|(\S+)/g;
  for (let m = re.exec(s.text); m; m = re.exec(s.text)) {
    if (m[1] !== undefined) {
      const phrase = m[1].trim().toLowerCase();
      if (phrase) terms.push((text) => text.includes(phrase));
      continue;
    }
    const raw = m[2]!.toLowerCase().replace(/^[*?]+|[*?]+$/g, '');
    if (!raw) continue;
    if (/[*?]/.test(raw)) {
      const pattern = raw
        .split(/([*?])/)
        .map((part) => (part === '*' ? '\\S*' : part === '?' ? '\\S' : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
        .join('');
      const termRe = new RegExp(pattern);
      terms.push((text) => termRe.test(text));
    } else {
      terms.push((text) => text.includes(raw));
    }
  }
  if (terms.length === 0) {
    throw new JqlError(`The text query for field '${f.label}' is empty.`, s.pos);
  }
  return (v) => {
    const text = lower(v);
    return terms.every((t) => t(text));
  };
}

// ---------------------------------------------------------------------------
// Clauses
// ---------------------------------------------------------------------------

type Pred = (issue: Issue) => boolean;

function singleScalar(operand: SingleOperand, env: Env, op: Operator): Scalar {
  const { scalars, list, funcName } = scalarsOf(operand, env);
  if (list) {
    const instead = op === '!=' ? 'NOT IN' : 'IN';
    throw new JqlError(
      `Function '${funcName ?? ''}' returns a list of values and cannot be used with '${op}'; use ${instead}.`,
      operand.pos,
    );
  }
  return scalars[0]!;
}

function compileClause(c: ClauseNode, env: Env): Pred {
  const f = resolveField(c.field, c.fieldPos, env);
  const opName = c.op.toUpperCase();
  const isEmpty: Pred = (issue) => f.get(issue).length === 0;
  const notEmpty: Pred = (issue) => f.get(issue).length > 0;

  switch (c.op) {
    case 'is':
      return isEmpty;
    case 'is not':
      return notEmpty;

    case '=':
    case '!=': {
      const s = singleScalar(c.operand as SingleOperand, env, c.op);
      if (s.type === 'empty' || isEmptyWord(s, f)) return c.op === '=' ? isEmpty : notEmpty;
      const m = eqMatcher(s, f, env, opName);
      if (c.op === '=') return (issue) => f.get(issue).some(m);
      return (issue) => {
        const values = f.get(issue);
        return values.length > 0 && !values.some(m);
      };
    }

    case 'in':
    case 'not in': {
      const items = c.operand.type === 'list' ? c.operand.items : [c.operand];
      let hasEmpty = false;
      const matchers: ((v: unknown) => boolean)[] = [];
      for (const item of items) {
        for (const s of scalarsOf(item, env).scalars) {
          if (s.type === 'empty' || isEmptyWord(s, f)) hasEmpty = true;
          else matchers.push(eqMatcher(s, f, env, opName));
        }
      }
      const any = (v: unknown): boolean => matchers.some((m) => m(v));
      if (c.op === 'in') {
        return (issue) => {
          const values = f.get(issue);
          return values.length === 0 ? hasEmpty : values.some(any);
        };
      }
      return (issue) => {
        const values = f.get(issue);
        return values.length > 0 && !values.some(any);
      };
    }

    case '>':
    case '>=':
    case '<':
    case '<=': {
      const s = singleScalar(c.operand as SingleOperand, env, c.op);
      if (s.type === 'empty') {
        throw new JqlError(`The operator '${opName}' does not support EMPTY for field '${f.label}'.`, c.operand.pos);
      }
      const cmp = cmpFn(s, f, env, opName);
      const test: (r: number) => boolean =
        c.op === '>' ? (r) => r > 0 : c.op === '>=' ? (r) => r >= 0 : c.op === '<' ? (r) => r < 0 : (r) => r <= 0;
      return (issue) =>
        f.get(issue).some((v) => {
          const r = cmp(v);
          return r !== null && test(r);
        });
    }

    case '~':
    case '!~': {
      const s = singleScalar(c.operand as SingleOperand, env, c.op);
      if (s.type === 'empty') return c.op === '~' ? isEmpty : notEmpty;
      const m = containsMatcher(s, f, opName);
      if (c.op === '~') return (issue) => f.get(issue).some(m);
      return (issue) => {
        const values = f.get(issue);
        return values.length > 0 && !values.some(m);
      };
    }
  }
}

const INVERSE: Record<Operator, Operator> = {
  '=': '!=',
  '!=': '=',
  '>': '<=',
  '>=': '<',
  '<': '>=',
  '<=': '>',
  '~': '!~',
  '!~': '~',
  in: 'not in',
  'not in': 'in',
  is: 'is not',
  'is not': 'is',
};

/** Pushes NOT down to the clauses, as Jira does, so a negated clause still skips empty fields. */
function pushNot(node: Node, negate: boolean): Node {
  switch (node.type) {
    case 'not':
      return pushNot(node.child, !negate);
    case 'and':
    case 'or': {
      const children = node.children.map((child) => pushNot(child, negate));
      const type = negate ? (node.type === 'and' ? 'or' : 'and') : node.type;
      return { type, children };
    }
    case 'clause':
      return negate ? { ...node, op: INVERSE[node.op] } : node;
  }
}

function compileNode(node: Node, env: Env): Pred {
  switch (node.type) {
    case 'clause':
      try {
        return compileClause(node, env);
      } catch (err) {
        if (err instanceof JqlError && err.position === undefined) err.position = node.operand.pos;
        throw err;
      }
    case 'and': {
      const parts = node.children.map((child) => compileNode(child, env));
      return (issue) => parts.every((p) => p(issue));
    }
    case 'or': {
      const parts = node.children.map((child) => compileNode(child, env));
      return (issue) => parts.some((p) => p(issue));
    }
    case 'not': {
      // Not reached after pushNot; kept so the function is total.
      const inner = compileNode(node.child, env);
      return (issue) => !inner(issue);
    }
  }
}

// ---------------------------------------------------------------------------
// ORDER BY
// ---------------------------------------------------------------------------

type SortAtom = number | string;
type SortKey = SortAtom | SortAtom[] | null;

function keySortKey(key: unknown): SortKey {
  if (typeof key !== 'string') return null;
  const parts = splitKey(key);
  return parts ? [parts.project, parts.num] : key.toUpperCase();
}

function sortKeyOf(issue: Issue, f: FieldInfo, env: Env): SortKey {
  const values = f.get(issue);
  if (values.length === 0) return null;
  // An issue can have been in several sprints; the last is the current one.
  const v = f.kind === 'sprint' ? values[values.length - 1] : values[0];
  switch (f.kind) {
    case 'text':
    case 'string':
    case 'label':
      return lower(v);
    case 'number':
    case 'duration':
      return typeof v === 'number' ? v : null;
    case 'date':
    case 'datetime':
      return valueMs(v);
    case 'user':
    case 'named':
    case 'issuetype':
    case 'resolution':
      return isObj(v) ? lower(v.name) : lower(v);
    case 'project':
      return isObj(v) ? lower(v.key ?? v.name) : lower(v);
    case 'status':
      return isObj(v) ? [CATEGORY_ORDER[String(v.category)] ?? 3, lower(v.name)] : null;
    case 'statusCategory':
      return CATEGORY_ORDER[String(v)] ?? 3;
    case 'priority':
      // Ascending means least urgent first, as in Jira.
      return isObj(v) && typeof v.rank === 'number' ? -v.rank : null;
    case 'version': {
      if (!isObj(v)) return null;
      const index = env.ctx.versions.findIndex((x) => x.id === idOf(v));
      return [lower(v.projectKey), index < 0 ? Number.MAX_SAFE_INTEGER : index, lower(v.name)];
    }
    case 'sprint': {
      if (!isObj(v)) return null;
      const index = env.ctx.sprints.findIndex((x) => x.id === idOf(v));
      return [index < 0 ? Number.MAX_SAFE_INTEGER : index, lower(v.name)];
    }
    case 'key':
    case 'parent':
    case 'epic':
      return isObj(v) ? keySortKey(v.key) : null;
  }
}

function compareAtoms(a: SortAtom, b: SortAtom): number {
  if (typeof a === 'number' && typeof b === 'number') return a < b ? -1 : a > b ? 1 : 0;
  const x = String(a);
  const y = String(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

/** Ascending order with empty values last. */
function compareSortKeys(a: SortKey, b: SortKey): number {
  if (a === null || b === null) return a === b ? 0 : a === null ? 1 : -1;
  const xs = Array.isArray(a) ? a : [a];
  const ys = Array.isArray(b) ? b : [b];
  const n = Math.min(xs.length, ys.length);
  for (let i = 0; i < n; i++) {
    const r = compareAtoms(xs[i]!, ys[i]!);
    if (r !== 0) return r;
  }
  return xs.length - ys.length;
}

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

export function compileJql(text: string, ctx: JqlContext): CompiledJql {
  const query = parseJql(text);
  const env: Env = { ctx, fieldCache: new Map() };
  const matches: Pred = query.where ? compileNode(pushNot(query.where, false), env) : () => true;

  const sorters = query.orderBy.map((term) => {
    const field = resolveField(term.field, term.pos, env);
    if (!field.sortable) throw new JqlError(`Field '${term.field}' is not sortable.`, term.pos);
    return { field, descending: term.descending };
  });

  const compare = (a: Issue, b: Issue): number => {
    for (const { field, descending } of sorters) {
      const r = compareSortKeys(sortKeyOf(a, field, env), sortKeyOf(b, field, env));
      if (r !== 0) return descending ? -r : r;
    }
    return 0;
  };

  return { matches, compare, hasOrderBy: sorters.length > 0 };
}

/** Returns the problems with a query; an empty array means it is valid. */
export function validateJql(text: string, ctx: JqlContext): string[] {
  try {
    compileJql(text, ctx);
    return [];
  } catch (err) {
    if (err instanceof JqlError) return [err.message];
    throw err;
  }
}

