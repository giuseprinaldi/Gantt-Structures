/**
 * Shared domain types. Everything in this file is plain data that crosses the
 * server/browser boundary, so nothing here may depend on Node or the DOM.
 *
 * Two families of types live here:
 *  - the normalized Jira model (what the JiraClient adapter must produce), and
 *  - app-owned documents (structures, views, Gantt settings) that Jira knows nothing about.
 */

// ---------------------------------------------------------------------------
// Normalized Jira model
// ---------------------------------------------------------------------------

export interface Named {
  id: string;
  name: string;
}

export interface User extends Named {
  email?: string;
  avatarUrl?: string;
  active?: boolean;
  groups?: string[];
}

/** Jira's three status categories, by their stable keys. */
export type StatusCategory = 'new' | 'indeterminate' | 'done';

export interface Status extends Named {
  category: StatusCategory;
}

export interface IssueType extends Named {
  subtask: boolean;
  /** -1 sub-task, 0 standard (story/task/bug), 1 epic, 2+ levels above epic (initiative, theme and so on). */
  level: number;
  iconUrl?: string;
}

export interface Priority extends Named {
  /** 0 is the most urgent. Used for sorting. */
  rank: number;
  iconUrl?: string;
}

export interface Project extends Named {
  key: string;
  leadId?: string;
}

export interface Version extends Named {
  projectKey: string;
  released: boolean;
  archived?: boolean;
  startDate?: string;
  releaseDate?: string;
}

export interface Component extends Named {
  projectKey: string;
}

export interface Sprint extends Named {
  state: 'future' | 'active' | 'closed';
  startDate?: string;
  endDate?: string;
  boardId?: string;
}

export interface Board extends Named {
  type: 'scrum' | 'kanban';
  /** The JQL of the board's saved filter. */
  jql: string;
}

export interface LinkType extends Named {
  /** Description read from the source side, e.g. "blocks". */
  outward: string;
  /** Description read from the target side, e.g. "is blocked by". */
  inward: string;
}

/**
 * One end of an issue link, as seen from the issue that holds it.
 * `direction: 'outward'` means the holding issue is the source: "holder <type.outward> other".
 */
export interface IssueLink {
  id: string;
  typeId: string;
  direction: 'outward' | 'inward';
  key: string;
}

export interface ParentRef {
  id: string;
  key: string;
}

export interface Comment {
  id: string;
  author: User;
  body: string;
  created: string;
}

/**
 * A Jira issue with normalized field values.
 *
 * Field ids follow Jira: system fields by their REST id (`summary`, `status`,
 * `duedate`, `timeoriginalestimate`, ...), custom fields as `customfield_NNNNN`.
 * Value shapes by FieldKind:
 *   string/text -> string          number -> number        duration -> number (seconds)
 *   date -> 'YYYY-MM-DD'           datetime -> ISO-8601    user -> User
 *   option/resolution -> Named     status -> Status        issuetype -> IssueType
 *   priority -> Priority           project -> Project      version -> Version
 *   component -> Component         sprint -> Sprint        label -> string
 *   parent -> ParentRef            links -> IssueLink[]
 * Array-valued fields (FieldDef.array) hold arrays of the above. Empty is `null` or `[]`.
 *
 * `parent` is normalized: for a sub-task it is the parent issue, for an issue in
 * an epic it is the epic, whichever mechanism the Jira instance uses.
 */
export interface Issue {
  id: string;
  key: string;
  fields: Record<string, unknown>;
}

export type FieldKind =
  | 'string'
  | 'text'
  | 'number'
  | 'duration'
  | 'date'
  | 'datetime'
  | 'user'
  | 'option'
  | 'status'
  | 'issuetype'
  | 'priority'
  | 'project'
  | 'resolution'
  | 'version'
  | 'component'
  | 'sprint'
  | 'label'
  | 'parent'
  | 'links';

export interface FieldDef {
  id: string;
  name: string;
  kind: FieldKind;
  array?: boolean;
  custom: boolean;
  /** Whether the app may write this field through JiraClient.updateIssue. */
  editable: boolean;
  /** Names this field answers to in JQL, lower-case. The first is preferred. */
  jqlNames: string[];
  /** Allowed values for `option` fields. */
  options?: Named[];
}

/**
 * Instance-specific custom fields the app needs by meaning rather than by id.
 * The adapter fills these in; the rest of the app never hard-codes a customfield id.
 */
export interface WellKnownFields {
  startDate?: string;
  storyPoints?: string;
  sprint?: string;
  rank?: string;
  epicName?: string;
}

export interface JiraMeta {
  /** Base URL for "open in Jira" links, without a trailing slash. Empty for the mock. */
  browseUrl: string;
  fields: FieldDef[];
  wellKnown: WellKnownFields;
  linkTypes: LinkType[];
  issueTypes: IssueType[];
  statuses: Status[];
  priorities: Priority[];
  resolutions: Named[];
  projects: Project[];
}

export interface Transition {
  id: string;
  name: string;
  to: Status;
}

export interface IssueDetail extends Issue {
  comments: Comment[];
  transitions: Transition[];
}

// ---------------------------------------------------------------------------
// Structures (app-owned)
// ---------------------------------------------------------------------------

/**
 * Identity of the thing a row shows, as `<type>/<id>`:
 *   issue/ABC-12    a Jira issue, by key
 *   folder/f3       a folder (app-only)
 *   task/t7         a local task (app-only, convertible to an issue)
 *   generator/g2    an automation rule; shown only in automation editing mode
 *   group/g4/<v>    a row produced by a group generator or transformation
 * One item may be shown by many rows.
 */
export type ItemId = string;

export interface StaticRow {
  id: string;
  /** 0 for top-level rows. A row's parent is the nearest preceding row with a smaller depth. */
  depth: number;
  item: ItemId;
}

/**
 * Which levels a generator applies to, counted from the level the generator sits on (1).
 * Omitted `from` means 1; omitted `to` means every level below.
 */
export interface LevelRange {
  from?: number;
  to?: number;
}

export type GeneratorSpec =
  | { kind: 'insert-jql'; jql: string; limit?: number }
  | { kind: 'insert-board'; boardId: string }
  | {
      kind: 'extend-children';
      /**
       * subtasks: only sub-task types. epic: the issues under epics and under every level above
       * them (epics under initiatives, initiatives under themes). all: every child via `parent`.
       */
      mode: 'subtasks' | 'epic' | 'all';
      /** Leaves out children whose issue type is below this level: 1 stops at epics, 2 at the level above. */
      minLevel?: number;
      levels?: LevelRange;
      allowChanges?: boolean;
    }
  | {
      kind: 'extend-links';
      linkTypeId: string;
      /** Which linked issues become children: those the parent links out to, in from, or both. */
      direction: 'outward' | 'inward' | 'both';
      levels?: LevelRange;
      allowChanges?: boolean;
    }
  | { kind: 'filter-jql'; jql: string; levels?: LevelRange; keepNonIssues?: boolean }
  | { kind: 'filter-sjql'; sjql: string; keepNonIssues?: boolean }
  | { kind: 'filter-text'; text: string; keepNonIssues?: boolean }
  | { kind: 'filter-duplicates' }
  | { kind: 'group-field'; fieldId: string; level?: number; allowChanges?: boolean }
  | { kind: 'sort-field'; fieldId: string; descending?: boolean; levels?: LevelRange }
  | { kind: 'sort-formula'; formula: string; descending?: boolean; levels?: LevelRange };

export type GeneratorCategory = 'insert' | 'extend' | 'filter' | 'group' | 'sort';

export interface FolderItem {
  type: 'folder';
  id: string;
  name: string;
}

/** An app-only task: a plannable row that is not (yet) a Jira issue. Fields use the same ids as issues. */
export interface TaskItem {
  type: 'task';
  id: string;
  fields: Record<string, unknown>;
}

export interface GeneratorItem {
  type: 'generator';
  id: string;
  spec: GeneratorSpec;
  disabled?: boolean;
}

export type LocalItem = FolderItem | TaskItem | GeneratorItem;

export type AccessLevel = 'none' | 'view' | 'edit' | 'automate' | 'control';

export interface PermissionRule {
  subject: { type: 'anyone' } | { type: 'user'; id: string } | { type: 'group'; name: string };
  level: AccessLevel;
}

/** A transformation: a filter, group or sort applied on top of a structure for one viewer only. */
export type TransformSpec =
  | { kind: 'filter-jql'; jql: string }
  | { kind: 'filter-sjql'; sjql: string }
  | { kind: 'filter-text'; text: string }
  | { kind: 'group-field'; fieldId: string }
  | { kind: 'sort-field'; fieldId: string; descending?: boolean }
  | { kind: 'sort-column'; columnId: string; descending?: boolean };

export interface QuickTransform {
  id: string;
  name: string;
  transforms: TransformSpec[];
}

export interface StructureDoc {
  id: string;
  name: string;
  description: string;
  ownerId: string;
  /** Evaluated in order; the last matching rule wins. The owner always has `control`. */
  permissions: PermissionRule[];
  archived: boolean;
  createdAt: string;
  updatedAt: string;
  /** Bumped on every change to the stored document. */
  version: number;
  rows: StaticRow[];
  items: Record<string, LocalItem>;
  /** Counter for row and local item ids. */
  nextId: number;
  /** Free-text notes keyed by ItemId. */
  notes: Record<ItemId, string>;
  quickTransforms: QuickTransform[];
  defaultViewId?: string;
  gantt: GanttConfig;
}

export type StructureSummary = Pick<
  StructureDoc,
  'id' | 'name' | 'description' | 'ownerId' | 'archived' | 'createdAt' | 'updatedAt'
> & { access: AccessLevel; favorite: boolean; ganttEnabled: boolean };

/** Why a generated row is where it is; lets the server turn a drag into the right Jira write. */
export type RowOrigin =
  | { kind: 'insert'; gen: string }
  | { kind: 'extend'; gen: string; relation: 'parent' | 'link'; linkId?: string }
  | { kind: 'group'; gen: string; fieldId: string };

export interface ForestRow {
  id: string;
  depth: number;
  item: ItemId;
  /** Absent for static (manually placed) rows. */
  origin?: RowOrigin;
}

export interface GroupInfo {
  fieldId: string;
  /** The raw field value this group stands for; `null` for the "no value" group. */
  value: unknown;
  label: string;
}

export interface ForestPayload {
  structure: StructureDoc;
  access: AccessLevel;
  /** Changes whenever rows or any issue shown may have changed; used for cheap polling. */
  etag: string;
  rows: ForestRow[];
  issues: Record<string, Issue>;
  /** Display data for group rows, keyed by ItemId. */
  groups: Record<ItemId, GroupInfo>;
  /** Problems found while generating (bad JQL, a generator hitting its limit, ...). */
  warnings: string[];
}

// ---------------------------------------------------------------------------
// Columns and views
// ---------------------------------------------------------------------------

export type AggregateKind = 'sum' | 'min' | 'max' | 'avg' | 'count';

export interface ProgressSpec {
  basedOn: 'status' | 'time' | 'resolution' | 'field';
  /** For basedOn 'field': a number field holding 0..100. */
  fieldId?: string;
  /** How children are weighted when rolled up into a parent. */
  weight: 'equal' | 'field' | 'time';
  /** For weight 'field': e.g. the story points field. */
  weightFieldId?: string;
  /** Percent per status category, for basedOn 'status'. */
  statusPercent?: Partial<Record<StatusCategory, number>>;
  /** Treat a resolved issue as 100% regardless of anything else. */
  applyResolution?: boolean;
  /** Leave a parent issue's own progress out of its rolled-up value. */
  ignoreParent?: boolean;
}

export type FormulaFormat = 'general' | 'number' | 'percent' | 'date' | 'datetime' | 'duration';

export type ColumnSpec =
  | { id: string; type: 'summary'; name?: string; width?: number }
  | { id: string; type: 'key'; name?: string; width?: number }
  | {
      id: string;
      type: 'field';
      fieldId: string;
      name?: string;
      width?: number;
      /** Roll the value up the hierarchy. Only meaningful for number, duration and date fields. */
      aggregate?: AggregateKind;
      /** Count an issue that appears several times under a parent only once. */
      excludeDuplicates?: boolean;
    }
  | { id: string; type: 'progress'; name?: string; width?: number; progress: ProgressSpec }
  | {
      id: string;
      type: 'formula';
      name?: string;
      width?: number;
      formula: string;
      format?: FormulaFormat;
      decimals?: number;
      aggregate?: AggregateKind;
    }
  | { id: string; type: 'notes'; name?: string; width?: number }
  | { id: string; type: 'index'; name?: string; width?: number }
  | { id: string; type: 'count'; name?: string; width?: number; leavesOnly?: boolean }
  | { id: string; type: 'links'; name?: string; width?: number; linkTypeId?: string }
  // Gantt-backed columns; values come from the structure's Gantt settings.
  | {
      id: string;
      type: 'gantt';
      attr: 'start' | 'end' | 'duration' | 'mode' | 'baselineStart' | 'baselineEnd' | 'milestone' | 'predecessors';
      name?: string;
      width?: number;
    };

export interface ViewDoc {
  id: string;
  name: string;
  ownerId: string;
  /** Visible to everyone when true; otherwise only to the owner. */
  shared: boolean;
  /** Built-in views can be used and copied but not overwritten. */
  builtIn?: boolean;
  columns: ColumnSpec[];
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// Gantt (app-owned)
// ---------------------------------------------------------------------------

export type DependencyType = 'FS' | 'SS' | 'FF' | 'SF';

/**
 * How a task's dates may change.
 *   auto      moved by dependencies; snaps to working days
 *   bottomUp  a parent whose dates always span its children
 *   topDown   a parent that keeps its auto children inside its own period
 *   manual    never moved automatically; a violated dependency is shown as broken
 *   locked    like manual, and its dates cannot be edited until unlocked
 */
export type ScheduleMode = 'auto' | 'bottomUp' | 'topDown' | 'manual' | 'locked';

export interface GanttCalendar {
  /** ISO weekdays that are worked, 1 = Monday ... 7 = Sunday. */
  workdays: number[];
  /** Non-working dates, 'YYYY-MM-DD'. */
  holidays: string[];
}

export interface GanttTaskMeta {
  mode?: ScheduleMode;
  /** Manual bar colour, as a palette key. */
  color?: string;
  milestone?: boolean;
  baselineStart?: string;
  baselineEnd?: string;
}

/** Scheduling attributes of a dependency that Jira links cannot hold. Keyed by dependency id. */
export interface GanttDepMeta {
  lag?: number;
  asap?: boolean;
}

/** A dependency that exists only in the app, e.g. one touching a local task. */
export interface LocalDependency {
  id: string;
  source: ItemId;
  target: ItemId;
  type: DependencyType;
}

export interface GanttMarker {
  id: string;
  date: string;
  name: string;
  color: string;
  description?: string;
}

export interface GanttConfig {
  enabled: boolean;
  /** Field ids holding task start and end dates. */
  startField: string;
  endField: string;
  progress: ProgressSpec;
  /** Jira link type used for each scheduling dependency type. Unmapped types are stored in the app only. */
  linkTypes: Partial<Record<DependencyType, string>>;
  /** Jira link types drawn as informational (non-scheduling) dependencies. */
  softLinkTypes: string[];
  defaultLeafMode: ScheduleMode;
  defaultParentMode: ScheduleMode;
  calendar: GanttCalendar;
  tasks: Record<ItemId, GanttTaskMeta>;
  deps: Record<string, GanttDepMeta>;
  localDeps: LocalDependency[];
  markers: GanttMarker[];
  /** Hours of capacity per person per working day, for the workload panel. */
  hoursPerDay: number;
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

export interface Session {
  user: User;
  /** True when the server runs against the built-in mock Jira; the UI then offers a user switcher. */
  mock: boolean;
  mockUsers?: User[];
  /**
   * Set when people sign in to this app (not through a proxy or a shared account):
   * the address of the sign-in page. The UI then offers "Sign out" and goes there
   * when a session ends.
   */
  signInPath?: string;
}
