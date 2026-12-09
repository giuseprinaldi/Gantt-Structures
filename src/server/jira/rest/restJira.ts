/**
 * JiraClient over Jira's REST API, for Jira Cloud and Jira Data Center.
 *
 * STATUS: written from Atlassian's public API documentation. The conversions it
 * relies on are unit-tested (normalize.test.ts), and its request handling is
 * tested against a stubbed `fetch` that answers with documented response shapes
 * (restJira.test.ts). It has NEVER been run against a real Jira. Expect to adjust
 * details when it first meets one; `npm run jira:check` and the live contract
 * suite (contract.live.test.ts) exist to find those details quickly.
 * See docs/JIRA_INTEGRATION.md.
 *
 * Endpoints used (v = 3 on Cloud, 2 on Data Center):
 *   GET  /rest/api/v/field, /issueLinkType, /issuetype, /status, /priority, /resolution, /myself
 *   GET  /rest/api/3/project/search (Cloud)        GET /rest/api/2/project (Data Center)
 *   POST /rest/api/3/search/jql (Cloud, token-paged)   POST /rest/api/2/search (Data Center, startAt-paged)
 *   POST /rest/api/3/issue/bulkfetch (Cloud)       POST /rest/api/3/jql/parse (Cloud)
 *   GET/PUT /rest/api/v/issue/{key}, POST /rest/api/v/issue, GET /issue/{key}/editmeta
 *   GET/POST /rest/api/v/issue/{key}/transitions, GET/POST /issue/{key}/comment
 *   POST /rest/api/v/issueLink, DELETE /issueLink/{id}
 *   GET  /rest/api/v/user/search, /project/{key}/versions, /project/{key}/components, /filter/{id}
 *   GET  /rest/agile/1.0/board, /board/{id}/configuration, /board/{id}/sprint
 */
import { createHash } from 'node:crypto';
import type {
  Board,
  Comment,
  Component,
  FieldDef,
  Issue,
  IssueDetail,
  IssueType,
  JiraMeta,
  LinkType,
  Named,
  Priority,
  Project,
  Sprint,
  Status,
  User,
  Version,
  WellKnownFields,
} from '../../../shared/types';
import { JiraError } from '../client';
import type { CreateIssueInput, FieldWrites, JiraClient, RequestContext, SearchResult } from '../client';
import {
  andJql,
  buildFieldModel,
  chunk,
  jqlQuote,
  normalizeBoard,
  normalizeComment,
  normalizeComponent,
  normalizeIssue,
  normalizeIssueType,
  normalizeLinkTypes,
  normalizePriorities,
  normalizeProject,
  normalizeResolutions,
  normalizeSprint,
  normalizeStatus,
  normalizeTransitions,
  normalizeUser,
  normalizeVersion,
  requestedFields,
  safeKeys,
  splitOrderBy,
  textToAdf,
  toJiraError,
  toJiraFields,
} from './normalize';
import type { FieldOverrides, Flavor, NormalizeContext } from './normalize';

type Json = Record<string, unknown>;

export interface RestJiraOptions {
  /** e.g. https://jira.example.com or https://example.atlassian.net, with any context path, without a trailing slash. */
  baseUrl: string;
  flavor: Flavor;
  /**
   * The Authorization header value used when a request carries no credential of its own
   * (`RequestContext.credential`). "Basic ..." or "Bearer ...".
   */
  authorization?: string;
  overrides?: FieldOverrides;
  /** Custom fields to expose (ids or names). Omit for all custom fields of supported types. */
  customFields?: string[];
  /** When given, the app sees and touches only these projects, whatever the credential could reach. */
  projects?: string[];
  /** Issue type names treated as epics where Jira does not report a hierarchy level (Data Center). */
  epicTypeNames?: string[];
  /** Levels of issue types above epics, by name: `{ Initiative: 2, Theme: 3 }`. Wins over what Jira reports. */
  hierarchyLevels?: Record<string, number>;
  timeoutMs?: number;
  maxConcurrent?: number;
  /** How many times a rate-limited or briefly unavailable request is retried. */
  maxRetries?: number;
  /** How long reference data (fields, statuses, boards, sprints, projects) is reused. */
  metaTtlMs?: number;
  /** Issues per search page. Cloud allows at most 100 when fields are requested. */
  pageSize?: number;
  /** Most boards to read for the board and sprint lists. */
  maxBoards?: number;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
}

interface Instance {
  fields: FieldDef[];
  wellKnown: WellKnownFields;
  epicLinkField?: string;
  parentLinkField?: string;
  linkTypes: LinkType[];
  issueTypes: IssueType[];
  statuses: Status[];
  priorities: Priority[];
  resolutions: Named[];
  nctx: NormalizeContext;
}

interface RequestOptions {
  query?: Record<string, string | number | undefined>;
  body?: unknown;
}

const KEYS_PER_QUERY = 200;
/** Ceiling for searches the adapter runs on the app's behalf (children of a set of parents). */
const INTERNAL_LIMIT = 5000;
/** The longest the adapter waits before retrying; if Jira asks for longer, the request fails instead. */
const MAX_RETRY_WAIT_MS = 30_000;

export class RestJira implements JiraClient {
  readonly kind = 'rest' as const;
  readonly flavor: Flavor;
  private readonly baseUrl: string;
  private readonly api: string;
  private readonly o: Required<Pick<RestJiraOptions, 'timeoutMs' | 'maxConcurrent' | 'maxRetries' | 'metaTtlMs' | 'pageSize' | 'maxBoards'>>;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly log: (message: string) => void;
  private readonly projects: string[] | null;
  private readonly cache = new Map<string, { at: number; value: Promise<unknown> }>();
  private active = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(private readonly options: RestJiraOptions) {
    this.flavor = options.flavor;
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.api = options.flavor === 'cloud' ? '/rest/api/3' : '/rest/api/2';
    this.o = {
      timeoutMs: options.timeoutMs ?? 30_000,
      maxConcurrent: options.maxConcurrent ?? 6,
      maxRetries: options.maxRetries ?? 3,
      metaTtlMs: options.metaTtlMs ?? 10 * 60_000,
      pageSize: Math.min(options.pageSize ?? (options.flavor === 'cloud' ? 100 : 200), options.flavor === 'cloud' ? 100 : 1000),
      maxBoards: options.maxBoards ?? 100,
    };
    this.fetchImpl = options.fetch ?? fetch;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.log = options.log ?? (() => {});
    this.projects = options.projects?.length ? options.projects.map((p) => p.toUpperCase()) : null;
  }

  // -- reference data -------------------------------------------------------

  async getMeta(ctx: RequestContext): Promise<JiraMeta> {
    const [instance, projects] = await Promise.all([this.instance(ctx), this.projectList(ctx)]);
    return {
      browseUrl: this.baseUrl,
      fields: instance.fields,
      wellKnown: instance.wellKnown,
      linkTypes: instance.linkTypes,
      issueTypes: instance.issueTypes,
      statuses: instance.statuses,
      priorities: instance.priorities,
      resolutions: instance.resolutions,
      projects,
    };
  }

  /** The user behind a credential, with their groups. Used by the auth providers. */
  async whoAmI(credential?: string): Promise<User> {
    const raw = await this.request<Json>(credential, 'GET', `${this.api}/myself`, { query: { expand: 'groups' } });
    const user = normalizeUser(raw, this.flavor);
    if (!user) throw new JiraError('Jira did not say who this credential belongs to.', 401);
    return user;
  }

  /** Looks a user up by id (accountId on Cloud, username on Data Center), or by e-mail address on Cloud. */
  async findUser(credential: string | undefined, idOrEmail: string): Promise<User | null> {
    const wanted = idOrEmail.trim();
    if (!wanted) return null;
    try {
      if (this.flavor === 'datacenter') {
        const raw = await this.request<Json>(credential, 'GET', `${this.api}/user`, { query: { username: wanted, expand: 'groups' } });
        return normalizeUser(raw, this.flavor);
      }
      if (!wanted.includes('@')) {
        const raw = await this.request<Json>(credential, 'GET', `${this.api}/user`, { query: { accountId: wanted, expand: 'groups' } });
        return normalizeUser(raw, this.flavor);
      }
      const found = await this.request<Json[]>(credential, 'GET', `${this.api}/user/search`, { query: { query: wanted, maxResults: 5 } });
      const exact = found.find((u) => String(u.emailAddress ?? '').toLowerCase() === wanted.toLowerCase()) ?? (found.length === 1 ? found[0] : undefined);
      if (!exact) return null;
      const raw = await this.request<Json>(credential, 'GET', `${this.api}/user`, { query: { accountId: String(exact.accountId), expand: 'groups' } });
      return normalizeUser(raw, this.flavor);
    } catch (err) {
      if (err instanceof JiraError && err.status === 404) return null;
      throw err;
    }
  }

  async searchUsers(ctx: RequestContext, query: string): Promise<User[]> {
    const q = query.trim();
    const raw =
      this.flavor === 'cloud'
        ? await this.request<Json[]>(ctx.credential, 'GET', `${this.api}/user/search`, { query: { query: q, maxResults: 50 } })
        : // On Data Center "." matches every user, which serves as the default list.
          await this.request<Json[]>(ctx.credential, 'GET', `${this.api}/user/search`, { query: { username: q || '.', maxResults: 50 } });
    return (Array.isArray(raw) ? raw : [])
      .filter((u) => u.active !== false && (u.accountType === undefined || u.accountType === 'atlassian'))
      .map((u) => normalizeUser(u, this.flavor))
      .filter((u): u is User => u !== null);
  }

  async getBoards(ctx: RequestContext): Promise<Board[]> {
    return this.cached(`boards:${this.authKey(ctx.credential)}`, async () => {
      const raw: Json[] = [];
      const scopes: (string | undefined)[] = this.projects ?? [undefined];
      for (const project of scopes) {
        try {
          for (let startAt = 0; raw.length < this.o.maxBoards; ) {
            const page = await this.request<Json>(ctx.credential, 'GET', '/rest/agile/1.0/board', {
              query: { startAt, maxResults: 50, projectKeyOrId: project },
            });
            const values = Array.isArray(page.values) ? (page.values as Json[]) : [];
            raw.push(...values);
            startAt += values.length;
            if (page.isLast !== false || !values.length) break;
          }
        } catch (err) {
          // Without Jira Software (or without access to it) there are simply no boards; the rest of the app still works.
          if (!(err instanceof JiraError) || ![400, 403, 404].includes(err.status)) throw err;
          this.log(`Boards could not be listed${project ? ` for ${project}` : ''}: ${err.message}`);
        }
      }
      const unique = [...new Map(raw.map((b) => [String(b.id), b])).values()].slice(0, this.o.maxBoards);
      const boards = await Promise.all(
        unique.map(async (b) => {
          try {
            const config = await this.request<Json>(ctx.credential, 'GET', `/rest/agile/1.0/board/${encodeURIComponent(String(b.id))}/configuration`);
            const filterId = (config.filter as Json | undefined)?.id;
            if (filterId === undefined) return null;
            const filter = await this.request<Json>(ctx.credential, 'GET', `${this.api}/filter/${encodeURIComponent(String(filterId))}`);
            return normalizeBoard(b, String(filter.jql ?? ''));
          } catch {
            // A board whose filter this user cannot read is of no use as a source of issues.
            return null;
          }
        }),
      );
      return boards.filter((b): b is Board => b !== null);
    });
  }

  async getSprints(ctx: RequestContext): Promise<Sprint[]> {
    return this.cached(`sprints:${this.authKey(ctx.credential)}`, async () => {
      const boards = (await this.getBoards(ctx)).filter((b) => b.type === 'scrum');
      const perBoard = await Promise.all(
        boards.map(async (board) => {
          const out: Sprint[] = [];
          try {
            for (let startAt = 0; out.length < 300; ) {
              const page = await this.request<Json>(ctx.credential, 'GET', `/rest/agile/1.0/board/${encodeURIComponent(board.id)}/sprint`, {
                query: { startAt, maxResults: 50 },
              });
              const values = Array.isArray(page.values) ? page.values : [];
              for (const v of values) {
                const sprint = normalizeSprint(v);
                if (sprint) out.push({ ...sprint, boardId: sprint.boardId ?? board.id });
              }
              startAt += values.length;
              if (page.isLast !== false || !values.length) break;
            }
          } catch {
            // Boards without sprint support answer with an error; they simply have no sprints.
          }
          return out;
        }),
      );
      return [...new Map(perBoard.flat().map((s) => [s.id, s])).values()];
    });
  }

  async getVersions(ctx: RequestContext, projectKey: string): Promise<Version[]> {
    this.assertProject(projectKey);
    const raw = await this.request<unknown[]>(ctx.credential, 'GET', `${this.api}/project/${encodeURIComponent(projectKey)}/versions`);
    return (Array.isArray(raw) ? raw : []).map((v) => normalizeVersion(v, projectKey)).filter((v): v is Version => v !== null);
  }

  async getComponents(ctx: RequestContext, projectKey: string): Promise<Component[]> {
    this.assertProject(projectKey);
    const raw = await this.request<unknown[]>(ctx.credential, 'GET', `${this.api}/project/${encodeURIComponent(projectKey)}/components`);
    return (Array.isArray(raw) ? raw : []).map((c) => normalizeComponent(c, projectKey)).filter((c): c is Component => c !== null);
  }

  // -- reading issues -------------------------------------------------------

  async search(ctx: RequestContext, jql: string, limit = 1000): Promise<SearchResult> {
    const { nctx } = await this.instance(ctx);
    const { issues, more } = await this.runSearch(ctx, this.scoped(jql), Math.max(1, limit), requestedFields(nctx), true);
    return { issues: issues.map((i) => normalizeIssue(i, nctx)), truncated: more };
  }

  async getIssues(ctx: RequestContext, keys: string[]): Promise<Issue[]> {
    const wanted = safeKeys(keys).filter((k) => this.inScope(k));
    if (!wanted.length) return [];
    const { nctx } = await this.instance(ctx);
    const fields = requestedFields(nctx);
    const raw: Json[] = [];
    if (this.flavor === 'cloud') {
      // Bulk fetch reports unknown keys beside the issues it found instead of failing the request.
      for (const part of chunk(wanted, 100)) {
        const page = await this.request<Json>(ctx.credential, 'POST', `${this.api}/issue/bulkfetch`, { body: { issueIdsOrKeys: part, fields } });
        if (Array.isArray(page.issues)) raw.push(...(page.issues as Json[]));
      }
    } else {
      // With validation on, one unknown key fails the whole search; with it off, unknown keys just match nothing.
      for (const part of chunk(wanted, KEYS_PER_QUERY)) {
        const page = await this.runSearch(ctx, `key in (${part.join(', ')})`, part.length, fields, false);
        raw.push(...page.issues);
      }
    }
    return raw.map((i) => normalizeIssue(i, nctx)).filter((i) => this.inScope(i.key));
  }

  async matchKeys(ctx: RequestContext, jql: string, keys: string[]): Promise<string[]> {
    const { where } = splitOrderBy(jql);
    let wanted = safeKeys(keys).filter((k) => this.inScope(k));
    if (!wanted.length) {
      // Still owe the caller an error for invalid JQL.
      const errors = await this.validateJql(ctx, jql);
      if (errors.length) throw new JiraError(errors.join(' '), 400);
      return [];
    }
    const matched = new Set<string>();
    const run = async (candidates: string[]) => {
      for (const part of chunk(candidates, KEYS_PER_QUERY)) {
        const clause = `key in (${part.join(', ')})`;
        const query = where ? `(${where}) AND ${clause}` : clause;
        const page = await this.runSearch(ctx, query, part.length, ['summary'], true);
        for (const issue of page.issues) matched.add(String(issue.key));
      }
    };
    try {
      await run(wanted);
    } catch (err) {
      if (!(err instanceof JiraError) || err.status !== 400) throw err;
      // Either the JQL is wrong, or a key no longer exists (Jira rejects unknown keys in "key in").
      const errors = await this.validateJql(ctx, jql);
      if (errors.length) throw new JiraError(errors.join(' '), 400);
      const existing = new Set((await this.getIssues(ctx, wanted)).map((i) => i.key));
      wanted = wanted.filter((k) => existing.has(k));
      matched.clear();
      await run(wanted);
    }
    return keys.filter((k) => matched.has(k));
  }

  async getChildren(ctx: RequestContext, parentKeys: string[]): Promise<Issue[]> {
    const parents = safeKeys(parentKeys).filter((k) => this.inScope(k));
    if (!parents.length) return [];
    const instance = await this.instance(ctx);
    const fields = requestedFields(instance.nctx);
    const raw: Json[] = [];
    for (const part of chunk(parents, 100)) {
      const list = part.join(', ');
      let jql: string;
      if (this.flavor === 'cloud') jql = `parent in (${list})`;
      else {
        // Data Center keeps the parent in three places: Epic Link (issues in epics), Parent Link (epics and higher), parent (sub-tasks).
        const clauses = [instance.epicLinkField, instance.parentLinkField]
          .filter((id): id is string => Boolean(id))
          .map((id) => `cf[${id.replace('customfield_', '')}] in (${list})`);
        jql = [...clauses, `parent in (${list})`].join(' OR ');
      }
      // Validation is off on Data Center: "Epic Link in (KEY)" is an error when KEY is not an epic.
      const page = await this.runSearch(ctx, this.scoped(jql), INTERNAL_LIMIT, fields, this.flavor === 'cloud');
      if (page.more) this.log(`More than ${INTERNAL_LIMIT} child issues under ${part.length} parents; the rest are not shown.`);
      raw.push(...page.issues);
    }
    const wanted = new Set(parents);
    const seen = new Set<string>();
    return raw
      .map((i) => normalizeIssue(i, instance.nctx))
      .filter((i) => {
        const parent = i.fields.parent as { key: string } | null;
        if (!parent || !wanted.has(parent.key) || seen.has(i.key)) return false;
        seen.add(i.key);
        return true;
      });
  }

  async getIssueDetail(ctx: RequestContext, key: string): Promise<IssueDetail> {
    this.assertIssue(key);
    const path = `${this.api}/issue/${encodeURIComponent(key)}`;
    const [issue, transitions, comments] = await Promise.all([
      this.fetchIssue(ctx, key),
      this.request<Json>(ctx.credential, 'GET', `${path}/transitions`),
      this.request<Json>(ctx.credential, 'GET', `${path}/comment`, { query: { maxResults: 100, orderBy: 'created' } }),
    ]);
    const list = Array.isArray(comments.comments) ? comments.comments : [];
    return {
      ...issue,
      comments: list.map((c) => normalizeComment(c, this.flavor)).filter((c): c is Comment => c !== null),
      transitions: normalizeTransitions(transitions),
    };
  }

  async validateJql(ctx: RequestContext, jql: string): Promise<string[]> {
    if (!jql.trim()) return [];
    try {
      if (this.flavor === 'cloud') {
        const res = await this.request<Json>(ctx.credential, 'POST', `${this.api}/jql/parse`, { query: { validation: 'strict' }, body: { queries: [jql] } });
        const first = Array.isArray(res.queries) ? (res.queries[0] as Json | undefined) : undefined;
        return Array.isArray(first?.errors) ? first.errors.map(String) : [];
      }
      await this.request<Json>(ctx.credential, 'POST', `${this.api}/search`, { body: { jql, maxResults: 0, fields: ['summary'], validateQuery: true } });
      return [];
    } catch (err) {
      if (err instanceof JiraError && err.status === 400) return [err.message];
      throw err;
    }
  }

  // -- writing --------------------------------------------------------------

  async createIssue(ctx: RequestContext, input: CreateIssueInput): Promise<Issue> {
    this.assertProject(input.projectKey);
    const instance = await this.instance(ctx);
    const type = instance.issueTypes.find((t) => t.id === input.issueTypeId);
    if (!type) throw new JiraError(`Issue type ${input.issueTypeId} does not exist.`, 400);
    if (!String(input.fields.summary ?? '').trim()) throw new JiraError('Summary is required.', 400);
    if (type.subtask && !input.fields.parent) throw new JiraError('A sub-task needs a parent issue.', 400);
    const fields = toJiraFields(input.fields, {
      flavor: this.flavor,
      fields: instance.fields,
      epicLinkField: instance.epicLinkField,
      parentLinkField: instance.parentLinkField,
      subtask: type.subtask,
      level: type.level,
      creating: true,
    });
    // Data Center requires an Epic Name when creating an epic.
    const epicName = instance.wellKnown.epicName;
    if (this.flavor === 'datacenter' && type.level === 1 && epicName && fields[epicName] === undefined) {
      fields[epicName] = String(input.fields.summary).trim();
    }
    const body = { fields: { ...fields, project: { key: input.projectKey }, issuetype: { id: input.issueTypeId } } };
    const created = await this.request<Json>(ctx.credential, 'POST', `${this.api}/issue`, { body });
    return this.fetchIssue(ctx, String(created.key));
  }

  async updateIssue(ctx: RequestContext, key: string, writes: FieldWrites): Promise<Issue> {
    this.assertIssue(key);
    const instance = await this.instance(ctx);
    let subtask = false;
    let level = 0;
    if ('parent' in writes && this.flavor === 'datacenter') {
      // Which field holds the parent depends on what kind of issue this is.
      const raw = await this.request<Json>(ctx.credential, 'GET', `${this.api}/issue/${encodeURIComponent(key)}`, { query: { fields: 'issuetype' } });
      const type = normalizeIssueType((raw.fields as Json | undefined)?.issuetype, instance.nctx.issueTypeRules);
      subtask = type?.subtask === true;
      level = type?.level ?? 0;
    }
    const fields = toJiraFields(writes, {
      flavor: this.flavor,
      fields: instance.fields,
      epicLinkField: instance.epicLinkField,
      parentLinkField: instance.parentLinkField,
      subtask,
      level,
    });
    if (Object.keys(fields).length) {
      await this.request(ctx.credential, 'PUT', `${this.api}/issue/${encodeURIComponent(key)}`, { body: { fields } });
    }
    return this.fetchIssue(ctx, key);
  }

  async transitionIssue(ctx: RequestContext, key: string, transitionId: string): Promise<Issue> {
    this.assertIssue(key);
    await this.request(ctx.credential, 'POST', `${this.api}/issue/${encodeURIComponent(key)}/transitions`, { body: { transition: { id: transitionId } } });
    return this.fetchIssue(ctx, key);
  }

  async createLink(ctx: RequestContext, typeId: string, sourceKey: string, targetKey: string): Promise<void> {
    this.assertIssue(sourceKey);
    this.assertIssue(targetKey);
    if (sourceKey === targetKey) throw new JiraError('An issue cannot be linked to itself.', 400);
    // In Jira's request the source of a link ("source blocks target") is called the INWARD issue:
    // afterwards the source lists the target under `outwardIssue`. The contract suite checks this direction.
    await this.request(ctx.credential, 'POST', `${this.api}/issueLink`, {
      body: { type: { id: typeId }, inwardIssue: { key: sourceKey }, outwardIssue: { key: targetKey } },
    });
  }

  async deleteLink(ctx: RequestContext, linkId: string): Promise<void> {
    if (this.projects) {
      // A link id says nothing about its issues, so look before deleting: both ends must be in the allowed projects.
      const link = await this.request<Json>(ctx.credential, 'GET', `${this.api}/issueLink/${encodeURIComponent(linkId)}`);
      const ends = [link.inwardIssue, link.outwardIssue].map((end) => String((end as Json | undefined)?.key ?? ''));
      if (!ends.every((key) => key && this.inScope(key))) throw new JiraError('That link does not exist or you do not have permission to see it.', 404);
    }
    await this.request(ctx.credential, 'DELETE', `${this.api}/issueLink/${encodeURIComponent(linkId)}`);
  }

  async addComment(ctx: RequestContext, key: string, body: string): Promise<Comment> {
    this.assertIssue(key);
    const text = body.trim();
    if (!text) throw new JiraError('A comment cannot be empty.', 400);
    const raw = await this.request<Json>(ctx.credential, 'POST', `${this.api}/issue/${encodeURIComponent(key)}/comment`, {
      body: { body: this.flavor === 'cloud' ? textToAdf(text) : text },
    });
    const comment = normalizeComment(raw, this.flavor);
    if (!comment) throw new JiraError('Jira accepted the comment but did not return it.', 502);
    return comment;
  }

  // -- internals: data ------------------------------------------------------

  /** Field definitions and reference data shared by everyone; loaded with whichever credential asks first. */
  private instance(ctx: RequestContext): Promise<Instance> {
    return this.cached('instance', async () => {
      const get = <T>(path: string) => this.request<T>(ctx.credential, 'GET', `${this.api}${path}`);
      const [rawFields, rawLinkTypes, rawTypes, rawStatuses, rawPriorities, rawResolutions] = await Promise.all([
        get<unknown>('/field'),
        get<unknown>('/issueLinkType').catch(() => ({ issueLinkTypes: [] })), // 404 when issue linking is switched off
        get<unknown[]>('/issuetype'),
        get<unknown[]>('/status'),
        get<unknown[]>('/priority'),
        get<unknown[]>('/resolution'),
      ]);
      const model = buildFieldModel(rawFields, {
        flavor: this.flavor,
        overrides: this.options.overrides,
        customFields: this.options.customFields,
      });
      for (const warning of model.warnings) this.log(warning);
      const issueTypeRules = {
        flavor: this.flavor,
        epicTypeNames: (this.options.epicTypeNames ?? ['Epic']).map((n) => n.toLowerCase()),
        levelByName: Object.fromEntries(Object.entries(this.options.hierarchyLevels ?? {}).map(([name, level]) => [name.toLowerCase(), level])),
      };
      const issueTypes = (Array.isArray(rawTypes) ? rawTypes : []).map((t) => normalizeIssueType(t, issueTypeRules)).filter((t): t is IssueType => t !== null);
      // The Parent Link is read and searched only where levels above epics are configured, so that an
      // instance without them asks Jira exactly what it did before.
      const hasHigherLevels = issueTypes.some((t) => t.level >= 2);
      const parentLinkField = hasHigherLevels ? model.parentLinkField : undefined;
      if (this.flavor === 'datacenter' && hasHigherLevels && !parentLinkField) {
        this.log('Issue types above epics are configured, but Jira has no "Parent Link" field. Their children cannot be found; set JIRA_FIELD_PARENT_LINK, or connect the levels with an issue link and a "Linked issues" rule.');
      }
      const priorities = normalizePriorities(rawPriorities);
      const instance: Instance = {
        fields: model.fields,
        wellKnown: model.wellKnown,
        epicLinkField: model.epicLinkField,
        parentLinkField,
        linkTypes: normalizeLinkTypes(rawLinkTypes),
        issueTypes,
        statuses: (Array.isArray(rawStatuses) ? rawStatuses : []).map(normalizeStatus).filter((s): s is Status => s !== null),
        priorities,
        resolutions: normalizeResolutions(rawResolutions),
        nctx: {
          flavor: this.flavor,
          fields: model.fields,
          epicLinkField: model.epicLinkField,
          parentLinkField,
          issueTypeRules,
          priorityRanks: new Map(priorities.map((p) => [p.id, p.rank])),
        },
      };
      await this.loadOptions(ctx, instance);
      return instance;
    });
  }

  /**
   * Fills in the allowed values of option fields. Jira has no single endpoint for this that works for
   * ordinary users on both flavors, so the edit screens of a few recent issues are sampled instead
   * (`/issue/{key}/editmeta`). Best effort: a field whose values cannot be found simply offers none.
   */
  private async loadOptions(ctx: RequestContext, instance: Instance): Promise<void> {
    const optionFields = instance.fields.filter((f) => f.kind === 'option' && f.custom);
    if (!optionFields.length) return;
    const found = new Map<string, Map<string, string>>();
    try {
      const projects = (this.projects ?? (await this.projectList(ctx)).map((p) => p.key)).slice(0, 5);
      await Promise.all(
        projects.map(async (project) => {
          const page = await this.runSearch(ctx, `project = ${jqlQuote(project)} ORDER BY updated DESC`, 3, ['issuetype'], true);
          for (const issue of page.issues) {
            const meta = await this.request<Json>(ctx.credential, 'GET', `${this.api}/issue/${encodeURIComponent(String(issue.key))}/editmeta`);
            const fields = (meta.fields ?? {}) as Record<string, Json>;
            for (const def of optionFields) {
              const allowed = fields[def.id]?.allowedValues;
              if (!Array.isArray(allowed)) continue;
              const values = found.get(def.id) ?? new Map<string, string>();
              for (const v of allowed as Json[]) if (v && v.id !== undefined) values.set(String(v.id), String(v.value ?? v.name ?? v.id));
              found.set(def.id, values);
            }
          }
        }),
      );
    } catch (err) {
      this.log(`Could not read the allowed values of select fields: ${err instanceof Error ? err.message : String(err)}`);
    }
    for (const def of optionFields) {
      const values = found.get(def.id);
      if (values) def.options = [...values].map(([id, name]) => ({ id, name }));
    }
  }

  private projectList(ctx: RequestContext): Promise<Project[]> {
    return this.cached(`projects:${this.authKey(ctx.credential)}`, async () => {
      const raw: unknown[] = [];
      if (this.flavor === 'cloud') {
        for (let startAt = 0; raw.length < 2000; ) {
          const page = await this.request<Json>(ctx.credential, 'GET', `${this.api}/project/search`, { query: { startAt, maxResults: 50 } });
          const values = Array.isArray(page.values) ? page.values : [];
          raw.push(...values);
          startAt += values.length;
          if (page.isLast !== false || !values.length) break;
        }
      } else {
        raw.push(...(await this.request<unknown[]>(ctx.credential, 'GET', `${this.api}/project`)));
      }
      return raw
        .map((p) => normalizeProject(p, this.flavor))
        .filter((p): p is Project => p !== null && (!this.projects || this.projects.includes(p.key.toUpperCase())));
    });
  }

  private async fetchIssue(ctx: RequestContext, key: string): Promise<Issue> {
    const { nctx } = await this.instance(ctx);
    const raw = await this.request<Json>(ctx.credential, 'GET', `${this.api}/issue/${encodeURIComponent(key)}`, {
      query: { fields: requestedFields(nctx).join(',') },
    });
    const issue = normalizeIssue(raw, nctx);
    // An old key of a moved issue resolves to its new home, which may be out of scope.
    this.assertIssue(issue.key);
    return issue;
  }

  /** Runs one JQL query through as many pages as needed. Returns raw issues. */
  private async runSearch(
    ctx: RequestContext,
    jql: string,
    limit: number,
    fields: string[],
    validate: boolean,
  ): Promise<{ issues: Json[]; more: boolean }> {
    const issues: Json[] = [];
    if (this.flavor === 'cloud') {
      let token: string | undefined;
      do {
        const page: Json = await this.request<Json>(ctx.credential, 'POST', `${this.api}/search/jql`, {
          body: { jql, maxResults: Math.min(this.o.pageSize, limit - issues.length), fields, ...(token ? { nextPageToken: token } : {}) },
        });
        const batch = Array.isArray(page.issues) ? (page.issues as Json[]) : [];
        issues.push(...batch);
        token = typeof page.nextPageToken === 'string' && page.nextPageToken ? page.nextPageToken : undefined;
        if (!batch.length) break;
      } while (token && issues.length < limit);
      return { issues: issues.slice(0, limit), more: Boolean(token) };
    }
    let total = Infinity;
    for (let startAt = 0; issues.length < limit && startAt < total; ) {
      const page = await this.request<Json>(ctx.credential, 'POST', `${this.api}/search`, {
        body: { jql, startAt, maxResults: Math.min(this.o.pageSize, limit - issues.length), fields, validateQuery: validate },
      });
      const batch = Array.isArray(page.issues) ? (page.issues as Json[]) : [];
      issues.push(...batch);
      total = typeof page.total === 'number' ? page.total : startAt + batch.length;
      // The server may return fewer than asked for (jira.search.views.default.max), so advance by what came back.
      startAt += batch.length;
      if (!batch.length) break;
    }
    return { issues: issues.slice(0, limit), more: total > issues.length };
  }

  // -- internals: scope -----------------------------------------------------

  private scoped(jql: string): string {
    if (!this.projects) return jql;
    return andJql(jql, `project in (${this.projects.map(jqlQuote).join(', ')})`);
  }

  private inScope(issueKey: string): boolean {
    if (!this.projects) return true;
    return this.projects.includes(issueKey.slice(0, issueKey.lastIndexOf('-')).toUpperCase());
  }

  private assertIssue(issueKey: string): void {
    if (!this.inScope(issueKey)) throw new JiraError(`Issue ${issueKey} does not exist or you do not have permission to see it.`, 404);
  }

  private assertProject(projectKey: string): void {
    if (this.projects && !this.projects.includes(projectKey.toUpperCase())) {
      throw new JiraError(`Project ${projectKey} does not exist or you do not have permission to see it.`, 404);
    }
  }

  // -- internals: HTTP ------------------------------------------------------

  /** Cache keys must not hold the credential itself. */
  private authKey(credential: string | undefined): string {
    const value = credential ?? this.options.authorization ?? '';
    return createHash('sha256').update(value).digest('hex').slice(0, 16);
  }

  private cached<T>(key: string, load: () => Promise<T>): Promise<T> {
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < this.o.metaTtlMs) return hit.value as Promise<T>;
    const value = load();
    this.cache.set(key, { at: Date.now(), value });
    // A failed load must not be remembered.
    value.catch(() => {
      if (this.cache.get(key)?.value === value) this.cache.delete(key);
    });
    if (this.cache.size > 500) {
      const oldest = [...this.cache].sort((a, b) => a[1].at - b[1].at)[0];
      if (oldest) this.cache.delete(oldest[0]);
    }
    return value;
  }

  /** Drops cached reference data, e.g. after an admin changes fields in Jira. */
  clearCache(): void {
    this.cache.clear();
  }

  private async acquire(): Promise<void> {
    if (this.active < this.o.maxConcurrent) {
      this.active++;
      return;
    }
    await new Promise<void>((resolve) => this.waiting.push(resolve));
  }

  private release(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.active--;
  }

  private async request<T>(credential: string | undefined, method: string, path: string, options: RequestOptions = {}): Promise<T> {
    const authorization = credential ?? this.options.authorization;
    if (!authorization) throw new JiraError('No Jira credential is available for this request.', 401);
    const url = new URL(this.baseUrl + path);
    for (const [name, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined) url.searchParams.set(name, String(value));
    }
    const headers: Record<string, string> = { accept: 'application/json', authorization };
    if (options.body !== undefined) headers['content-type'] = 'application/json';
    const idempotent = method === 'GET';

    await this.acquire();
    try {
      for (let attempt = 0; ; attempt++) {
        let res: Response;
        try {
          res = await this.fetchImpl(url, {
            method,
            headers,
            ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
            // A redirect here is almost always a sign-in page; following it would only fetch HTML.
            redirect: 'manual',
            signal: AbortSignal.timeout(this.o.timeoutMs),
          });
        } catch (err) {
          if (idempotent && attempt < 1) continue;
          const timedOut = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
          // The underlying reason (ECONNREFUSED, a certificate error, ...) is what tells people what to fix.
          const cause = (err as { cause?: { code?: string; message?: string } }).cause;
          const why = cause?.code ?? cause?.message;
          const reason = timedOut ? `did not answer within ${Math.round(this.o.timeoutMs / 1000)} seconds` : `cannot be reached${why ? ` (${why})` : ''}`;
          throw new JiraError(`Jira ${reason}. ${method} ${url.pathname}`, 502);
        }
        // 429 means the request was not processed, so any method may be retried. Outages are retried for reads only.
        const retryable = res.status === 429 || (idempotent && (res.status === 502 || res.status === 503 || res.status === 504));
        if (retryable && attempt < this.o.maxRetries) {
          // Never sooner than Jira asks (Retry-After), and backing off further on each repeat.
          const header = Number(res.headers.get('retry-after'));
          const asked = Number.isFinite(header) && header > 0 ? header * 1000 : 0;
          await res.body?.cancel().catch(() => {});
          if (asked > MAX_RETRY_WAIT_MS) {
            // An hourly quota is used up: retrying early would only add to the load.
            throw new JiraError(`Jira is limiting requests from this account. Try again in about ${Math.ceil(asked / 60_000)} minutes.`, 502);
          }
          await this.sleep(Math.min(Math.max(asked, 1000 * 2 ** attempt), MAX_RETRY_WAIT_MS));
          continue;
        }
        if (res.status >= 300 && res.status < 400) {
          throw new JiraError('Jira answered with a redirect, which usually means the credential was not accepted and a sign-in page was offered instead.', 401);
        }
        const text = res.status === 204 ? '' : await res.text();
        let data: unknown = text;
        if (text) {
          try {
            data = JSON.parse(text);
          } catch {
            // Left as text; an HTML error page is summarised by toJiraError.
          }
        }
        if (!res.ok) throw toJiraError(res.status, data, `Jira answered ${res.status} to ${method} ${url.pathname}.`);
        return (text ? data : undefined) as T;
      }
    } finally {
      this.release();
    }
  }
}
