/**
 * An in-memory Jira that implements JiraClient, so the whole app runs and can be
 * demonstrated and tested with no Jira instance. State is seeded from ./dataset and,
 * when a data file is given, persisted to it so edits survive a restart.
 *
 * Permissions are deliberately simple: every mock user can see and edit everything.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { todayIso } from '../../../shared/dates';
import type {
  Board,
  Comment,
  Component,
  FieldDef,
  Issue,
  IssueDetail,
  IssueLink,
  JiraMeta,
  Named,
  Sprint,
  Status,
  Transition,
  User,
  Version,
} from '../../../shared/types';
import { JiraError } from '../client';
import type { CreateIssueInput, FieldWrites, JiraClient, RequestContext, SearchResult } from '../client';
import { CF, FIELD_DEFS, WELL_KNOWN, seedData } from './dataset';
import type { MockData } from './dataset';
import { JqlError, compileJql, validateJql } from './jql';
import type { JqlContext } from './jql';

export interface MockJiraOptions {
  /** Where to persist state. Omit for a purely in-memory instance (tests). */
  dataFile?: string;
  /** The date the seed data is laid out around. Defaults to the real today. */
  today?: string;
  /** Clock used for timestamps and for JQL date functions. */
  now?: () => Date;
}

export class MockJira implements JiraClient {
  readonly kind = 'mock' as const;
  private data: MockData;
  private byKey = new Map<string, Issue>();
  private readonly fieldById = new Map<string, FieldDef>(FIELD_DEFS.map((f) => [f.id, f]));
  private readonly dataFile?: string;
  private readonly now: () => Date;
  private saveTimer: NodeJS.Timeout | null = null;

  constructor(options: MockJiraOptions = {}) {
    this.dataFile = options.dataFile;
    this.now = options.now ?? (() => new Date());
    if (this.dataFile && existsSync(this.dataFile)) {
      this.data = JSON.parse(readFileSync(this.dataFile, 'utf8')) as MockData;
    } else {
      this.data = seedData(options.today ?? todayIso(this.now()));
      this.scheduleSave();
    }
    this.reindex();
  }

  /** All mock users, for the demo user switcher. */
  listUsers(): User[] {
    return this.data.users;
  }

  // -- reads ----------------------------------------------------------------

  async getMeta(_ctx: RequestContext): Promise<JiraMeta> {
    const d = this.data;
    return {
      browseUrl: '',
      fields: FIELD_DEFS,
      wellKnown: WELL_KNOWN,
      linkTypes: d.linkTypes,
      issueTypes: d.issueTypes,
      statuses: d.statuses,
      priorities: d.priorities,
      resolutions: d.resolutions,
      projects: d.projects,
    };
  }

  async search(ctx: RequestContext, jql: string, limit = 1000): Promise<SearchResult> {
    const compiled = this.compile(ctx, jql);
    const matched = this.data.issues.filter((i) => compiled.matches(this.withLinks(i)));
    if (compiled.hasOrderBy) matched.sort((a, b) => compiled.compare(a, b));
    return { issues: matched.slice(0, limit).map((i) => this.out(i)), truncated: matched.length > limit };
  }

  async getIssues(_ctx: RequestContext, keys: string[]): Promise<Issue[]> {
    const out: Issue[] = [];
    for (const key of new Set(keys)) {
      const issue = this.byKey.get(key);
      if (issue) out.push(this.out(issue));
    }
    return out;
  }

  async matchKeys(ctx: RequestContext, jql: string, keys: string[]): Promise<string[]> {
    const compiled = this.compile(ctx, jql);
    return keys.filter((key) => {
      const issue = this.byKey.get(key);
      return issue !== undefined && compiled.matches(this.withLinks(issue));
    });
  }

  async getChildren(_ctx: RequestContext, parentKeys: string[]): Promise<Issue[]> {
    const wanted = new Set(parentKeys);
    return this.data.issues
      .filter((i) => {
        const parent = i.fields.parent as { key: string } | null;
        return parent !== null && wanted.has(parent.key);
      })
      .map((i) => this.out(i));
  }

  async getIssueDetail(_ctx: RequestContext, key: string): Promise<IssueDetail> {
    const issue = this.require(key);
    return { ...this.out(issue), comments: this.data.comments[key] ?? [], transitions: this.transitionsFor(issue) };
  }

  async searchUsers(_ctx: RequestContext, query: string): Promise<User[]> {
    const q = query.trim().toLowerCase();
    return this.data.users.filter((u) => !q || u.name.toLowerCase().includes(q) || u.email?.toLowerCase().includes(q));
  }

  async getBoards(_ctx: RequestContext): Promise<Board[]> {
    return this.data.boards;
  }

  async getSprints(_ctx: RequestContext): Promise<Sprint[]> {
    return this.data.sprints;
  }

  async getVersions(_ctx: RequestContext, projectKey: string): Promise<Version[]> {
    return this.data.versions.filter((v) => v.projectKey === projectKey);
  }

  async getComponents(_ctx: RequestContext, projectKey: string): Promise<Component[]> {
    return this.data.components.filter((c) => c.projectKey === projectKey);
  }

  async validateJql(ctx: RequestContext, jql: string): Promise<string[]> {
    return validateJql(jql, this.jqlContext(ctx));
  }

  // -- writes ---------------------------------------------------------------

  async createIssue(ctx: RequestContext, input: CreateIssueInput): Promise<Issue> {
    const d = this.data;
    const project = d.projects.find((p) => p.key === input.projectKey);
    if (!project) throw new JiraError(`Project ${input.projectKey} does not exist.`, 404);
    const type = d.issueTypes.find((t) => t.id === input.issueTypeId);
    if (!type) throw new JiraError(`Issue type ${input.issueTypeId} does not exist.`, 400);
    const summary = String(input.fields.summary ?? '').trim();
    if (!summary) throw new JiraError('Summary is required.', 400);
    if (type.subtask && !input.fields.parent) throw new JiraError('A sub-task needs a parent issue.', 400);

    const num = (d.counters.perProject[project.key] = (d.counters.perProject[project.key] ?? 0) + 1);
    const stamp = this.now().toISOString();
    const issue: Issue = {
      id: String(++d.counters.issueId),
      key: `${project.key}-${num}`,
      fields: {
        summary,
        description: '',
        issuetype: type,
        status: d.statuses[0]!,
        priority: d.priorities[2] ?? d.priorities[0]!,
        assignee: null,
        reporter: d.users.find((u) => u.id === ctx.user.id) ?? null,
        project,
        labels: [],
        components: [],
        fixVersions: [],
        versions: [],
        created: stamp,
        updated: stamp,
        duedate: null,
        resolution: null,
        resolutiondate: null,
        timeoriginalestimate: null,
        timeestimate: null,
        timespent: null,
        parent: null,
        [CF.epicName]: type.level === 1 ? summary : null,
        [CF.startDate]: null,
        [CF.storyPoints]: null,
        [CF.rank]: `0|i${String(d.issues.length).padStart(5, '0')}:`,
        [CF.sprint]: [],
        [CF.team]: null,
        [CF.risk]: null,
        [CF.businessValue]: null,
      },
    };
    const { summary: _summary, ...rest } = input.fields;
    this.applyWrites(issue, rest);
    d.issues.push(issue);
    this.byKey.set(issue.key, issue);
    this.scheduleSave();
    return this.out(issue);
  }

  async updateIssue(_ctx: RequestContext, key: string, fields: FieldWrites): Promise<Issue> {
    const issue = this.require(key);
    this.applyWrites(issue, fields);
    issue.fields.updated = this.now().toISOString();
    this.scheduleSave();
    return this.out(issue);
  }

  async transitionIssue(_ctx: RequestContext, key: string, transitionId: string): Promise<Issue> {
    const issue = this.require(key);
    const transition = this.transitionsFor(issue).find((t) => t.id === transitionId);
    if (!transition) throw new JiraError(`Transition ${transitionId} is not available for ${key}.`, 400);
    const stamp = this.now().toISOString();
    issue.fields.status = transition.to;
    if (transition.to.category === 'done') {
      issue.fields.resolution = this.data.resolutions[0] ?? null;
      issue.fields.resolutiondate = stamp;
    } else {
      issue.fields.resolution = null;
      issue.fields.resolutiondate = null;
    }
    issue.fields.updated = stamp;
    this.scheduleSave();
    return this.out(issue);
  }

  async createLink(_ctx: RequestContext, typeId: string, sourceKey: string, targetKey: string): Promise<void> {
    const d = this.data;
    if (!d.linkTypes.some((t) => t.id === typeId)) throw new JiraError(`Link type ${typeId} does not exist.`, 400);
    this.require(sourceKey);
    this.require(targetKey);
    if (sourceKey === targetKey) throw new JiraError('An issue cannot be linked to itself.', 400);
    const exists = d.links.some((l) => l.typeId === typeId && l.source === sourceKey && l.target === targetKey);
    if (exists) return;
    d.links.push({ id: String(++d.counters.linkId), typeId, source: sourceKey, target: targetKey });
    this.touch(sourceKey, targetKey);
    this.scheduleSave();
  }

  async deleteLink(_ctx: RequestContext, linkId: string): Promise<void> {
    const d = this.data;
    const index = d.links.findIndex((l) => l.id === linkId);
    if (index < 0) throw new JiraError(`Link ${linkId} does not exist.`, 404);
    const [removed] = d.links.splice(index, 1);
    this.touch(removed!.source, removed!.target);
    this.scheduleSave();
  }

  async addComment(ctx: RequestContext, key: string, body: string): Promise<Comment> {
    this.require(key);
    const text = body.trim();
    if (!text) throw new JiraError('A comment cannot be empty.', 400);
    const comment: Comment = {
      id: String(++this.data.counters.commentId),
      author: this.data.users.find((u) => u.id === ctx.user.id) ?? ctx.user,
      body: text,
      created: this.now().toISOString(),
    };
    (this.data.comments[key] ??= []).push(comment);
    this.touch(key);
    this.scheduleSave();
    return comment;
  }

  /** Writes any pending state to disk immediately. */
  flush(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    this.save();
  }

  // -- internals ------------------------------------------------------------

  private reindex(): void {
    this.byKey = new Map(this.data.issues.map((i) => [i.key, i]));
  }

  private require(key: string): Issue {
    const issue = this.byKey.get(key);
    if (!issue) throw new JiraError(`Issue ${key} does not exist or you do not have permission to see it.`, 404);
    return issue;
  }

  private touch(...keys: string[]): void {
    const stamp = this.now().toISOString();
    for (const key of keys) {
      const issue = this.byKey.get(key);
      if (issue) issue.fields.updated = stamp;
    }
  }

  private linksOf(key: string): IssueLink[] {
    const out: IssueLink[] = [];
    for (const l of this.data.links) {
      if (l.source === key) out.push({ id: l.id, typeId: l.typeId, direction: 'outward', key: l.target });
      else if (l.target === key) out.push({ id: l.id, typeId: l.typeId, direction: 'inward', key: l.source });
    }
    return out;
  }

  private withLinks(issue: Issue): Issue {
    return { id: issue.id, key: issue.key, fields: { ...issue.fields, issuelinks: this.linksOf(issue.key) } };
  }

  /** A detached copy safe to hand to callers. */
  private out(issue: Issue): Issue {
    return structuredClone(this.withLinks(issue));
  }

  private transitionsFor(issue: Issue): Transition[] {
    const current = (issue.fields.status as Status).id;
    return this.data.statuses.filter((s) => s.id !== current).map((s) => ({ id: `to-${s.id}`, name: s.name, to: s }));
  }

  private jqlContext(ctx: RequestContext): JqlContext {
    return {
      fields: FIELD_DEFS,
      wellKnown: WELL_KNOWN,
      linkTypes: this.data.linkTypes,
      currentUser: this.data.users.find((u) => u.id === ctx.user.id) ?? null,
      now: this.now(),
      users: this.data.users,
      sprints: this.data.sprints,
      versions: this.data.versions,
      priorities: this.data.priorities,
      getIssue: (key) => {
        const issue = this.byKey.get(key);
        return issue ? this.withLinks(issue) : undefined;
      },
    };
  }

  private compile(ctx: RequestContext, jql: string) {
    try {
      return compileJql(jql, this.jqlContext(ctx));
    } catch (err) {
      if (err instanceof JqlError) throw new JiraError(err.message, 400);
      throw err;
    }
  }

  /** Converts write-form values to stored (normalized) values and applies them. */
  private applyWrites(issue: Issue, writes: FieldWrites): void {
    const d = this.data;
    const projectKey = (issue.fields.project as { key: string }).key;
    for (const [fieldId, raw] of Object.entries(writes)) {
      const def = this.fieldById.get(fieldId);
      if (!def) throw new JiraError(`Field ${fieldId} does not exist.`, 400);
      if (!def.editable) throw new JiraError(`Field "${def.name}" cannot be edited.`, 400);
      const empty = raw === null || raw === undefined || raw === '';
      const list = (): unknown[] => (empty ? [] : Array.isArray(raw) ? raw : [raw]);
      const lookup = <T extends Named>(pool: T[], what: string) => (id: unknown): T => {
        const found = pool.find((x) => x.id === String(id));
        if (!found) throw new JiraError(`${what} ${String(id)} does not exist.`, 400);
        return found;
      };
      let value: unknown;
      switch (def.kind) {
        case 'string':
        case 'text':
          if (fieldId === 'summary') {
            const summary = String(raw ?? '').trim();
            if (!summary) throw new JiraError('Summary is required.', 400);
            value = summary;
          } else {
            value = empty ? '' : String(raw);
          }
          break;
        case 'number':
        case 'duration': {
          if (empty) value = null;
          else {
            const n = Number(raw);
            if (!Number.isFinite(n)) throw new JiraError(`"${String(raw)}" is not a number for ${def.name}.`, 400);
            value = n;
          }
          break;
        }
        case 'date':
          if (empty) value = null;
          else if (/^\d{4}-\d{2}-\d{2}$/.test(String(raw))) value = String(raw);
          else throw new JiraError(`"${String(raw)}" is not a date (YYYY-MM-DD) for ${def.name}.`, 400);
          break;
        case 'user':
          value = empty ? null : lookup(d.users, 'User')(raw);
          break;
        case 'priority':
          value = empty ? null : lookup(d.priorities, 'Priority')(raw);
          break;
        case 'option':
          value = empty ? null : lookup(def.options ?? [], `${def.name} option`)(raw);
          break;
        case 'label':
          value = list().map((x) => String(x).trim()).filter(Boolean);
          break;
        case 'version':
          value = list().map(lookup(d.versions.filter((v) => v.projectKey === projectKey), 'Version'));
          break;
        case 'component':
          value = list().map(lookup(d.components.filter((c) => c.projectKey === projectKey), 'Component'));
          break;
        case 'sprint':
          value = list().map(lookup(d.sprints, 'Sprint'));
          break;
        case 'parent': {
          if (empty) {
            if ((issue.fields.issuetype as { subtask: boolean }).subtask) {
              throw new JiraError('A sub-task must have a parent.', 400);
            }
            value = null;
          } else {
            const parent = this.require(String(raw));
            if (parent.key === issue.key) throw new JiraError('An issue cannot be its own parent.', 400);
            const childType = issue.fields.issuetype as { subtask: boolean; level: number };
            const parentType = parent.fields.issuetype as { subtask: boolean; level: number; name: string };
            if (parentType.level <= childType.level) {
              throw new JiraError(`${issue.key} cannot be a child of ${parent.key}: a ${parentType.name} is not above it in the issue hierarchy.`, 400);
            }
            if (childType.subtask && parentType.level !== 0) {
              throw new JiraError('A sub-task can only belong to a standard issue.', 400);
            }
            if (!childType.subtask && parentType.level !== childType.level + 1) {
              const wanted = [...new Set(d.issueTypes.filter((t) => !t.subtask && t.level === childType.level + 1).map((t) => t.name))];
              throw new JiraError(
                `${issue.key} cannot be a child of ${parent.key}: ${wanted.length ? `it belongs under ${wanted.join(' or ')}, one level up, not under ${parentType.name}` : 'there is no level above it'}.`,
                400,
              );
            }
            value = { id: parent.id, key: parent.key };
          }
          break;
        }
        default:
          throw new JiraError(`Field "${def.name}" cannot be edited.`, 400);
      }
      issue.fields[fieldId] = value;
    }
  }

  private scheduleSave(): void {
    if (!this.dataFile || this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.save();
    }, 250);
    this.saveTimer.unref();
  }

  private save(): void {
    if (!this.dataFile) return;
    mkdirSync(dirname(this.dataFile), { recursive: true });
    const tmp = `${this.dataFile}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data));
    renameSync(tmp, this.dataFile);
  }
}
