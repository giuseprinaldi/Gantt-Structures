/**
 * RestJira against a stubbed `fetch`. These tests pin down what is sent to Jira
 * (paths, bodies, paging, headers) and how answers and failures are handled.
 * They cannot show that a real Jira agrees; the live contract suite does that.
 */
import { describe, expect, it } from 'vitest';
import type { User } from '../../../shared/types';
import { JiraError } from '../client';
import type { RequestContext } from '../client';
import {
  CLOUD_FIELDS,
  CLOUD_ISSUE,
  CLOUD_ISSUE_TYPES,
  CLOUD_USER,
  DC_FIELDS,
  DC_ISSUE,
  DC_ISSUE_TYPES,
  DC_USER,
  ERROR_BAD_JQL,
  LINK_TYPES,
  PRIORITIES,
  STATUSES,
} from './fixtures';
import type { Flavor } from './normalize';
import { readOnly, writersOnly } from './readOnly';
import { RestJira } from './restJira';
import type { RestJiraOptions } from './restJira';

interface Call {
  method: string;
  path: string;
  query: Record<string, string>;
  body: any;
  headers: Record<string, string>;
}

type Reply = { status?: number; json?: unknown; text?: string; headers?: Record<string, string> };
type Handler = (call: Call) => Reply | undefined;

const USER: User = { id: 'u', name: 'Tester' };
const ctx: RequestContext = { user: USER };

/** The searches RestJira runs on its own to sample select options: a few recent issues, issue type only. */
const isSampling = (call: Call): boolean => call.method === 'POST' && String(call.body?.fields) === 'issuetype';

function harness(flavor: Flavor, handler: Handler, options: Partial<RestJiraOptions> & { sampling?: boolean } = {}) {
  const calls: Call[] = [];
  const sleeps: number[] = [];
  const v = flavor === 'cloud' ? '/rest/api/3' : '/rest/api/2';
  const reference: Handler = (call) => {
    if (isSampling(call)) return { json: { issues: [], total: 0 } };
    const method = call.method;
    // The Data Center instance lives under a context path.
    const path = call.path.replace(/^\/jira/, '');
    if (method !== 'GET') return undefined;
    switch (path) {
      case `${v}/field`:
        return { json: flavor === 'cloud' ? CLOUD_FIELDS : DC_FIELDS };
      case `${v}/issueLinkType`:
        return { json: LINK_TYPES };
      case `${v}/issuetype`:
        return { json: flavor === 'cloud' ? CLOUD_ISSUE_TYPES : DC_ISSUE_TYPES };
      case `${v}/status`:
        return { json: STATUSES };
      case `${v}/priority`:
        return { json: PRIORITIES };
      case `${v}/resolution`:
        return { json: [{ id: '10000', name: 'Done' }] };
      case `${v}/project/search`:
        return { json: { isLast: true, values: [{ id: '10000', key: 'PLAT', name: 'Platform' }, { id: '10001', key: 'OPS', name: 'Operations' }] } };
      case `${v}/project`:
        return { json: [{ id: '10000', key: 'PLAT', name: 'Platform' }, { id: '10001', key: 'OPS', name: 'Operations' }] };
      default:
        return undefined;
    }
  };
  const fetchStub = (async (input: URL | string, init?: RequestInit) => {
    const url = new URL(String(input));
    const call: Call = {
      method: init?.method ?? 'GET',
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      headers: init?.headers as Record<string, string>,
    };
    calls.push(call);
    const own = isSampling(call) && !options.sampling ? undefined : handler(call);
    const reply = own ?? reference(call) ?? { status: 404, json: { errorMessages: [`No stub for ${call.method} ${call.path}`] } };
    const status = reply.status ?? 200;
    const body = status === 204 ? null : reply.text ?? JSON.stringify(reply.json ?? {});
    return new Response(body, { status, headers: reply.headers });
  }) as typeof fetch;
  const jira = new RestJira({
    baseUrl: flavor === 'cloud' ? 'https://example.atlassian.net/' : 'https://jira.example.com/jira',
    flavor,
    authorization: 'Bearer service-token',
    fetch: fetchStub,
    sleep: async (ms) => void sleeps.push(ms),
    ...options,
  });
  /** Calls made to Jira, leaving out the reference data loaded on first use. */
  const made = (method: string, suffix: string) => calls.filter((c) => c.method === method && c.path.endsWith(suffix) && !isSampling(c));
  return { jira, calls, sleeps, made };
}

const cloudIssue = (key: string, extra: Record<string, unknown> = {}) => ({ ...CLOUD_ISSUE, id: key.split('-')[1], key, fields: { ...CLOUD_ISSUE.fields, ...extra } });
const dcIssue = (key: string, extra: Record<string, unknown> = {}) => ({ ...DC_ISSUE, id: key.split('-')[1], key, fields: { ...DC_ISSUE.fields, ...extra } });

describe('searching on Cloud', () => {
  it('pages with nextPageToken, asks only for the fields it reads, and normalizes', async () => {
    const h = harness('cloud', ({ method, path, body }) => {
      if (method !== 'POST' || path !== '/rest/api/3/search/jql') return undefined;
      if (!body.nextPageToken) return { json: { issues: [cloudIssue('PLAT-1'), cloudIssue('PLAT-2')], nextPageToken: 't2', isLast: false } };
      if (body.nextPageToken === 't2') return { json: { issues: [cloudIssue('PLAT-3')], isLast: true } };
      return undefined;
    }, { pageSize: 2 });
    const result = await h.jira.search(ctx, 'project = PLAT ORDER BY key');
    expect(result.issues.map((i) => i.key)).toEqual(['PLAT-1', 'PLAT-2', 'PLAT-3']);
    expect(result.truncated).toBe(false);
    expect(result.issues[0]!.fields.parent).toEqual({ id: '10007', key: 'PLAT-7' });
    const searches = h.made('POST', '/search/jql');
    expect(searches).toHaveLength(2);
    expect(searches[0]!.body).toMatchObject({ jql: 'project = PLAT ORDER BY key', maxResults: 2 });
    expect(searches[0]!.body.fields).toContain('summary');
    expect(searches[0]!.body.fields).toContain('customfield_10020');
    expect(searches[0]!.body.fields).not.toContain('attachment');
    expect(searches[0]!.body.fields).not.toContain('*all');
    expect(searches[0]!.headers.authorization).toBe('Bearer service-token');
  });

  it('stops at the limit and reports that there was more', async () => {
    const h = harness('cloud', ({ path, body }) =>
      path.endsWith('/search/jql') ? { json: { issues: Array.from({ length: body.maxResults }, (_, i) => cloudIssue(`PLAT-${i + 1}`)), nextPageToken: 'more' } } : undefined,
    );
    const result = await h.jira.search(ctx, 'project = PLAT', 3);
    expect(result.issues).toHaveLength(3);
    expect(result.truncated).toBe(true);
    expect(h.made('POST', '/search/jql')).toHaveLength(1);
    expect(h.made('POST', '/search/jql')[0]!.body.maxResults).toBe(3);
  });

  it('turns a JQL error into a JiraError 400 with Jira\'s message', async () => {
    const h = harness('cloud', ({ path }) => (path.endsWith('/search/jql') ? { status: 400, json: ERROR_BAD_JQL } : undefined));
    await expect(h.jira.search(ctx, 'universe = 42')).rejects.toMatchObject({
      name: 'JiraError',
      status: 400,
      message: "Field 'universe' does not exist or you do not have permission to view it.",
    });
  });
});

describe('searching on Data Center', () => {
  it('pages with startAt until the total is reached, advancing by what came back', async () => {
    const h = harness('datacenter', ({ method, path, body }) => {
      if (method !== 'POST' || path !== '/jira/rest/api/2/search') return undefined;
      const all = ['PLAT-1', 'PLAT-2', 'PLAT-3', 'PLAT-4', 'PLAT-5'].map((k) => dcIssue(k));
      // The server caps pages at two, whatever was asked for.
      return { json: { startAt: body.startAt, maxResults: 2, total: all.length, issues: all.slice(body.startAt, body.startAt + 2) } };
    });
    const result = await h.jira.search(ctx, 'project = PLAT', 4);
    expect(result.issues.map((i) => i.key)).toEqual(['PLAT-1', 'PLAT-2', 'PLAT-3', 'PLAT-4']);
    expect(result.truncated).toBe(true);
    expect(h.made('POST', '/search').map((c) => c.body.startAt)).toEqual([0, 2]);
    expect(h.made('POST', '/search')[0]!.body.validateQuery).toBe(true);
    expect(h.made('POST', '/search')[0]!.body.fields).toContain('customfield_10014');
    expect(result.issues[0]!.fields.parent).toEqual({ id: 'PLAT-7', key: 'PLAT-7' });
    expect(h.calls[0]!.path.startsWith('/jira/rest/api/2/')).toBe(true);
  });
});

describe('failures and retries', () => {
  it('waits as told and retries when rate limited', async () => {
    let attempts = 0;
    const h = harness('cloud', ({ path }) => {
      if (!path.endsWith('/search/jql')) return undefined;
      attempts++;
      return attempts < 4 ? { status: 429, headers: { 'retry-after': '2' }, json: {} } : { json: { issues: [cloudIssue('PLAT-1')] } };
    });
    const result = await h.jira.search(ctx, 'project = PLAT');
    expect(result.issues).toHaveLength(1);
    // Never sooner than Retry-After, and longer on each repeat.
    expect(h.sleeps).toEqual([2000, 2000, 4000]);
  });

  it('does not wait out an hourly quota', async () => {
    const h = harness('cloud', ({ path }) => (path.endsWith('/search/jql') ? { status: 429, headers: { 'retry-after': '1847' }, json: {} } : undefined));
    await expect(h.jira.search(ctx, 'project = PLAT')).rejects.toMatchObject({ status: 502, message: expect.stringContaining('31 minutes') });
    expect(h.sleeps).toEqual([]);
    expect(h.made('POST', '/search/jql')).toHaveLength(1);
  });

  it('gives up after the configured number of retries', async () => {
    const h = harness('cloud', ({ path }) => (path.endsWith('/search/jql') ? { status: 429, json: {} } : undefined), { maxRetries: 2 });
    await expect(h.jira.search(ctx, 'project = PLAT')).rejects.toMatchObject({ status: 502 });
    expect(h.sleeps).toEqual([1000, 2000]);
  });

  it('does not repeat a write that failed on the server', async () => {
    const h = harness('cloud', ({ method, path }) => (method === 'POST' && path.endsWith('/issueLink') ? { status: 503, text: 'Service Unavailable' } : undefined));
    await expect(h.jira.createLink(ctx, '10000', 'PLAT-1', 'PLAT-2')).rejects.toMatchObject({ status: 502 });
    expect(h.made('POST', '/issueLink')).toHaveLength(1);
  });

  it('treats a redirect as a rejected credential', async () => {
    const h = harness('datacenter', ({ path }) => (path.endsWith('/myself') ? { status: 302, headers: { location: 'https://sso.example.com/login' }, text: '' } : undefined));
    await expect(h.jira.whoAmI()).rejects.toMatchObject({ status: 401 });
  });

  it('reports an unreachable Jira as a 502 with a readable message', async () => {
    const jira = new RestJira({
      baseUrl: 'https://jira.example.com',
      flavor: 'datacenter',
      authorization: 'Bearer x',
      fetch: (async () => {
        throw new TypeError('fetch failed');
      }) as typeof fetch,
    });
    await expect(jira.whoAmI()).rejects.toMatchObject({ status: 502, message: expect.stringContaining('cannot be reached') });
  });

  it('refuses to call Jira without a credential', async () => {
    const h = harness('cloud', () => undefined, { authorization: undefined });
    await expect(h.jira.getMeta(ctx)).rejects.toMatchObject({ status: 401 });
    expect(h.calls).toHaveLength(0);
  });

  it('uses the request\'s own credential when it has one', async () => {
    const h = harness('cloud', ({ path }) => (path.endsWith('/myself') ? { json: CLOUD_USER } : undefined));
    const user = await h.jira.whoAmI('Basic personal');
    expect(user.id).toBe(CLOUD_USER.accountId);
    expect(user.groups).toEqual(['jira-software-users', 'platform-team']);
    expect(h.calls[0]!.headers.authorization).toBe('Basic personal');
    expect(h.calls[0]!.query.expand).toBe('groups');
  });
});

describe('reference data', () => {
  it('assembles meta and reuses it', async () => {
    const h = harness('cloud', () => undefined);
    const meta = await h.jira.getMeta(ctx);
    expect(meta.browseUrl).toBe('https://example.atlassian.net');
    expect(meta.wellKnown.sprint).toBe('customfield_10020');
    expect(meta.linkTypes.map((t) => t.name)).toEqual(['Blocks', 'Duplicate']);
    expect(meta.priorities.map((p) => p.rank)).toEqual([0, 1, 2]);
    expect(meta.projects.map((p) => p.key)).toEqual(['PLAT', 'OPS']);
    expect(meta.issueTypes.find((t) => t.name === 'Epic')!.level).toBe(1);
    await h.jira.getMeta(ctx);
    expect(h.made('GET', '/field')).toHaveLength(1);
    h.jira.clearCache();
    await h.jira.getMeta(ctx);
    expect(h.made('GET', '/field')).toHaveLength(2);
  });

  it('reads select options from the edit screens of recent issues', async () => {
    const h = harness('cloud', ({ method, path }) => {
      if (method === 'POST' && path.endsWith('/search/jql')) return { json: { issues: [{ id: '1', key: 'PLAT-1' }] } };
      if (path.endsWith('/editmeta')) {
        return { json: { fields: { customfield_10050: { allowedValues: [{ id: '10100', value: 'Identity' }, { id: '10101', value: 'Payments' }] } } } };
      }
      return undefined;
    }, { projects: ['PLAT'], sampling: true });
    const meta = await h.jira.getMeta(ctx);
    expect(meta.fields.find((f) => f.id === 'customfield_10050')!.options).toEqual([
      { id: '10100', name: 'Identity' },
      { id: '10101', name: 'Payments' },
    ]);
  });

  it('does not remember a failed load', async () => {
    let fail = true;
    const h = harness('cloud', ({ path }) => (path.endsWith('/field') && fail ? { status: 401, json: {} } : undefined));
    await expect(h.jira.getMeta(ctx)).rejects.toMatchObject({ status: 401 });
    fail = false;
    expect((await h.jira.getMeta(ctx)).fields.length).toBeGreaterThan(10);
  });

  it('reads boards with their filter JQL, and sprints of scrum boards', async () => {
    const h = harness('cloud', ({ path }) => {
      if (path === '/rest/agile/1.0/board') return { json: { isLast: true, values: [{ id: 3, name: 'PLAT board', type: 'scrum' }, { id: 4, name: 'Ops', type: 'kanban' }, { id: 5, name: 'Hidden', type: 'scrum' }] } };
      if (path === '/rest/agile/1.0/board/3/configuration') return { json: { filter: { id: '900' } } };
      if (path === '/rest/agile/1.0/board/4/configuration') return { json: { filter: { id: '901' } } };
      if (path === '/rest/agile/1.0/board/5/configuration') return { status: 403, json: {} };
      if (path === '/rest/api/3/filter/900') return { json: { id: '900', jql: 'project = PLAT ORDER BY Rank ASC' } };
      if (path === '/rest/api/3/filter/901') return { json: { id: '901', jql: 'project = OPS' } };
      if (path === '/rest/agile/1.0/board/3/sprint') return { json: { isLast: true, values: [{ id: 38, name: 'PLAT Sprint 7', state: 'active', startDate: '2026-11-30T09:00:00.000Z', endDate: '2026-12-14T09:00:00.000Z', originBoardId: 3 }] } };
      return undefined;
    });
    expect(await h.jira.getBoards(ctx)).toEqual([
      { id: '3', name: 'PLAT board', type: 'scrum', jql: 'project = PLAT ORDER BY Rank ASC' },
      { id: '4', name: 'Ops', type: 'kanban', jql: 'project = OPS' },
    ]);
    expect(await h.jira.getSprints(ctx)).toEqual([{ id: '38', name: 'PLAT Sprint 7', state: 'active', startDate: '2026-11-30', endDate: '2026-12-14', boardId: '3' }]);
    expect(h.calls.some((c) => c.path === '/rest/agile/1.0/board/4/sprint')).toBe(false);
  });

  it('has no boards or sprints, rather than an error, where Jira Software is absent', async () => {
    const h = harness('datacenter', ({ path }) => (path.endsWith('/rest/agile/1.0/board') ? { status: 404, json: { message: 'null for uri' } } : undefined));
    expect(await h.jira.getBoards(ctx)).toEqual([]);
    expect(await h.jira.getSprints(ctx)).toEqual([]);
  });

  it('searches users by the right parameter for each flavor', async () => {
    const cloud = harness('cloud', ({ path }) => (path.endsWith('/user/search') ? { json: [CLOUD_USER, { ...CLOUD_USER, accountId: 'bot', accountType: 'app' }] } : undefined));
    expect((await cloud.jira.searchUsers(ctx, 'mia')).map((u) => u.id)).toEqual([CLOUD_USER.accountId]);
    expect(cloud.made('GET', '/user/search')[0]!.query).toMatchObject({ query: 'mia' });
    const dc = harness('datacenter', ({ path }) => (path.endsWith('/user/search') ? { json: [DC_USER] } : undefined));
    expect((await dc.jira.searchUsers(ctx, '')).map((u) => u.id)).toEqual(['fred']);
    expect(dc.made('GET', '/user/search')[0]!.query).toMatchObject({ username: '.' });
  });
});

describe('fetching by key', () => {
  it('uses bulk fetch on Cloud, a hundred at a time', async () => {
    const h = harness('cloud', ({ path, body }) =>
      path.endsWith('/issue/bulkfetch') ? { json: { issues: (body.issueIdsOrKeys as string[]).filter((k) => k !== 'PLAT-999').map((k) => cloudIssue(k)), issueErrors: [] } } : undefined,
    );
    const keys = Array.from({ length: 150 }, (_, i) => `PLAT-${i + 1}`).concat('PLAT-999', 'PLAT-1', 'not a key');
    const issues = await h.jira.getIssues(ctx, keys);
    expect(issues).toHaveLength(150);
    expect(h.made('POST', '/issue/bulkfetch').map((c) => c.body.issueIdsOrKeys.length)).toEqual([100, 51]);
  });

  it('uses an unvalidated key search on Data Center, so unknown keys just match nothing', async () => {
    const h = harness('datacenter', ({ path, body }) => (path.endsWith('/search') ? { json: { total: 1, issues: [dcIssue('PLAT-1')] } } : undefined));
    const issues = await h.jira.getIssues(ctx, ['PLAT-1', 'PLAT-999']);
    expect(issues.map((i) => i.key)).toEqual(['PLAT-1']);
    expect(h.made('POST', '/search')[0]!.body).toMatchObject({ jql: 'key in (PLAT-1, PLAT-999)', validateQuery: false });
  });

  it('matchKeys ANDs the keys onto the JQL without its ORDER BY and keeps the caller\'s order', async () => {
    const h = harness('cloud', ({ path }) => (path.endsWith('/search/jql') ? { json: { issues: [{ id: '3', key: 'PLAT-3' }, { id: '1', key: 'PLAT-1' }] } } : undefined));
    const matched = await h.jira.matchKeys(ctx, 'status = Done OR labels = x ORDER BY created DESC', ['PLAT-1', 'PLAT-2', 'PLAT-3']);
    expect(matched).toEqual(['PLAT-1', 'PLAT-3']);
    expect(h.made('POST', '/search/jql')[0]!.body).toMatchObject({ jql: '(status = Done OR labels = x) AND key in (PLAT-1, PLAT-2, PLAT-3)', fields: ['summary'] });
  });

  it('matchKeys splits long key lists', async () => {
    const h = harness('cloud', ({ path }) => (path.endsWith('/search/jql') ? { json: { issues: [] } } : undefined));
    await h.jira.matchKeys(ctx, 'status = Done', Array.from({ length: 450 }, (_, i) => `PLAT-${i + 1}`));
    expect(h.made('POST', '/search/jql')).toHaveLength(3);
  });

  it('matchKeys recovers when a key no longer exists', async () => {
    const h = harness('cloud', ({ path, body }) => {
      if (path.endsWith('/jql/parse')) return { json: { queries: [{ query: body.queries[0], structure: {} }] } };
      if (path.endsWith('/issue/bulkfetch')) return { json: { issues: [cloudIssue('PLAT-1')], issueErrors: [{ issueIdsOrKeys: ['PLAT-999'] }] } };
      if (!path.endsWith('/search/jql')) return undefined;
      if (String(body.jql).includes('PLAT-999')) return { status: 400, json: { errorMessages: ["An issue with key 'PLAT-999' does not exist for field 'key'."] } };
      return { json: { issues: [{ id: '1', key: 'PLAT-1' }] } };
    });
    expect(await h.jira.matchKeys(ctx, 'status = Done', ['PLAT-1', 'PLAT-999'])).toEqual(['PLAT-1']);
  });

  it('matchKeys reports invalid JQL as a 400', async () => {
    const h = harness('cloud', ({ path }) => {
      if (path.endsWith('/jql/parse')) return { json: { queries: [{ query: 'universe = 42', errors: ["Field 'universe' does not exist."] }] } };
      if (path.endsWith('/search/jql')) return { status: 400, json: ERROR_BAD_JQL };
      return undefined;
    });
    await expect(h.jira.matchKeys(ctx, 'universe = 42', ['PLAT-1'])).rejects.toMatchObject({ status: 400, message: "Field 'universe' does not exist." });
    await expect(h.jira.matchKeys(ctx, 'universe = 42', [])).rejects.toMatchObject({ status: 400 });
  });

  it('validateJql asks the parser on Cloud and a zero-result search on Data Center', async () => {
    const cloud = harness('cloud', ({ path, body }) =>
      path.endsWith('/jql/parse') ? { json: { queries: [body.queries[0] === 'bad' ? { query: 'bad', errors: ['Nope.'] } : { query: body.queries[0], structure: {} }] } } : undefined,
    );
    expect(await cloud.jira.validateJql(ctx, 'project = PLAT')).toEqual([]);
    expect(await cloud.jira.validateJql(ctx, 'bad')).toEqual(['Nope.']);
    expect(cloud.made('POST', '/jql/parse')[0]!.query).toEqual({ validation: 'strict' });
    const dc = harness('datacenter', ({ path, body }) =>
      path.endsWith('/search') ? (body.jql === 'bad' ? { status: 400, json: { errorMessages: ['Nope.'] } } : { json: { total: 12, issues: [] } }) : undefined,
    );
    expect(await dc.jira.validateJql(ctx, 'project = PLAT')).toEqual([]);
    expect(await dc.jira.validateJql(ctx, 'bad')).toEqual(['Nope.']);
    expect(dc.made('POST', '/search')[0]!.body).toMatchObject({ maxResults: 0, validateQuery: true });
  });
});

describe('children', () => {
  it('asks for parent in (...) on Cloud', async () => {
    const h = harness('cloud', ({ path }) => (path.endsWith('/search/jql') ? { json: { issues: [cloudIssue('PLAT-42'), cloudIssue('PLAT-50', { parent: { id: '1', key: 'PLAT-8' } })] } } : undefined));
    const children = await h.jira.getChildren(ctx, ['PLAT-7']);
    // Only issues whose normalized parent was asked for are returned.
    expect(children.map((c) => c.key)).toEqual(['PLAT-42']);
    expect(h.made('POST', '/search/jql')[0]!.body.jql).toBe('parent in (PLAT-7)');
  });

  it('asks for the Epic Link and sub-task parents on Data Center, without validation', async () => {
    const h = harness('datacenter', ({ path }) => (path.endsWith('/search') ? { json: { total: 1, issues: [dcIssue('PLAT-42')] } } : undefined));
    const children = await h.jira.getChildren(ctx, ['PLAT-7', 'PLAT-42']);
    expect(children.map((c) => c.key)).toEqual(['PLAT-42']);
    expect(h.made('POST', '/search')[0]!.body).toMatchObject({
      jql: 'cf[10014] in (PLAT-7, PLAT-42) OR parent in (PLAT-7, PLAT-42)',
      validateQuery: false,
    });
  });
});

describe('levels above epics on Data Center', () => {
  const levels = { hierarchyLevels: { Initiative: 2, Theme: 3 } };
  const types = [...DC_ISSUE_TYPES, { id: '10005', name: 'Initiative', subtask: false }, { id: '10006', name: 'Theme', subtask: false }];
  const epic = { ...DC_ISSUE, id: '10007', key: 'PLAT-7', fields: { ...DC_ISSUE.fields, issuetype: { id: '10000', name: 'Epic', subtask: false }, customfield_10014: null, customfield_10100: 'ROAD-3' } };
  const routes: Handler = ({ method, path }) => {
    if (method === 'GET' && path === '/jira/rest/api/2/issuetype') return { json: types };
    if (method === 'POST' && path.endsWith('/search')) return { json: { total: 1, issues: [epic] } };
    if (method === 'GET' && path === '/jira/rest/api/2/issue/PLAT-7') return { json: epic };
    if (method === 'PUT' && path === '/jira/rest/api/2/issue/PLAT-7') return { status: 204 };
    return undefined;
  };

  it('takes the levels from configuration', async () => {
    const h = harness('datacenter', routes, levels);
    const meta = await h.jira.getMeta(ctx);
    expect(Object.fromEntries(meta.issueTypes.map((t) => [t.name, t.level]))).toMatchObject({ Theme: 3, Initiative: 2, Epic: 1, Story: 0, 'Sub-task': -1 });
    expect(meta.fields.map((f) => f.id)).not.toContain('customfield_10100');
  });

  it('finds the epics under an initiative through the Parent Link', async () => {
    const h = harness('datacenter', routes, levels);
    const children = await h.jira.getChildren(ctx, ['ROAD-3']);
    expect(children.map((c) => c.key)).toEqual(['PLAT-7']);
    expect(children[0]!.fields.parent).toEqual({ id: 'ROAD-3', key: 'ROAD-3' });
    const search = h.made('POST', '/search')[0]!.body;
    expect(search.jql).toBe('cf[10014] in (ROAD-3) OR cf[10100] in (ROAD-3) OR parent in (ROAD-3)');
    expect(search.fields).toContain('customfield_10100');
  });

  it('moves an epic to another initiative by writing the Parent Link', async () => {
    const h = harness('datacenter', routes, levels);
    await h.jira.updateIssue(ctx, 'PLAT-7', { parent: 'ROAD-4' });
    expect(h.made('PUT', '/issue/PLAT-7')[0]!.body).toEqual({ fields: { customfield_10100: 'ROAD-4' } });
    await h.jira.updateIssue(ctx, 'PLAT-7', { parent: null });
    expect(h.made('PUT', '/issue/PLAT-7')[1]!.body).toEqual({ fields: { customfield_10100: null } });
  });

  it('leaves the Parent Link alone where no higher levels are configured', async () => {
    const h = harness('datacenter', routes);
    await h.jira.getChildren(ctx, ['PLAT-7']);
    const search = h.made('POST', '/search')[0]!.body;
    expect(search.jql).toBe('cf[10014] in (PLAT-7) OR parent in (PLAT-7)');
    expect(search.fields).not.toContain('customfield_10100');
  });
});

describe('levels above epics on Cloud', () => {
  it('reads the level Jira reports, and lets configuration correct it', async () => {
    const reported = await harness('cloud', () => undefined).jira.getMeta(ctx);
    expect(reported.issueTypes.find((t) => t.name === 'Initiative')!.level).toBe(2);
    const corrected = await harness('cloud', () => undefined, { hierarchyLevels: { initiative: 3 } }).jira.getMeta(ctx);
    expect(corrected.issueTypes.find((t) => t.name === 'Initiative')!.level).toBe(3);
  });

  it('uses the parent field for an epic under an initiative', async () => {
    const h = harness('cloud', ({ method, path }) => {
      if (method === 'GET' && path === '/rest/api/3/issue/PLAT-42') return { json: CLOUD_ISSUE };
      if (method === 'PUT' && path === '/rest/api/3/issue/PLAT-42') return { status: 204 };
      if (method === 'POST' && path === '/rest/api/3/search/jql') return { json: { issues: [], isLast: true } };
      return undefined;
    });
    await h.jira.updateIssue(ctx, 'PLAT-42', { parent: 'ROAD-3' });
    expect(h.made('PUT', '/issue/PLAT-42')[0]!.body).toEqual({ fields: { parent: { key: 'ROAD-3' } } });
    await h.jira.getChildren(ctx, ['ROAD-3']);
    expect(h.made('POST', '/search/jql')[0]!.body.jql).toBe('parent in (ROAD-3)');
  });
});

describe('writing', () => {
  const issueRoutes = (flavor: Flavor): ((call: Call) => Reply | undefined) => ({ method, path }) => {
    const v = flavor === 'cloud' ? '/rest/api/3' : '/jira/rest/api/2';
    if (method === 'GET' && path === `${v}/issue/PLAT-42`) return { json: flavor === 'cloud' ? CLOUD_ISSUE : DC_ISSUE };
    if (method === 'PUT' && path === `${v}/issue/PLAT-42`) return { status: 204 };
    if (method === 'POST' && path === `${v}/issue`) return { status: 201, json: { id: '10042', key: 'PLAT-42' } };
    if (method === 'POST' && path === `${v}/issueLink`) return { status: 201, text: '' };
    if (method === 'DELETE' && path === `${v}/issueLink/20001`) return { status: 204 };
    if (method === 'POST' && path === `${v}/issue/PLAT-42/transitions`) return { status: 204 };
    return undefined;
  };

  it('sends edits in Jira\'s form and returns the issue re-read', async () => {
    const h = harness('cloud', issueRoutes('cloud'));
    const issue = await h.jira.updateIssue(ctx, 'PLAT-42', { assignee: 'abc', customfield_10020: ['38'], parent: 'PLAT-7', timeestimate: 3600 });
    expect(issue.key).toBe('PLAT-42');
    expect(h.made('PUT', '/issue/PLAT-42')[0]!.body).toEqual({
      fields: { assignee: { accountId: 'abc' }, customfield_10020: 38, parent: { key: 'PLAT-7' }, timetracking: { remainingEstimate: '60m' } },
    });
    expect(h.made('GET', '/issue/PLAT-42')[0]!.query.fields).toContain('summary');
  });

  it('writes the epic through the Epic Link on Data Center, after checking the issue is not a sub-task', async () => {
    const h = harness('datacenter', issueRoutes('datacenter'));
    await h.jira.updateIssue(ctx, 'PLAT-42', { parent: 'PLAT-9', assignee: 'fred' });
    expect(h.made('PUT', '/issue/PLAT-42')[0]!.body).toEqual({ fields: { customfield_10014: 'PLAT-9', assignee: { name: 'fred' } } });
    expect(h.made('GET', '/issue/PLAT-42')[0]!.query.fields).toBe('issuetype');
  });

  it('rejects bad writes before calling Jira', async () => {
    const h = harness('cloud', issueRoutes('cloud'));
    await expect(h.jira.updateIssue(ctx, 'PLAT-42', { status: '3' })).rejects.toBeInstanceOf(JiraError);
    expect(h.made('PUT', '/issue/PLAT-42')).toHaveLength(0);
  });

  it('creates issues with project and type, and an Epic Name for Data Center epics', async () => {
    const cloud = harness('cloud', issueRoutes('cloud'));
    await cloud.jira.createIssue(ctx, { projectKey: 'PLAT', issueTypeId: '10001', fields: { summary: 'New story', parent: 'PLAT-7', labels: ['x'] } });
    expect(cloud.made('POST', '/issue')[0]!.body).toEqual({
      fields: { summary: 'New story', parent: { key: 'PLAT-7' }, labels: ['x'], project: { key: 'PLAT' }, issuetype: { id: '10001' } },
    });
    const dc = harness('datacenter', issueRoutes('datacenter'));
    await dc.jira.createIssue(ctx, { projectKey: 'PLAT', issueTypeId: '10000', fields: { summary: 'New epic' } });
    expect(dc.made('POST', '/issue')[0]!.body.fields).toMatchObject({ summary: 'New epic', customfield_10011: 'New epic' });
    await dc.jira.createIssue(ctx, { projectKey: 'PLAT', issueTypeId: '10004', fields: { summary: 'Sub', parent: 'PLAT-42' } });
    expect(dc.made('POST', '/issue')[1]!.body.fields).toMatchObject({ parent: { key: 'PLAT-42' } });
    await expect(dc.jira.createIssue(ctx, { projectKey: 'PLAT', issueTypeId: '10004', fields: { summary: 'Orphan' } })).rejects.toMatchObject({ status: 400 });
    await expect(dc.jira.createIssue(ctx, { projectKey: 'PLAT', issueTypeId: '10001', fields: { summary: ' ' } })).rejects.toMatchObject({ status: 400 });
  });

  it('creates a link with the source as Jira\'s "inward" issue', async () => {
    const h = harness('cloud', issueRoutes('cloud'));
    await h.jira.createLink(ctx, '10000', 'PLAT-42', 'PLAT-43');
    expect(h.made('POST', '/issueLink')[0]!.body).toEqual({ type: { id: '10000' }, inwardIssue: { key: 'PLAT-42' }, outwardIssue: { key: 'PLAT-43' } });
    await expect(h.jira.createLink(ctx, '10000', 'PLAT-42', 'PLAT-42')).rejects.toMatchObject({ status: 400 });
    await h.jira.deleteLink(ctx, '20001');
    expect(h.made('DELETE', '/issueLink/20001')).toHaveLength(1);
  });

  it('transitions and comments', async () => {
    const h = harness('cloud', (call) => {
      if (call.method === 'POST' && call.path.endsWith('/issue/PLAT-42/comment')) {
        return { status: 201, json: { id: '30002', author: CLOUD_USER, body: call.body.body, created: '2026-12-08T10:00:00.000+0000' } };
      }
      return issueRoutes('cloud')(call);
    });
    await h.jira.transitionIssue(ctx, 'PLAT-42', '31');
    expect(h.made('POST', '/transitions')[0]!.body).toEqual({ transition: { id: '31' } });
    const comment = await h.jira.addComment(ctx, 'PLAT-42', 'Hello\nthere');
    expect(comment).toMatchObject({ id: '30002', body: 'Hello\nthere', created: '2026-12-08T10:00:00.000Z' });
    expect(h.made('POST', '/comment')[0]!.body.body.type).toBe('doc');
    await expect(h.jira.addComment(ctx, 'PLAT-42', '  ')).rejects.toMatchObject({ status: 400 });
  });
});

describe('limiting the app to chosen projects', () => {
  const scoped = (handler: Handler = () => undefined) => harness('cloud', handler, { projects: ['plat'] });

  it('adds the projects to every search, keeping ORDER BY last', async () => {
    const h = scoped(({ path }) => (path.endsWith('/search/jql') ? { json: { issues: [] } } : undefined));
    await h.jira.search(ctx, 'assignee = currentUser() OR reporter = currentUser() ORDER BY updated DESC');
    expect(h.made('POST', '/search/jql')[0]!.body.jql).toBe('(assignee = currentUser() OR reporter = currentUser()) AND project in ("PLAT") ORDER BY updated DESC');
  });

  it('hides other projects and their issues without asking Jira', async () => {
    const h = scoped();
    expect((await h.jira.getMeta(ctx)).projects.map((p) => p.key)).toEqual(['PLAT']);
    const before = h.calls.length;
    await expect(h.jira.getIssueDetail(ctx, 'OPS-1')).rejects.toMatchObject({ status: 404 });
    await expect(h.jira.updateIssue(ctx, 'OPS-1', { summary: 'x' })).rejects.toMatchObject({ status: 404 });
    await expect(h.jira.createIssue(ctx, { projectKey: 'OPS', issueTypeId: '10001', fields: { summary: 'x' } })).rejects.toMatchObject({ status: 404 });
    await expect(h.jira.createLink(ctx, '10000', 'PLAT-1', 'OPS-1')).rejects.toMatchObject({ status: 404 });
    await expect(h.jira.getVersions(ctx, 'OPS')).rejects.toMatchObject({ status: 404 });
    expect(await h.jira.getIssues(ctx, ['OPS-1', 'OPS-2'])).toEqual([]);
    expect(await h.jira.getChildren(ctx, ['OPS-1'])).toEqual([]);
    expect(h.calls.length).toBe(before);
  });

  it('deletes a link only when both of its issues are in the allowed projects', async () => {
    const h = scoped(({ method, path }) => {
      if (method === 'GET' && path.endsWith('/issueLink/1')) return { json: { id: '1', inwardIssue: { key: 'PLAT-1' }, outwardIssue: { key: 'PLAT-2' } } };
      if (method === 'GET' && path.endsWith('/issueLink/2')) return { json: { id: '2', inwardIssue: { key: 'PLAT-1' }, outwardIssue: { key: 'OPS-9' } } };
      if (method === 'DELETE') return { status: 204, text: '' };
      return undefined;
    });
    await h.jira.deleteLink(ctx, '1');
    await expect(h.jira.deleteLink(ctx, '2')).rejects.toMatchObject({ status: 404 });
    expect(h.made('DELETE', '/issueLink/1')).toHaveLength(1);
    expect(h.made('DELETE', '/issueLink/2')).toHaveLength(0);
  });
});

describe('letting only some groups change Jira', () => {
  it('checks the group of whoever makes the request', async () => {
    const h = harness('cloud', ({ method, path }) => (method === 'POST' && path.endsWith('/issueLink') ? { status: 201, text: '' } : undefined));
    const jira = writersOnly(h.jira, ['Jira-Developers']);
    const reader: RequestContext = { user: { id: 'r', name: 'Reader', groups: ['jira-users'] } };
    const writer: RequestContext = { user: { id: 'w', name: 'Writer', groups: ['jira-users', 'jira-developers'] } };
    await expect(jira.createLink(reader, '10000', 'PLAT-1', 'PLAT-2')).rejects.toMatchObject({ status: 403 });
    await expect(jira.createLink(ctx, '10000', 'PLAT-1', 'PLAT-2')).rejects.toMatchObject({ status: 403 });
    expect(h.calls).toHaveLength(0);
    await jira.createLink(writer, '10000', 'PLAT-1', 'PLAT-2');
    expect(h.made('POST', '/issueLink')).toHaveLength(1);
    expect((await jira.getMeta(reader)).projects.length).toBe(2);
  });
});

describe('read-only mode', () => {
  it('lets reads through and refuses every write', async () => {
    const h = harness('cloud', ({ path }) => (path.endsWith('/search/jql') ? { json: { issues: [cloudIssue('PLAT-1')] } } : undefined));
    const jira = readOnly(h.jira);
    expect(jira.kind).toBe('rest');
    expect((await jira.search(ctx, 'project = PLAT')).issues).toHaveLength(1);
    const before = h.calls.length;
    for (const attempt of [
      jira.updateIssue(ctx, 'PLAT-1', { summary: 'x' }),
      jira.createIssue(ctx, { projectKey: 'PLAT', issueTypeId: '10001', fields: { summary: 'x' } }),
      jira.transitionIssue(ctx, 'PLAT-1', '31'),
      jira.createLink(ctx, '10000', 'PLAT-1', 'PLAT-2'),
      jira.deleteLink(ctx, '1'),
      jira.addComment(ctx, 'PLAT-1', 'hi'),
    ]) {
      await expect(attempt).rejects.toMatchObject({ status: 403 });
    }
    expect(h.calls.length).toBe(before);
  });
});
