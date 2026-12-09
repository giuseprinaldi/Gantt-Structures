/**
 * Request and response shapes for the HTTP API, shared by server and browser.
 */
import type {
  AccessLevel,
  GanttConfig,
  GeneratorSpec,
  ItemId,
  PermissionRule,
  QuickTransform,
  User,
} from './types';

/**
 * Where a row goes: under `parentId` (null for the top level), after the sibling
 * `afterId`. `afterId: null` means first; omitted means last.
 */
export interface Position {
  parentId: string | null;
  afterId?: string | null;
}

export type StructureOp =
  | ({ op: 'add'; items: ItemId[] } & Position)
  | ({ op: 'move'; rowIds: string[] } & Position)
  | ({ op: 'copy'; rowIds: string[] } & Position)
  | { op: 'remove'; rowIds: string[] }
  | ({ op: 'addFolder'; name: string } & Position)
  | ({ op: 'addTask'; fields: Record<string, unknown> } & Position)
  | ({
      op: 'createIssue';
      projectKey: string;
      issueTypeId: string;
      /** Field values in write form; must include `summary`. */
      fields: Record<string, unknown>;
    } & Position)
  | { op: 'updateItem'; item: ItemId; name?: string; fields?: Record<string, unknown> }
  | { op: 'addGenerator'; spec: GeneratorSpec; parentId: string | null }
  | { op: 'updateGenerator'; id: string; spec?: GeneratorSpec; disabled?: boolean }
  | { op: 'setNote'; item: ItemId; text: string }
  | { op: 'convertTask'; item: ItemId; projectKey: string; issueTypeId: string };

export interface OpsRequest {
  ops: StructureOp[];
  /** False keeps the change out of the structure's undo history (the caller undoes it itself). */
  history?: boolean;
}

export interface OpsResponse {
  /** Ids of rows created by the operations, in order. */
  createdRowIds: string[];
  /** Keys of Jira issues created by the operations. */
  createdIssueKeys: string[];
  /** Whether the stored structure changed (and so can be undone). */
  undoable: boolean;
  /** Plain-language notes about what was written to Jira. */
  messages: string[];
}

export type StructureTemplate =
  | { kind: 'empty' }
  | { kind: 'jql'; jql: string }
  /**
   * The issue hierarchy of a query: every level above epics that Jira has, epics, the issues in
   * them, and their sub-tasks. `minLevel` is the lowest issue type level to show (1 = stop at
   * epics); without it `subtasks` decides between -1 and 0.
   */
  | { kind: 'agile'; jql: string; subtasks: boolean; minLevel?: number }
  /** Like agile, with the Gantt chart switched on. */
  | { kind: 'gantt'; jql: string; subtasks: boolean; minLevel?: number };

export interface CreateStructureRequest {
  name: string;
  description?: string;
  template: StructureTemplate;
  /** What everyone other than the owner may do. */
  everyone: AccessLevel;
}

export interface UpdateStructureRequest {
  name?: string;
  description?: string;
  permissions?: PermissionRule[];
  archived?: boolean;
  quickTransforms?: QuickTransform[];
  defaultViewId?: string | null;
}

/**
 * A partial update of a structure's Gantt settings. Top-level keys replace the
 * stored value, except `tasks` and `deps`, whose entries are merged per key
 * (a null entry deletes that key).
 */
export type GanttPatch = Partial<Omit<GanttConfig, 'tasks' | 'deps'>> & {
  tasks?: Record<string, GanttConfig['tasks'][string] | null>;
  deps?: Record<string, GanttConfig['deps'][string] | null>;
};

export interface HistoryEntry {
  id: string;
  at: string;
  user: Pick<User, 'id' | 'name'>;
  summary: string;
}

export interface HistoryResponse {
  entries: HistoryEntry[];
  canUndo: boolean;
  canRedo: boolean;
}

export interface IssueUpdate {
  key: string;
  /** Field values in write form (see FieldWrites in the Jira client). */
  fields: Record<string, unknown>;
}

export interface BulkUpdateResponse {
  updated: string[];
  failed: { key: string; message: string }[];
}

export interface ApiError {
  error: string;
}
