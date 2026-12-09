/**
 * Everything that reads or changes a structure: access checks, generating the
 * forest, applying row operations, Gantt settings, and undo.
 */
import type {
  CreateStructureRequest,
  GanttPatch,
  HistoryEntry,
  HistoryResponse,
  OpsResponse,
  StructureOp,
  StructureTemplate,
  UpdateStructureRequest,
} from '../../shared/api';
import { accessLevel, atLeast, defaultGantt, everyoneRule } from '../../shared/defaults';
import type {
  AccessLevel,
  ForestPayload,
  GeneratorSpec,
  JiraMeta,
  LocalItem,
  StaticRow,
  StructureDoc,
  StructureSummary,
} from '../../shared/types';
import type { JiraClient, RequestContext } from '../jira/client';
import type { AppStore } from '../store/store';
import { HttpError } from './errors';
import { forestEtag, generateForest } from './generate';
import { applyOps } from './ops';

const STRUCTURES = 'structures';
const HISTORY = 'history';
const PREFS = 'prefs';
const MAX_HISTORY = 100;

interface Snapshot {
  rows: StaticRow[];
  items: Record<string, LocalItem>;
  notes: Record<string, string>;
  nextId: number;
}

interface StoredHistoryEntry extends HistoryEntry {
  /** The structure's content before the change. */
  before: Snapshot;
}

interface HistoryDoc {
  entries: StoredHistoryEntry[];
  redo: StoredHistoryEntry[];
}

interface UserPrefs {
  favorites: string[];
}

export interface StructureServiceOptions {
  /** How long a generated forest may be reused, in ms. 0 regenerates on every request. */
  forestCacheMs: number;
  /** Users with control over every structure. */
  adminUserIds: string[];
}

interface CachedForest {
  at: number;
  docVersion: number;
  payload: ForestPayload;
}

const snapshotOf = (doc: StructureDoc): Snapshot =>
  structuredClone({ rows: doc.rows, items: doc.items, notes: doc.notes, nextId: doc.nextId });

function describeOps(ops: StructureOp[]): string {
  const first = ops[0];
  if (!first) return 'No change';
  const n = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`;
  switch (first.op) {
    case 'add':
      return `Added ${n(first.items.length, 'row')}`;
    case 'copy':
      return `Copied ${n(first.rowIds.length, 'row')}`;
    case 'move':
      return `Moved ${n(first.rowIds.length, 'row')}`;
    case 'remove':
      return `Removed ${n(first.rowIds.length, 'row')}`;
    case 'addFolder':
      return `Added folder "${first.name}"`;
    case 'addTask':
      return `Added task "${String(first.fields.summary ?? '')}"`;
    case 'createIssue':
      return `Created issue "${String(first.fields.summary ?? '')}"`;
    case 'updateItem':
      return 'Edited an item';
    case 'addGenerator':
      return 'Added an automation rule';
    case 'updateGenerator':
      return 'Changed an automation rule';
    case 'setNote':
      return 'Edited a note';
    case 'convertTask':
      return 'Converted a task to an issue';
  }
}

export class StructureService {
  private readonly cache = new Map<string, CachedForest>();

  constructor(
    private readonly store: AppStore,
    private readonly jira: JiraClient,
    private readonly options: StructureServiceOptions,
  ) {}

  private isAdmin(ctx: RequestContext): boolean {
    return this.options.adminUserIds.includes(ctx.user.id);
  }

  private access(doc: StructureDoc, ctx: RequestContext): AccessLevel {
    return accessLevel(doc, ctx.user, this.isAdmin(ctx));
  }

  /** Loads a structure, refusing if the user lacks the needed access. A structure the user cannot view "does not exist". */
  async load(ctx: RequestContext, id: string, needed: AccessLevel): Promise<StructureDoc> {
    const doc = await this.store.get<StructureDoc>(STRUCTURES, id);
    const level = doc ? this.access(doc, ctx) : 'none';
    if (!doc || level === 'none') throw new HttpError(404, 'This structure does not exist or has not been shared with you.');
    if (!atLeast(level, needed)) {
      throw new HttpError(403, `You need ${needed === 'control' ? 'Control' : needed === 'automate' ? 'Automate' : 'Edit'} access to this structure to do that.`);
    }
    if (doc.archived && needed !== 'view' && needed !== 'control') {
      throw new HttpError(400, 'This structure is archived and read-only. Restore it to make changes.');
    }
    return doc;
  }

  private async save(doc: StructureDoc): Promise<void> {
    doc.version++;
    doc.updatedAt = new Date().toISOString();
    await this.store.put(STRUCTURES, doc.id, doc);
    this.invalidate(doc.id);
  }

  /** Forgets cached forests: for one structure, or for all (after any write to Jira). */
  invalidate(structureId?: string): void {
    if (!structureId) this.cache.clear();
    else for (const key of this.cache.keys()) if (key.startsWith(`${structureId}:`)) this.cache.delete(key);
  }

  private async prefs(userId: string): Promise<UserPrefs> {
    return (await this.store.get<UserPrefs>(PREFS, userId)) ?? { favorites: [] };
  }

  async list(ctx: RequestContext): Promise<StructureSummary[]> {
    const docs = await this.store.list<StructureDoc>(STRUCTURES);
    const favorites = new Set((await this.prefs(ctx.user.id)).favorites);
    return docs
      .map((doc) => ({ doc, access: this.access(doc, ctx) }))
      .filter((x) => x.access !== 'none')
      .map(({ doc, access }) => ({
        id: doc.id,
        name: doc.name,
        description: doc.description,
        ownerId: doc.ownerId,
        archived: doc.archived,
        createdAt: doc.createdAt,
        updatedAt: doc.updatedAt,
        access,
        favorite: favorites.has(doc.id),
        ganttEnabled: doc.gantt.enabled,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async create(ctx: RequestContext, req: CreateStructureRequest): Promise<StructureDoc> {
    const name = req.name.trim();
    if (!name) throw new HttpError(400, 'A structure needs a name.');
    const meta = await this.jira.getMeta(ctx);
    const doc = newStructure(ctx.user.id, name, req.description ?? '', meta);
    doc.permissions = everyoneRule(req.everyone);
    for (const jql of templateQueries(req.template)) {
      const errors = await this.jira.validateJql(ctx, jql);
      if (errors.length) throw new HttpError(400, `The query is not valid: ${errors[0]}`);
    }
    applyTemplate(doc, req.template, meta);
    await this.store.put(STRUCTURES, doc.id, doc);
    return doc;
  }

  async update(ctx: RequestContext, id: string, patch: UpdateStructureRequest): Promise<StructureDoc> {
    const doc = await this.load(ctx, id, 'control');
    if (patch.name !== undefined) {
      const name = patch.name.trim();
      if (!name) throw new HttpError(400, 'A structure needs a name.');
      doc.name = name;
    }
    if (patch.description !== undefined) doc.description = patch.description;
    if (patch.permissions !== undefined) doc.permissions = patch.permissions;
    if (patch.archived !== undefined) doc.archived = patch.archived;
    if (patch.quickTransforms !== undefined) doc.quickTransforms = patch.quickTransforms;
    if (patch.defaultViewId !== undefined) doc.defaultViewId = patch.defaultViewId ?? undefined;
    await this.save(doc);
    return doc;
  }

  async remove(ctx: RequestContext, id: string): Promise<void> {
    await this.load(ctx, id, 'control');
    await this.store.delete(STRUCTURES, id);
    await this.store.delete(HISTORY, id);
    this.invalidate(id);
  }

  async copy(ctx: RequestContext, id: string, name?: string): Promise<StructureDoc> {
    const source = await this.load(ctx, id, 'view');
    const stamp = new Date().toISOString();
    const copy: StructureDoc = {
      ...structuredClone(source),
      id: newId(),
      name: name?.trim() || `Copy of ${source.name}`,
      ownerId: ctx.user.id,
      // Sharing is carried over only by someone who controlled the original.
      permissions: this.access(source, ctx) === 'control' ? structuredClone(source.permissions) : [],
      archived: false,
      createdAt: stamp,
      updatedAt: stamp,
      version: 1,
    };
    await this.store.put(STRUCTURES, copy.id, copy);
    return copy;
  }

  async setFavorite(ctx: RequestContext, id: string, favorite: boolean): Promise<void> {
    await this.load(ctx, id, 'view');
    const prefs = await this.prefs(ctx.user.id);
    const set = new Set(prefs.favorites);
    if (favorite) set.add(id);
    else set.delete(id);
    await this.store.put(PREFS, ctx.user.id, { ...prefs, favorites: [...set] });
  }

  /** The generated forest with everything the browser needs to show it. */
  async forest(ctx: RequestContext, id: string, fresh = false): Promise<ForestPayload> {
    const doc = await this.load(ctx, id, 'view');
    const cacheKey = `${id}:${ctx.user.id}`;
    const cached = this.cache.get(cacheKey);
    if (!fresh && cached && cached.docVersion === doc.version && Date.now() - cached.at < this.options.forestCacheMs) {
      return cached.payload;
    }
    const meta = await this.jira.getMeta(ctx);
    const result = await generateForest(doc, this.jira, ctx, meta);
    const payload: ForestPayload = {
      structure: doc,
      access: this.access(doc, ctx),
      etag: forestEtag(doc, result, ctx.user),
      rows: result.rows,
      issues: result.issues,
      groups: result.groups,
      warnings: result.warnings,
    };
    this.cache.set(cacheKey, { at: Date.now(), docVersion: doc.version, payload });
    return payload;
  }

  async applyOps(ctx: RequestContext, id: string, ops: StructureOp[], recordHistory = true): Promise<OpsResponse> {
    const needsAutomate = ops.some((op) => op.op === 'addGenerator' || op.op === 'updateGenerator');
    const doc = await this.load(ctx, id, needsAutomate ? 'automate' : 'edit');
    const before = snapshotOf(doc);
    const meta: JiraMeta = await this.jira.getMeta(ctx);
    const forest = await this.forest(ctx, id, true);
    let response: OpsResponse;
    try {
      response = await applyOps(doc, ops, {
        jira: this.jira,
        ctx,
        meta,
        forest,
        canAutomate: atLeast(this.access(doc, ctx), 'automate'),
      });
    } finally {
      // Operations may have written to Jira even if a later one failed.
      this.invalidate();
    }
    if (response.undoable) {
      await this.save(doc);
      if (recordHistory) await this.pushHistory(ctx, id, describeOps(ops), before);
    }
    return response;
  }

  async patchGantt(ctx: RequestContext, id: string, patch: GanttPatch): Promise<StructureDoc> {
    const { tasks, deps, ...rest } = patch;
    // Switching the chart on or off and remapping fields reshape the structure for everyone.
    const structural = Object.keys(rest).some((k) => !['markers', 'localDeps'].includes(k));
    const doc = await this.load(ctx, id, structural ? 'control' : 'edit');
    Object.assign(doc.gantt, rest);
    mergeRecord(doc.gantt.tasks, tasks);
    mergeRecord(doc.gantt.deps, deps);
    await this.save(doc);
    return doc;
  }

  // -- history and undo -----------------------------------------------------

  private async historyDoc(id: string): Promise<HistoryDoc> {
    return (await this.store.get<HistoryDoc>(HISTORY, id)) ?? { entries: [], redo: [] };
  }

  private async pushHistory(ctx: RequestContext, id: string, summary: string, before: Snapshot): Promise<void> {
    const history = await this.historyDoc(id);
    history.entries.push({
      id: newId(),
      at: new Date().toISOString(),
      user: { id: ctx.user.id, name: ctx.user.name },
      summary,
      before,
    });
    if (history.entries.length > MAX_HISTORY) history.entries.splice(0, history.entries.length - MAX_HISTORY);
    history.redo = [];
    await this.store.put(HISTORY, id, history);
  }

  async history(ctx: RequestContext, id: string): Promise<HistoryResponse> {
    await this.load(ctx, id, 'view');
    const history = await this.historyDoc(id);
    return {
      entries: history.entries.map(({ before: _before, ...entry }) => entry).reverse(),
      canUndo: history.entries.length > 0,
      canRedo: history.redo.length > 0,
    };
  }

  /**
   * Undoes (or redoes) the latest change to the structure's own content. Changes
   * that were written to Jira as part of an operation are not reverted.
   */
  async undo(ctx: RequestContext, id: string, redo = false): Promise<HistoryEntry> {
    const doc = await this.load(ctx, id, 'edit');
    const history = await this.historyDoc(id);
    const from = redo ? history.redo : history.entries;
    const to = redo ? history.entries : history.redo;
    const entry = from.pop();
    if (!entry) throw new HttpError(400, redo ? 'There is nothing to redo.' : 'There is nothing to undo.');
    const current = snapshotOf(doc);
    Object.assign(doc, structuredClone(entry.before));
    to.push({ ...entry, before: current });
    await this.save(doc);
    await this.store.put(HISTORY, id, history);
    const { before: _before, ...summary } = entry;
    return summary;
  }

  /** Creates a structure directly from parts; used to seed demonstration data. */
  async seed(ownerId: string, name: string, description: string, meta: JiraMeta, build: (doc: StructureDoc) => void): Promise<StructureDoc> {
    const doc = newStructure(ownerId, name, description, meta);
    doc.permissions = everyoneRule('edit');
    build(doc);
    await this.store.put(STRUCTURES, doc.id, doc);
    return doc;
  }

  async isEmpty(): Promise<boolean> {
    return (await this.store.list(STRUCTURES)).length === 0;
  }
}

function mergeRecord<T>(target: Record<string, T>, patch: Record<string, T | null> | undefined): void {
  if (!patch) return;
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete target[key];
    else target[key] = { ...(target[key] ?? {}), ...value } as T;
  }
}

function newId(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

export function newStructure(ownerId: string, name: string, description: string, meta: JiraMeta): StructureDoc {
  const stamp = new Date().toISOString();
  return {
    id: newId(),
    name,
    description,
    ownerId,
    permissions: [],
    archived: false,
    createdAt: stamp,
    updatedAt: stamp,
    version: 1,
    rows: [],
    items: {},
    nextId: 1,
    notes: {},
    quickTransforms: [],
    gantt: defaultGantt(meta),
  };
}

/** Appends a generator at the top level of a structure. */
export function addGenerator(doc: StructureDoc, spec: GeneratorSpec): void {
  const id = `g${doc.nextId++}`;
  doc.items[id] = { type: 'generator', id, spec };
  doc.rows.push({ id: `s${doc.nextId++}`, depth: 0, item: `generator/${id}` });
}

function templateQueries(template: StructureTemplate): string[] {
  return template.kind === 'empty' ? [] : [template.jql];
}

/** A name as a quoted JQL string. */
function quoteJql(name: string): string {
  return `"${name.replace(/["\\]/g, (c) => `\\${c}`)}"`;
}

/** ANDs a clause onto a query, keeping any ORDER BY at the end. */
export function andClause(jql: string, clause: string): string {
  const order = /\border\s+by\b/i.exec(jql);
  const where = (order ? jql.slice(0, order.index) : jql).trim();
  const tail = order ? ` ${jql.slice(order.index).trim()}` : '';
  return `${where ? `(${where}) AND ` : ''}${clause}${tail}`;
}

export function applyTemplate(doc: StructureDoc, template: StructureTemplate, meta: Pick<JiraMeta, 'issueTypes'>): void {
  if (template.kind === 'empty') return;
  if (template.kind === 'jql') {
    addGenerator(doc, { kind: 'insert-jql', jql: template.jql });
    return;
  }
  // The lowest issue type level to show: -1 sub-tasks, 0 stories, 1 epics, 2 and up the levels above epics.
  const minLevel = template.minLevel ?? (template.subtasks ? -1 : 0);
  let jql = template.jql;
  if (minLevel === 0) jql = andClause(jql, 'issuetype not in subTaskIssueTypes()');
  else if (minLevel > 0) {
    const names = [...new Set(meta.issueTypes.filter((t) => !t.subtask && t.level >= minLevel).map((t) => t.name))];
    if (!names.length) throw new HttpError(400, 'This Jira has no issue types on or above the chosen level.');
    jql = andClause(jql, `issuetype in (${names.map(quoteJql).join(', ')})`);
  }
  addGenerator(doc, { kind: 'insert-jql', jql });
  // Everything in scope is inserted, each issue is then shown under its parent
  // (stories under epics, epics under initiatives, and so on up), and the
  // top-level copies of those children are removed. Issues with no parent in
  // scope stay at the top.
  addGenerator(doc, minLevel > 0 ? { kind: 'extend-children', mode: 'epic', minLevel } : { kind: 'extend-children', mode: 'epic' });
  if (minLevel < 0) addGenerator(doc, { kind: 'extend-children', mode: 'subtasks' });
  addGenerator(doc, { kind: 'filter-duplicates' });
  if (template.kind === 'gantt') doc.gantt.enabled = true;
}
