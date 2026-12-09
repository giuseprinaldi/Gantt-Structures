/**
 * Typed wrappers around the server's HTTP API.
 */
import type {
  BulkUpdateResponse,
  CreateStructureRequest,
  GanttPatch,
  HistoryEntry,
  HistoryResponse,
  IssueUpdate,
  OpsResponse,
  StructureOp,
  UpdateStructureRequest,
} from '../shared/api';
import type {
  Board,
  ColumnSpec,
  Comment,
  Component,
  ForestPayload,
  Issue,
  IssueDetail,
  JiraMeta,
  Session,
  Sprint,
  StructureDoc,
  StructureSummary,
  User,
  Version,
  ViewDoc,
} from '../shared/types';

const USER_KEY = 'lace.mockUser';

export function mockUserId(): string | null {
  try {
    return localStorage.getItem(USER_KEY);
  } catch {
    return null;
  }
}

export function setMockUserId(id: string): void {
  try {
    localStorage.setItem(USER_KEY, id);
  } catch {
    // Storage unavailable: the choice lasts until reload.
  }
}

export class ApiFailure extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

/** Where to send the browser when the server says the session has ended; set once the session is known. */
let signInPath: string | null = null;
export function setSignInPath(path: string | null): void {
  signInPath = path;
}

/** Ends the session on the server and returns to the sign-in page. */
export async function signOut(): Promise<void> {
  const target = signInPath ?? '/';
  try {
    await fetch('/auth/logout', { method: 'POST' });
  } finally {
    window.location.assign(target);
  }
}

async function request<T>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
  const user = mockUserId();
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(user ? { 'x-lace-user': user } : {}),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch {
    throw new ApiFailure('The server cannot be reached. Check that it is running, then try again.', 0);
  }
  if (res.status === 304) return undefined as T;
  const text = await res.text();
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : undefined;
  } catch {
    data = undefined;
  }
  if (res.status === 401 && signInPath) {
    // The session ended. The sign-in page brings the person back to where they were.
    window.location.assign(signInPath + window.location.hash);
    throw new ApiFailure('Your session has ended. Taking you to sign in.', 401);
  }
  if (!res.ok) {
    const message = (data as { error?: string } | undefined)?.error ?? `The request failed (${res.status}).`;
    throw new ApiFailure(message, res.status);
  }
  return data as T;
}

const get = <T>(path: string) => request<T>('GET', path);
const post = <T>(path: string, body: unknown = {}) => request<T>('POST', path, body);

export const api = {
  session: () => get<Session>('/session'),
  meta: () => get<JiraMeta>('/meta'),

  structures: () => get<StructureSummary[]>('/structures'),
  createStructure: (req: CreateStructureRequest) => post<StructureDoc>('/structures', req),
  updateStructure: (id: string, patch: UpdateStructureRequest) => request<StructureDoc>('PATCH', `/structures/${id}`, patch),
  deleteStructure: (id: string) => request<void>('DELETE', `/structures/${id}`),
  copyStructure: (id: string, name?: string) => post<StructureDoc>(`/structures/${id}/copy`, { name }),
  setFavorite: (id: string, favorite: boolean) => post<void>(`/structures/${id}/favorite`, { favorite }),
  /** Resolves to undefined when the forest has not changed since `etag`. */
  forest: (id: string, etag?: string) =>
    request<ForestPayload | undefined>('GET', `/structures/${id}/forest`, undefined, etag ? { 'if-none-match': `"${etag}"` } : {}),
  ops: (id: string, ops: StructureOp[], history = true) => post<OpsResponse>(`/structures/${id}/ops`, history ? { ops } : { ops, history: false }),
  patchGantt: (id: string, patch: GanttPatch) => request<StructureDoc>('PATCH', `/structures/${id}/gantt`, patch),
  history: (id: string) => get<HistoryResponse>(`/structures/${id}/history`),
  undo: (id: string) => post<HistoryEntry>(`/structures/${id}/undo`),
  redo: (id: string) => post<HistoryEntry>(`/structures/${id}/redo`),

  views: () => get<ViewDoc[]>('/views'),
  createView: (name: string, shared: boolean, columns: ColumnSpec[]) => post<ViewDoc>('/views', { name, shared, columns }),
  updateView: (id: string, patch: { name?: string; shared?: boolean; columns?: ColumnSpec[] }) =>
    request<ViewDoc>('PUT', `/views/${id}`, patch),
  deleteView: (id: string) => request<void>('DELETE', `/views/${id}`),

  search: (jql: string, limit = 200) => post<{ issues: Issue[]; truncated: boolean }>('/jira/search', { jql, limit }),
  match: async (jql: string, keys: string[]) => (await post<{ keys: string[] }>('/jira/match', { jql, keys })).keys,
  validateJql: async (jql: string) => (await post<{ errors: string[] }>('/jira/validate', { jql })).errors,
  issue: (key: string) => get<IssueDetail>(`/jira/issues/${encodeURIComponent(key)}`),
  updateIssue: (key: string, fields: Record<string, unknown>) =>
    request<Issue>('PATCH', `/jira/issues/${encodeURIComponent(key)}`, { fields }),
  bulkUpdate: (updates: IssueUpdate[]) => post<BulkUpdateResponse>('/jira/bulk-update', { updates }),
  transition: (key: string, transitionId: string) =>
    post<Issue>(`/jira/issues/${encodeURIComponent(key)}/transition`, { transitionId }),
  addComment: (key: string, body: string) => post<Comment>(`/jira/issues/${encodeURIComponent(key)}/comments`, { body }),
  createLink: (typeId: string, sourceKey: string, targetKey: string) => post<void>('/jira/links', { typeId, sourceKey, targetKey }),
  deleteLink: (id: string) => request<void>('DELETE', `/jira/links/${encodeURIComponent(id)}`),
  users: (query = '') => get<User[]>(`/jira/users?query=${encodeURIComponent(query)}`),
  boards: () => get<Board[]>('/jira/boards'),
  sprints: () => get<Sprint[]>('/jira/sprints'),
  versions: (project: string) => get<Version[]>(`/jira/versions?project=${encodeURIComponent(project)}`),
  components: (project: string) => get<Component[]>(`/jira/components?project=${encodeURIComponent(project)}`),
};

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
