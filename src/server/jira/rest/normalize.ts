/**
 * Pure conversions between Jira's REST JSON and this app's normalized model.
 * No network access here: everything is a function of its arguments, so it is
 * unit-tested against fixtures shaped like the documented API responses
 * (see normalize.test.ts). restJira.ts does the HTTP and calls into this file.
 *
 * Two flavors of Jira are supported and differ in a few places:
 *
 *                      Cloud (/rest/api/3)             Data Center (/rest/api/2)
 *   user identity      accountId                       name (the username)
 *   rich text          Atlassian Document Format       plain string (wiki markup)
 *   epic membership    `parent` field                  "Epic Link" custom field (an issue key)
 *   issue type level   `hierarchyLevel`                sub-task flag, epics recognised by name
 *   sprint values      objects                         objects, or legacy "Sprint@1f[id=..]" strings
 */
import type {
  Board,
  Comment,
  Component,
  FieldDef,
  FieldKind,
  Issue,
  IssueLink,
  IssueType,
  LinkType,
  Named,
  ParentRef,
  Priority,
  Project,
  Sprint,
  Status,
  StatusCategory,
  Transition,
  User,
  Version,
  WellKnownFields,
} from '../../../shared/types';
import { JiraError } from '../client';
import type { FieldWrites } from '../client';

export type Flavor = 'cloud' | 'datacenter';

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (v === null || v === undefined ? '' : String(v));

// ---------------------------------------------------------------------------
// Reference data
// ---------------------------------------------------------------------------

/** Cloud identifies users by accountId; Data Center by username (`name`), which is also what JQL and writes take. */
export function normalizeUser(raw: unknown, flavor: Flavor): User | null {
  if (!isObject(raw)) return null;
  const id = flavor === 'cloud' ? str(raw.accountId) : str(raw.name) || str(raw.key);
  if (!id) return null;
  const user: User = { id, name: str(raw.displayName) || id };
  if (raw.emailAddress) user.email = str(raw.emailAddress);
  if (typeof raw.active === 'boolean') user.active = raw.active;
  const avatars = raw.avatarUrls;
  if (isObject(avatars)) {
    const url = avatars['48x48'] ?? avatars['32x32'] ?? avatars['24x24'];
    if (url) user.avatarUrl = str(url);
  }
  // Present only when requested with expand=groups.
  const groups = raw.groups;
  if (isObject(groups) && Array.isArray(groups.items)) {
    user.groups = groups.items.filter(isObject).map((g) => str(g.name)).filter(Boolean);
  }
  return user;
}

/** Jira's status category keys are `new`, `indeterminate` and `done`; anything else ("undefined") counts as not started. */
export function normalizeStatusCategory(raw: unknown): StatusCategory {
  const key = isObject(raw) ? str(raw.key) : '';
  return key === 'done' || key === 'indeterminate' ? key : 'new';
}

export function normalizeStatus(raw: unknown): Status | null {
  if (!isObject(raw) || !raw.id) return null;
  return { id: str(raw.id), name: str(raw.name), category: normalizeStatusCategory(raw.statusCategory) };
}

export interface IssueTypeRules {
  flavor: Flavor;
  /** Names of issue types that sit one level above stories, lower-case. Used where Jira does not report a level. */
  epicTypeNames: string[];
  /**
   * Levels set by configuration, by lower-case issue type name ("initiative" -> 2). They win over
   * what Jira reports: Data Center reports no level at all, and Jira Cloud has been seen to
   * report 0 for types above epics.
   */
  levelByName?: Record<string, number>;
}

export function normalizeIssueType(raw: unknown, rules: IssueTypeRules): IssueType | null {
  if (!isObject(raw) || !raw.id) return null;
  const subtask = raw.subtask === true;
  const configured = rules.levelByName?.[str(raw.name).toLowerCase()];
  let level: number;
  if (subtask) level = -1;
  else if (configured !== undefined) level = configured;
  else if (typeof raw.hierarchyLevel === 'number') level = raw.hierarchyLevel;
  else level = rules.epicTypeNames.includes(str(raw.name).toLowerCase()) ? 1 : 0;
  const type: IssueType = { id: str(raw.id), name: str(raw.name), subtask, level };
  if (raw.iconUrl) type.iconUrl = str(raw.iconUrl);
  return type;
}

/** `/priority` lists priorities from most to least urgent, so the position is the rank. */
export function normalizePriorities(raw: unknown): Priority[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(isObject).map((p, rank) => {
    const priority: Priority = { id: str(p.id), name: str(p.name), rank };
    if (p.iconUrl) priority.iconUrl = str(p.iconUrl);
    return priority;
  });
}

function named(raw: unknown): Named | null {
  return isObject(raw) && raw.id !== undefined && raw.id !== null ? { id: str(raw.id), name: str(raw.name) } : null;
}

export function normalizeResolutions(raw: unknown): Named[] {
  return Array.isArray(raw) ? raw.map(named).filter((n): n is Named => n !== null) : [];
}

/** `/issueLinkType` answers `{ issueLinkTypes: [...] }`. */
export function normalizeLinkTypes(raw: unknown): LinkType[] {
  const list = isObject(raw) ? raw.issueLinkTypes : raw;
  if (!Array.isArray(list)) return [];
  return list.filter(isObject).map((t) => ({ id: str(t.id), name: str(t.name), outward: str(t.outward), inward: str(t.inward) }));
}

export function normalizeProject(raw: unknown, flavor: Flavor): Project | null {
  if (!isObject(raw) || !raw.key) return null;
  const project: Project = { id: str(raw.id), key: str(raw.key), name: str(raw.name) };
  const lead = normalizeUser(raw.lead, flavor);
  if (lead) project.leadId = lead.id;
  return project;
}

export function normalizeVersion(raw: unknown, projectKey: string): Version | null {
  if (!isObject(raw) || !raw.id) return null;
  const version: Version = { id: str(raw.id), name: str(raw.name), projectKey, released: raw.released === true };
  if (raw.archived === true) version.archived = true;
  const start = dateOnly(raw.startDate);
  const release = dateOnly(raw.releaseDate);
  if (start) version.startDate = start;
  if (release) version.releaseDate = release;
  return version;
}

export function normalizeComponent(raw: unknown, projectKey: string): Component | null {
  const n = named(raw);
  return n ? { ...n, projectKey } : null;
}

/** A board from `/rest/agile/1.0/board`; its JQL comes from the board's saved filter, fetched separately. */
export function normalizeBoard(raw: unknown, jql: string): Board | null {
  if (!isObject(raw) || raw.id === undefined) return null;
  return { id: str(raw.id), name: str(raw.name), type: str(raw.type) === 'kanban' ? 'kanban' : 'scrum', jql };
}

// ---------------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------------

/** Jira writes offsets as "+0000"; ISO-8601 parsers want "+00:00". */
export function isoDateTime(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw) return null;
  const fixed = raw.replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
  const ms = Date.parse(fixed);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

/** The calendar date at the start of a date or date-time string, as Jira wrote it. */
export function dateOnly(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(raw);
  return m ? m[1]! : null;
}

// ---------------------------------------------------------------------------
// Sprints
// ---------------------------------------------------------------------------

function sprintState(raw: unknown): Sprint['state'] {
  const s = str(raw).toLowerCase();
  return s === 'active' || s === 'closed' ? s : 'future';
}

/**
 * Older Data Center versions return each sprint as the text of a Java object:
 *   com.atlassian.greenhopper.service.sprint.Sprint@1bf75fd[id=1,rapidViewId=1,state=CLOSED,name=Sprint 1,startDate=...,sequence=1]
 * Names may contain commas, so values are cut at the next ",word=" rather than at every comma.
 */
export function parseLegacySprint(text: string): Sprint | null {
  const open = text.indexOf('[');
  if (open < 0 || !text.endsWith(']')) return null;
  const body = text.slice(open + 1, -1);
  const props: Record<string, string> = {};
  const re = /(?:^|,)([A-Za-z]+)=/g;
  const marks: { key: string; valueStart: number; at: number }[] = [];
  for (let m = re.exec(body); m; m = re.exec(body)) marks.push({ key: m[1]!, valueStart: m.index + m[0].length, at: m.index });
  marks.forEach((mark, i) => {
    const end = i + 1 < marks.length ? marks[i + 1]!.at : body.length;
    props[mark.key] = body.slice(mark.valueStart, end);
  });
  if (!props.id) return null;
  const clean = (v: string | undefined) => (v && v !== '<null>' ? v : undefined);
  const sprint: Sprint = { id: props.id, name: props.name ?? props.id, state: sprintState(props.state) };
  const start = dateOnly(clean(props.startDate));
  const end = dateOnly(clean(props.endDate));
  const board = clean(props.rapidViewId);
  if (start) sprint.startDate = start;
  if (end) sprint.endDate = end;
  if (board) sprint.boardId = board;
  return sprint;
}

/** A sprint as an object (Cloud, the agile API, newer Data Center) or a legacy string. */
export function normalizeSprint(raw: unknown): Sprint | null {
  if (typeof raw === 'string') return parseLegacySprint(raw);
  if (!isObject(raw) || raw.id === undefined || raw.id === null) return null;
  const sprint: Sprint = { id: str(raw.id), name: str(raw.name), state: sprintState(raw.state) };
  const start = dateOnly(raw.startDate);
  const end = dateOnly(raw.endDate);
  const board = raw.boardId ?? raw.originBoardId ?? raw.rapidViewId;
  if (start) sprint.startDate = start;
  if (end) sprint.endDate = end;
  if (board !== undefined && board !== null) sprint.boardId = str(board);
  return sprint;
}

// ---------------------------------------------------------------------------
// Rich text (Atlassian Document Format, Cloud only)
// ---------------------------------------------------------------------------

/** Reduces an ADF document to plain text. Formatting is dropped; structure survives as line breaks and list markers. */
export function adfToText(doc: unknown): string {
  if (typeof doc === 'string') return doc;
  if (!isObject(doc)) return '';
  const inline = (node: unknown): string => {
    if (!isObject(node)) return '';
    const attrs = isObject(node.attrs) ? node.attrs : {};
    switch (node.type) {
      case 'text':
        return str(node.text);
      case 'hardBreak':
        return '\n';
      case 'mention':
        return str(attrs.text) || `@${str(attrs.id)}`;
      case 'emoji':
        return str(attrs.text) || str(attrs.shortName);
      case 'inlineCard':
      case 'blockCard':
      case 'embedCard':
        return str(attrs.url);
      case 'date': {
        const ms = Number(attrs.timestamp);
        return Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : '';
      }
      case 'status':
        return str(attrs.text);
      default:
        return Array.isArray(node.content) ? node.content.map(inline).join('') : '';
    }
  };
  const block = (node: unknown, indent: string): string[] => {
    if (!isObject(node)) return [];
    const children = Array.isArray(node.content) ? node.content : [];
    switch (node.type) {
      case 'paragraph':
      case 'heading':
        return [indent + inline(node)];
      case 'codeBlock':
        return inline(node).split('\n').map((line) => indent + line);
      case 'rule':
        return [`${indent}----`];
      case 'bulletList':
      case 'orderedList':
      case 'taskList':
      case 'decisionList':
        return children.flatMap((item, i) => {
          const marker = node.type === 'orderedList' ? `${i + 1}. ` : '- ';
          // A list item holds blocks (paragraphs, nested lists); a task item holds inline content directly.
          const parts = isObject(item) && Array.isArray(item.content) ? item.content : [];
          const lines = parts.length && !parts.some(isInline) ? parts.flatMap((c) => block(c, '')) : [inline(item)];
          return lines.map((line, n) => `${indent}${n === 0 ? marker : '  '}${line}`);
        });
      case 'table':
        return children.flatMap((row) =>
          isObject(row) && Array.isArray(row.content)
            ? [indent + row.content.map((cell) => block(cell, '').join(' ')).join(' | ')]
            : [],
        );
      case 'mediaSingle':
      case 'mediaGroup':
      case 'media':
        return [];
      default:
        // doc, blockquote, panel, expand, tableCell, listItem and anything new: descend.
        return children.flatMap((c) => (isInline(c) ? [indent + inline(c)] : block(c, indent)));
    }
  };
  const isInline = (node: unknown): boolean =>
    isObject(node) && ['text', 'hardBreak', 'mention', 'emoji', 'inlineCard', 'date', 'status'].includes(str(node.type));
  const top = Array.isArray(doc.content) ? doc.content : [];
  return top
    .map((node) => block(node, '').join('\n'))
    .filter((text) => text !== '')
    .join('\n\n')
    .trim();
}

/** Wraps plain text as an ADF document: blank lines separate paragraphs, single line breaks are kept. */
export function textToAdf(text: string): Json {
  const paragraphs = text.replace(/\r\n/g, '\n').split(/\n{2,}/).filter((p) => p.trim() !== '');
  return {
    type: 'doc',
    version: 1,
    content: paragraphs.map((p) => ({
      type: 'paragraph',
      content: p.split('\n').flatMap((line, i) => [
        ...(i > 0 ? [{ type: 'hardBreak' }] : []),
        ...(line ? [{ type: 'text', text: line }] : []),
      ]),
    })),
  };
}

function richText(raw: unknown): string {
  return typeof raw === 'string' ? raw : adfToText(raw);
}

// ---------------------------------------------------------------------------
// Field definitions
// ---------------------------------------------------------------------------

/** Custom field types Jira Software adds, by the `schema.custom` key that identifies them on every instance. */
export const CUSTOM_TYPE = {
  sprint: 'com.pyxis.greenhopper.jira:gh-sprint',
  epicLink: 'com.pyxis.greenhopper.jira:gh-epic-link',
  epicName: 'com.pyxis.greenhopper.jira:gh-epic-label',
  rank: 'com.pyxis.greenhopper.jira:gh-lexo-rank',
  /** Advanced Roadmaps "Parent Link" on Data Center, for levels above epic. */
  parentLink: 'com.atlassian.jpo:jpo-custom-field-parent',
  storyPointsCloud: 'com.atlassian.jira.plugin.system.customfieldtypes:float',
  textArea: 'com.atlassian.jira.plugin.system.customfieldtypes:textarea',
  labels: 'com.atlassian.jira.plugin.system.customfieldtypes:labels',
  cascading: 'com.atlassian.jira.plugin.system.customfieldtypes:cascadingselect',
} as const;

/** Field ids chosen by configuration instead of discovery. Each is a field id (`customfield_10015`) or a field name. */
export interface FieldOverrides {
  startDate?: string;
  storyPoints?: string;
  sprint?: string;
  epicLink?: string;
  /** Data Center only: Advanced Roadmaps' "Parent Link", which holds the parent of an epic or higher. */
  parentLink?: string;
  epicName?: string;
  rank?: string;
}

export interface FieldModel {
  fields: FieldDef[];
  wellKnown: WellKnownFields;
  /** Data Center only: the "Epic Link" field, folded into the normalized `parent`. */
  epicLinkField?: string;
  /** Data Center only: the "Parent Link" field for levels above epics, folded into `parent` as well. */
  parentLinkField?: string;
  /** Problems worth showing at startup, e.g. an override that matched nothing. */
  warnings: string[];
}

export interface FieldModelOptions {
  flavor: Flavor;
  overrides?: FieldOverrides;
  /**
   * Which custom fields to expose: ids or names, or undefined for every custom field of a supported type.
   * Well-known fields are always included.
   */
  customFields?: string[];
}

const SYSTEM_FIELDS: Record<string, { kind: FieldKind; array?: boolean; editable: boolean }> = {
  summary: { kind: 'string', editable: true },
  description: { kind: 'text', editable: true },
  environment: { kind: 'text', editable: true },
  issuetype: { kind: 'issuetype', editable: false },
  status: { kind: 'status', editable: false },
  priority: { kind: 'priority', editable: true },
  assignee: { kind: 'user', editable: true },
  reporter: { kind: 'user', editable: false },
  creator: { kind: 'user', editable: false },
  project: { kind: 'project', editable: false },
  labels: { kind: 'label', array: true, editable: true },
  components: { kind: 'component', array: true, editable: true },
  fixVersions: { kind: 'version', array: true, editable: true },
  versions: { kind: 'version', array: true, editable: true },
  created: { kind: 'datetime', editable: false },
  updated: { kind: 'datetime', editable: false },
  duedate: { kind: 'date', editable: true },
  resolution: { kind: 'resolution', editable: false },
  resolutiondate: { kind: 'datetime', editable: false },
  // Estimates are read as seconds from these fields and written through `timetracking` (see toJiraFields).
  timeoriginalestimate: { kind: 'duration', editable: true },
  timeestimate: { kind: 'duration', editable: true },
  timespent: { kind: 'duration', editable: false },
  aggregatetimeoriginalestimate: { kind: 'duration', editable: false },
  aggregatetimeestimate: { kind: 'duration', editable: false },
  aggregatetimespent: { kind: 'duration', editable: false },
  parent: { kind: 'parent', editable: true },
  issuelinks: { kind: 'links', array: true, editable: false },
};

/** JQL names for system fields whose clause name differs from the field id, in case Jira does not list them. */
const SYSTEM_JQL_NAMES: Record<string, string[]> = {
  issuetype: ['issuetype', 'type'],
  components: ['component'],
  fixVersions: ['fixversion'],
  versions: ['affectedversion'],
  duedate: ['duedate', 'due'],
  resolutiondate: ['resolved', 'resolutiondate'],
  timeoriginalestimate: ['originalestimate', 'timeoriginalestimate'],
  timeestimate: ['remainingestimate', 'timeestimate'],
  created: ['created', 'createddate'],
  updated: ['updated', 'updateddate'],
};

function customKind(schema: Json): { kind: FieldKind; array?: boolean; editable: boolean } | null {
  const type = str(schema.type);
  const items = str(schema.items);
  const custom = str(schema.custom);
  if (custom === CUSTOM_TYPE.sprint) return { kind: 'sprint', array: true, editable: true };
  if (custom === CUSTOM_TYPE.rank) return { kind: 'string', editable: false };
  if (custom === CUSTOM_TYPE.epicLink || custom === CUSTOM_TYPE.parentLink) return null;
  switch (type) {
    case 'string':
      return { kind: custom === CUSTOM_TYPE.textArea ? 'text' : 'string', editable: true };
    case 'number':
      return { kind: 'number', editable: true };
    case 'date':
      return { kind: 'date', editable: true };
    case 'datetime':
      return { kind: 'datetime', editable: false };
    case 'user':
      return { kind: 'user', editable: true };
    case 'option':
      return { kind: 'option', editable: true };
    case 'option-with-child':
      // Cascading selects are shown as "Parent - Child" but need both ids to write.
      return { kind: 'option', editable: false };
    case 'version':
      return { kind: 'version', editable: true };
    case 'priority':
      return { kind: 'priority', editable: true };
    case 'resolution':
      return { kind: 'resolution', editable: false };
    case 'array':
      switch (items) {
        case 'string':
          return { kind: 'label', array: true, editable: custom === CUSTOM_TYPE.labels };
        case 'option':
          return { kind: 'option', array: true, editable: true };
        case 'user':
          return { kind: 'user', array: true, editable: true };
        case 'version':
          return { kind: 'version', array: true, editable: true };
        case 'component':
          return { kind: 'component', array: true, editable: true };
        default:
          return null;
      }
    default:
      return null;
  }
}

const cfClause = (id: string): string => `cf[${id.replace('customfield_', '')}]`;

/**
 * Builds the app's field list from `GET /rest/api/{2,3}/field`, and works out
 * which custom fields play the well-known roles on this instance.
 */
export function buildFieldModel(rawFields: unknown, options: FieldModelOptions): FieldModel {
  const raw = (Array.isArray(rawFields) ? rawFields : []).filter(isObject);
  const overrides = options.overrides ?? {};
  const warnings: string[] = [];

  const find = (wanted: string | undefined, what: string): Json | undefined => {
    if (!wanted) return undefined;
    const w = wanted.trim().toLowerCase();
    const found = raw.find((f) => str(f.id).toLowerCase() === w) ?? raw.find((f) => str(f.name).toLowerCase() === w);
    if (!found) warnings.push(`The ${what} field is configured as "${wanted}", but Jira has no field with that id or name.`);
    return found;
  };
  const byCustomType = (type: string) => raw.find((f) => isObject(f.schema) && f.schema.custom === type);
  const byName = (names: string[], schemaType: string) => {
    for (const name of names) {
      const matches = raw.filter((f) => f.custom === true && str(f.name).toLowerCase() === name && isObject(f.schema) && f.schema.type === schemaType);
      if (matches.length > 1) warnings.push(`Several custom fields are named "${matches[0]!.name}" (${matches.map((m) => m.id).join(', ')}); using ${matches[0]!.id}. Set an override to choose another.`);
      if (matches[0]) return matches[0];
    }
    return undefined;
  };

  const sprint = find(overrides.sprint, 'sprint') ?? byCustomType(CUSTOM_TYPE.sprint);
  const epicLink = find(overrides.epicLink, 'epic link') ?? byCustomType(CUSTOM_TYPE.epicLink);
  const parentLink = find(overrides.parentLink, 'parent link') ?? byCustomType(CUSTOM_TYPE.parentLink);
  const epicName = find(overrides.epicName, 'epic name') ?? byCustomType(CUSTOM_TYPE.epicName);
  const rank = find(overrides.rank, 'rank') ?? byCustomType(CUSTOM_TYPE.rank);
  const storyPoints = find(overrides.storyPoints, 'story points') ?? byName(['story points', 'story point estimate'], 'number');
  const startDate = find(overrides.startDate, 'start date') ?? byName(['start date', 'target start', 'planned start'], 'date');

  const wellKnown: WellKnownFields = {};
  if (startDate) wellKnown.startDate = str(startDate.id);
  if (storyPoints) wellKnown.storyPoints = str(storyPoints.id);
  if (sprint) wellKnown.sprint = str(sprint.id);
  if (rank) wellKnown.rank = str(rank.id);
  if (epicName) wellKnown.epicName = str(epicName.id);
  const always = new Set(Object.values(wellKnown));

  const wanted = options.customFields?.map((s) => s.trim().toLowerCase()).filter(Boolean);
  const selected = (f: Json): boolean =>
    always.has(str(f.id)) || !wanted || wanted.includes(str(f.id).toLowerCase()) || wanted.includes(str(f.name).toLowerCase());
  if (wanted) {
    for (const w of wanted) {
      if (!raw.some((f) => str(f.id).toLowerCase() === w || str(f.name).toLowerCase() === w)) {
        warnings.push(`Custom field "${w}" is listed for inclusion, but Jira has no field with that id or name.`);
      }
    }
  }

  const fields: FieldDef[] = [];
  const seen = new Set<string>();
  for (const f of raw) {
    const id = str(f.id);
    if (!id || seen.has(id)) continue;
    const schema = isObject(f.schema) ? f.schema : {};
    const isCustom = f.custom === true;
    const shape = isCustom ? (selected(f) ? customKind(schema) : null) : SYSTEM_FIELDS[id] ?? null;
    if (!shape) continue;
    const clauseNames = Array.isArray(f.clauseNames) ? f.clauseNames.map((n) => str(n).toLowerCase()).filter(Boolean) : [];
    const jqlNames = isCustom
      ? // The cf[...] form is unambiguous, so it leads: custom field names are often duplicated.
        [...new Set([cfClause(id), ...clauseNames, str(f.name).toLowerCase()])]
      : [...new Set([...(SYSTEM_JQL_NAMES[id] ?? []), ...clauseNames, id.toLowerCase()])];
    const def: FieldDef = { id, name: str(f.name) || id, kind: shape.kind, custom: isCustom, editable: shape.editable, jqlNames };
    if (shape.array) def.array = true;
    // Numbers and dates that play a well-known role keep their own kind; the sprint override forces the sprint kind.
    if (id === wellKnown.sprint) Object.assign(def, { kind: 'sprint', array: true, editable: true });
    if (id === wellKnown.rank) def.editable = false;
    fields.push(def);
    seen.add(id);
  }

  // `parent` and `issuelinks` are part of the contract even where /field does not list them.
  if (!seen.has('parent')) {
    fields.push({ id: 'parent', name: 'Parent', kind: 'parent', custom: false, editable: true, jqlNames: ['parent'] });
  }
  if (!seen.has('issuelinks')) {
    fields.push({ id: 'issuelinks', name: 'Linked Issues', kind: 'links', array: true, custom: false, editable: false, jqlNames: ['issuelinks'] });
  }

  const model: FieldModel = { fields, wellKnown, warnings };
  if (options.flavor === 'datacenter' && epicLink) model.epicLinkField = str(epicLink.id);
  if (options.flavor === 'datacenter' && parentLink) model.parentLinkField = str(parentLink.id);
  return model;
}

// ---------------------------------------------------------------------------
// Issues
// ---------------------------------------------------------------------------

export interface NormalizeContext {
  flavor: Flavor;
  fields: FieldDef[];
  epicLinkField?: string;
  parentLinkField?: string;
  issueTypeRules: IssueTypeRules;
  /** Priority id to rank (0 = most urgent), from the priority list. */
  priorityRanks?: Map<string, number>;
}

function option(raw: unknown): Named | null {
  if (!isObject(raw) || raw.id === undefined) return null;
  const name = str(raw.value ?? raw.name);
  const child = isObject(raw.child) ? str(raw.child.value) : '';
  return { id: str(raw.id), name: child ? `${name} - ${child}` : name };
}

function normalizeLinks(raw: unknown): IssueLink[] {
  if (!Array.isArray(raw)) return [];
  const out: IssueLink[] = [];
  for (const link of raw) {
    if (!isObject(link) || !isObject(link.type)) continue;
    // Seen from the issue holding it, a link names only the other end:
    // `outwardIssue` means "this issue <type.outward> that one", so this issue is the source.
    const direction = isObject(link.outwardIssue) ? 'outward' : isObject(link.inwardIssue) ? 'inward' : null;
    if (!direction) continue;
    const other = (direction === 'outward' ? link.outwardIssue : link.inwardIssue) as Json;
    if (!other.key) continue;
    out.push({ id: str(link.id), typeId: str(link.type.id), direction, key: str(other.key) });
  }
  return out;
}

function normalizeParent(fields: Json, ctx: NormalizeContext): ParentRef | null {
  const parent = fields.parent;
  if (isObject(parent) && parent.key) return { id: str(parent.id), key: str(parent.key) };
  if (ctx.epicLinkField) {
    // Data Center: the Epic Link holds the epic's key. Its numeric id is not given; the key stands in.
    const epic = fields[ctx.epicLinkField];
    if (typeof epic === 'string' && epic) return { id: epic, key: epic };
    if (isObject(epic) && epic.key) return { id: str(epic.id ?? epic.key), key: str(epic.key) };
  }
  if (ctx.parentLinkField) {
    // Data Center, an epic or higher: the Parent Link. Seen as a plain key, and as an object around one.
    const link = fields[ctx.parentLinkField];
    if (typeof link === 'string' && link) return { id: link, key: link };
    const inner = isObject(link) && isObject(link.data) ? link.data : link;
    if (isObject(inner) && inner.key) return { id: str(inner.id ?? inner.key), key: str(inner.key) };
  }
  return null;
}

function normalizeValue(def: FieldDef, raw: unknown, ctx: NormalizeContext, projectKey: string): unknown {
  const one = (v: unknown): unknown => {
    if (v === null || v === undefined) return null;
    switch (def.kind) {
      case 'string':
        return typeof v === 'string' ? v : isObject(v) ? str(v.value ?? v.name ?? '') : str(v);
      case 'text':
        return richText(v);
      case 'number':
      case 'duration':
        return typeof v === 'number' ? v : Number.isFinite(Number(v)) && v !== '' ? Number(v) : null;
      case 'date':
        return dateOnly(v);
      case 'datetime':
        return isoDateTime(v);
      case 'user':
        return normalizeUser(v, ctx.flavor);
      case 'option':
        return option(v);
      case 'status':
        return normalizeStatus(v);
      case 'issuetype':
        return normalizeIssueType(v, ctx.issueTypeRules);
      case 'priority': {
        // An issue carries only the priority's id and name; the rank is its position in the priority list.
        const p = named(v);
        return p ? { ...p, rank: ctx.priorityRanks?.get(p.id) ?? 0 } : null;
      }
      case 'project':
        return normalizeProject(v, ctx.flavor);
      case 'resolution':
        return named(v);
      case 'version':
        return normalizeVersion(v, projectKey);
      case 'component':
        return normalizeComponent(v, projectKey);
      case 'sprint':
        return normalizeSprint(v);
      case 'label':
        return typeof v === 'string' ? v : null;
      default:
        return null;
    }
  };
  if (def.array) {
    const list = raw === null || raw === undefined ? [] : Array.isArray(raw) ? raw : [raw];
    return list.map(one).filter((v) => v !== null);
  }
  if (def.kind === 'string' || def.kind === 'text') return one(raw) ?? '';
  return one(Array.isArray(raw) ? raw[raw.length - 1] : raw);
}

/** Converts one issue from a search or get-issue response. */
export function normalizeIssue(raw: unknown, ctx: NormalizeContext): Issue {
  const issue = isObject(raw) ? raw : {};
  const rawFields = isObject(issue.fields) ? issue.fields : {};
  const projectKey = isObject(rawFields.project) ? str(rawFields.project.key) : str(issue.key).split('-')[0] ?? '';
  const fields: Record<string, unknown> = {};
  for (const def of ctx.fields) {
    if (def.id === 'parent') fields.parent = normalizeParent(rawFields, ctx);
    else if (def.id === 'issuelinks') fields.issuelinks = normalizeLinks(rawFields.issuelinks);
    else fields[def.id] = normalizeValue(def, rawFields[def.id], ctx, projectKey);
  }
  return { id: str(issue.id), key: str(issue.key), fields };
}

/** The `fields` to ask Jira for so that normalizeIssue has everything it reads. */
export function requestedFields(ctx: Pick<NormalizeContext, 'fields' | 'epicLinkField' | 'parentLinkField'>): string[] {
  const ids = ctx.fields.map((f) => f.id);
  if (ctx.epicLinkField) ids.push(ctx.epicLinkField);
  if (ctx.parentLinkField) ids.push(ctx.parentLinkField);
  return [...new Set(ids)];
}

export function normalizeComment(raw: unknown, flavor: Flavor): Comment | null {
  if (!isObject(raw) || !raw.id) return null;
  return {
    id: str(raw.id),
    author: normalizeUser(raw.author, flavor) ?? { id: '', name: 'Unknown' },
    body: richText(raw.body),
    created: isoDateTime(raw.created) ?? '',
  };
}

/** `GET /issue/{key}/transitions` answers `{ transitions: [{ id, name, to: status }] }`. */
export function normalizeTransitions(raw: unknown): Transition[] {
  const list = isObject(raw) ? raw.transitions : raw;
  if (!Array.isArray(list)) return [];
  const out: Transition[] = [];
  for (const t of list) {
    if (!isObject(t)) continue;
    const to = normalizeStatus(t.to);
    if (to) out.push({ id: str(t.id), name: str(t.name), to });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

export interface WriteContext {
  flavor: Flavor;
  fields: FieldDef[];
  epicLinkField?: string;
  parentLinkField?: string;
  /** Whether the issue being written is a sub-task; decides how `parent` is written on Data Center. */
  subtask: boolean;
  /** The hierarchy level of the issue being written. On Data Center an epic or higher takes its parent through the Parent Link. */
  level?: number;
  /** True when building the payload for a new issue. */
  creating?: boolean;
}

const isEmpty = (v: unknown): boolean => v === null || v === undefined || v === '' || (Array.isArray(v) && v.length === 0);

/** Jira takes estimates as text; whole minutes are the finest unit it stores. */
function estimate(seconds: unknown, name: string): string {
  const n = Number(seconds);
  if (!Number.isFinite(n) || n < 0) throw new JiraError(`"${String(seconds)}" is not a duration in seconds for ${name}.`, 400);
  return `${Math.round(n / 60)}m`;
}

/** Converts write-form values (see FieldWrites in ../client) to the `fields` object of a Jira create or edit request. */
export function toJiraFields(writes: FieldWrites, ctx: WriteContext): Json {
  const out: Json = {};
  const byId = new Map(ctx.fields.map((f) => [f.id, f]));
  const userRef = (id: unknown): Json => (ctx.flavor === 'cloud' ? { accountId: String(id) } : { name: String(id) });
  const idRef = (id: unknown): Json => ({ id: String(id) });

  for (const [fieldId, raw] of Object.entries(writes)) {
    const def = byId.get(fieldId);
    if (!def) throw new JiraError(`Field ${fieldId} does not exist.`, 400);
    if (!def.editable) throw new JiraError(`Field "${def.name}" cannot be edited.`, 400);
    const empty = isEmpty(raw);
    const list = (): unknown[] => (empty ? [] : Array.isArray(raw) ? raw : [raw]);
    const single = (): unknown => (Array.isArray(raw) ? raw[raw.length - 1] : raw);

    switch (def.kind) {
      case 'string':
        out[fieldId] = empty ? null : String(raw);
        break;
      case 'text':
        out[fieldId] = empty ? null : ctx.flavor === 'cloud' ? textToAdf(String(raw)) : String(raw);
        break;
      case 'number': {
        if (empty) out[fieldId] = null;
        else {
          const n = Number(raw);
          if (!Number.isFinite(n)) throw new JiraError(`"${String(raw)}" is not a number for ${def.name}.`, 400);
          out[fieldId] = n;
        }
        break;
      }
      case 'duration': {
        // Both estimates live in the one `timetracking` field. Jira has no "no estimate" on edit; zero is the nearest.
        // A new issue simply starts without one.
        if (empty && ctx.creating) break;
        const tracking = (out.timetracking ??= {}) as Json;
        const value = empty ? '0m' : estimate(raw, def.name);
        if (fieldId === 'timeoriginalestimate') tracking.originalEstimate = value;
        else if (fieldId === 'timeestimate') tracking.remainingEstimate = value;
        else throw new JiraError(`Field "${def.name}" cannot be edited.`, 400);
        break;
      }
      case 'date':
        if (empty) out[fieldId] = null;
        else if (/^\d{4}-\d{2}-\d{2}$/.test(String(raw))) out[fieldId] = String(raw);
        else throw new JiraError(`"${String(raw)}" is not a date (YYYY-MM-DD) for ${def.name}.`, 400);
        break;
      case 'user':
        out[fieldId] = def.array ? list().map(userRef) : empty ? null : userRef(single());
        break;
      case 'option':
      case 'priority':
        out[fieldId] = def.array ? list().map(idRef) : empty ? null : idRef(single());
        break;
      case 'version':
      case 'component':
        out[fieldId] = def.array ? list().map(idRef) : empty ? null : idRef(single());
        break;
      case 'label':
        out[fieldId] = list().map((x) => String(x).trim()).filter(Boolean);
        break;
      case 'sprint': {
        // Jira takes one sprint: its numeric id. An issue can be in only one open sprint.
        if (empty) out[fieldId] = null;
        else {
          const id = Number(single());
          if (!Number.isInteger(id)) throw new JiraError(`"${String(single())}" is not a sprint id.`, 400);
          out[fieldId] = id;
        }
        break;
      }
      case 'parent': {
        const key = empty ? null : String(raw);
        if (ctx.flavor === 'cloud') {
          out.parent = key ? { key } : null;
        } else if (ctx.subtask) {
          if (!key) throw new JiraError('A sub-task must have a parent.', 400);
          if (!ctx.creating) {
            throw new JiraError('Jira Data Center cannot move a sub-task to another parent through its REST API. Move it in Jira.', 400);
          }
          out.parent = { key };
        } else if ((ctx.level ?? 0) >= 1) {
          if (!ctx.parentLinkField) {
            throw new JiraError('This Jira has no Parent Link field, so an epic cannot be placed under a higher-level issue. Advanced Roadmaps provides that field.', 400);
          }
          out[ctx.parentLinkField] = key;
        } else if (ctx.epicLinkField) {
          out[ctx.epicLinkField] = key;
        } else {
          throw new JiraError('This Jira has no Epic Link field, so issues cannot be placed under an epic.', 400);
        }
        break;
      }
      default:
        throw new JiraError(`Field "${def.name}" cannot be edited.`, 400);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// JQL helpers
// ---------------------------------------------------------------------------

/** Splits `... ORDER BY ...` off a JQL string, ignoring the words inside quotes. */
export function splitOrderBy(jql: string): { where: string; orderBy: string } {
  let quote: string | null = null;
  let last = -1;
  for (let i = 0; i < jql.length; i++) {
    const c = jql[i]!;
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if ((c === 'o' || c === 'O') && (i === 0 || /[\s)]/.test(jql[i - 1]!)) && /^order\s+by\b/i.test(jql.slice(i))) last = i;
  }
  if (last < 0) return { where: jql.trim(), orderBy: '' };
  return { where: jql.slice(0, last).trim(), orderBy: jql.slice(last).trim() };
}

/** `(<jql>) AND <clause>`, keeping any ORDER BY at the end where JQL requires it. */
export function andJql(jql: string, clause: string): string {
  const { where, orderBy } = splitOrderBy(jql);
  const combined = where ? `(${where}) AND ${clause}` : clause;
  return orderBy ? `${combined} ${orderBy}` : combined;
}

/** Quotes a value for use inside JQL. */
export function jqlQuote(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

const KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_]*-\d+$/;

/** Issue keys safe to place in JQL unquoted; anything else is dropped rather than risk injecting query text. */
export function safeKeys(keys: string[]): string[] {
  return [...new Set(keys.filter((k) => KEY_PATTERN.test(k)))];
}

export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/**
 * Jira reports problems as `{ errorMessages: [...], errors: { field: message } }`.
 * 401 and 403 keep their status; other client errors become 400 or 404 as the contract expects.
 */
export function toJiraError(status: number, body: unknown, fallback: string): JiraError {
  const messages: string[] = [];
  if (isObject(body)) {
    if (Array.isArray(body.errorMessages)) messages.push(...body.errorMessages.map(str).filter(Boolean));
    if (isObject(body.errors)) {
      for (const [field, message] of Object.entries(body.errors)) messages.push(`${field}: ${str(message)}`);
    }
    if (!messages.length && typeof body.message === 'string') messages.push(body.message);
  } else if (typeof body === 'string' && body.trim() && body.length < 300 && !body.trimStart().startsWith('<')) {
    messages.push(body.trim());
  }
  let text = messages.join(' ');
  if (!text) {
    if (status === 401) text = 'Jira did not accept the credentials.';
    else if (status === 403) text = 'Jira refused: this account is not allowed to do that.';
    else if (status === 404) text = 'Jira could not find that, or this account is not allowed to see it.';
    else if (status === 429) text = 'Jira is limiting requests. Try again in a moment.';
    else text = fallback;
  }
  const mapped = status === 401 || status === 403 || status === 404 ? status : status >= 500 || status === 429 ? 502 : 400;
  return new JiraError(text, mapped);
}
