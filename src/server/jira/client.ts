/**
 * The single boundary between this application and Jira.
 *
 * Every read from and write to Jira goes through a JiraClient. The app ships
 * with a mock implementation (./mock) so it runs with no Jira at all; connecting
 * a real Jira means implementing this interface (see ./rest and docs/JIRA_INTEGRATION.md)
 * and nothing else.
 *
 * Contract rules every implementation must follow:
 *  - Return values are normalized exactly as documented on `Issue` in shared/types.ts.
 *  - Act as `ctx.user`: only return issues that user may browse, and reject writes
 *    that user may not make with a JiraError carrying a readable message.
 *  - Never throw for "not found" in bulk reads; omit the missing issues instead.
 */
import type {
  Board,
  Comment,
  Component,
  Issue,
  IssueDetail,
  JiraMeta,
  Sprint,
  User,
  Version,
} from '../../shared/types';

export interface RequestContext {
  /** The person making the request. */
  user: User;
  /** Per-user Jira credential for adapters that act with the user's own identity (token, cookie, ...). */
  credential?: string;
}

export class JiraError extends Error {
  constructor(
    message: string,
    /** HTTP-style status: 400 bad input (e.g. invalid JQL), 403 not permitted, 404 missing. */
    readonly status: number = 400,
  ) {
    super(message);
    this.name = 'JiraError';
  }
}

export interface SearchResult {
  issues: Issue[];
  /** True when more issues matched than were returned. */
  truncated: boolean;
}

/**
 * Field values in "write form", keyed by field id. Write form is deliberately flat
 * so callers never build Jira payloads:
 *   string/text -> string | null         number -> number | null
 *   duration -> seconds | null           date -> 'YYYY-MM-DD' | null
 *   user -> user id | null               option/priority/resolution -> id | null
 *   version/component (array) -> ids     sprint (array) -> sprint ids
 *   label (array) -> string[]            parent -> issue key | null
 * Array fields are always written as a complete array (empty to clear). Jira's
 * sprint field accepts a single sprint; when several ids are given, use the last.
 * Status is not written here; use transitionIssue. Links use createLink/deleteLink.
 */
export type FieldWrites = Record<string, unknown>;

export interface CreateIssueInput {
  projectKey: string;
  issueTypeId: string;
  fields: FieldWrites;
}

export interface JiraClient {
  readonly kind: 'mock' | 'rest';

  /** Field definitions and reference data. May be cached by the implementation. */
  getMeta(ctx: RequestContext): Promise<JiraMeta>;

  /** Runs a JQL search, honouring ORDER BY. `limit` defaults to 1000. Throws JiraError(400) on invalid JQL. */
  search(ctx: RequestContext, jql: string, limit?: number): Promise<SearchResult>;

  /** Fetches issues by key. Keys the user cannot see, or that do not exist, are omitted. */
  getIssues(ctx: RequestContext, keys: string[]): Promise<Issue[]>;

  /** Returns the subset of `keys` that match `jql`. Throws JiraError(400) on invalid JQL. */
  matchKeys(ctx: RequestContext, jql: string, keys: string[]): Promise<string[]>;

  /**
   * All issues whose normalized `parent` is one of `parentKeys`: sub-tasks of those
   * issues and, for epics, the issues in the epic. Any order.
   */
  getChildren(ctx: RequestContext, parentKeys: string[]): Promise<Issue[]>;

  /** One issue with comments and the transitions available to the user. */
  getIssueDetail(ctx: RequestContext, key: string): Promise<IssueDetail>;

  createIssue(ctx: RequestContext, input: CreateIssueInput): Promise<Issue>;

  /** Updates fields (write form) and returns the issue as it is afterwards. */
  updateIssue(ctx: RequestContext, key: string, fields: FieldWrites): Promise<Issue>;

  transitionIssue(ctx: RequestContext, key: string, transitionId: string): Promise<Issue>;

  /** Creates a link "sourceKey <type.outward> targetKey". */
  createLink(ctx: RequestContext, typeId: string, sourceKey: string, targetKey: string): Promise<void>;

  deleteLink(ctx: RequestContext, linkId: string): Promise<void>;

  addComment(ctx: RequestContext, key: string, body: string): Promise<Comment>;

  /** Users matching a name fragment, for assignee pickers. An empty query returns a default list. */
  searchUsers(ctx: RequestContext, query: string): Promise<User[]>;

  getBoards(ctx: RequestContext): Promise<Board[]>;
  getSprints(ctx: RequestContext): Promise<Sprint[]>;
  getVersions(ctx: RequestContext, projectKey: string): Promise<Version[]>;
  getComponents(ctx: RequestContext, projectKey: string): Promise<Component[]>;

  /** Returns error messages for a JQL string; empty when it is valid. */
  validateJql(ctx: RequestContext, jql: string): Promise<string[]>;
}
