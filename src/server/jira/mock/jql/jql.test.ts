import { describe, expect, it } from 'vitest';
import type {
  FieldDef,
  Issue,
  IssueLink,
  IssueType,
  LinkType,
  Priority,
  Project,
  Sprint,
  Status,
  User,
  Version,
} from '../../../../shared/types';
import { compileJql, JqlError, validateJql, type JqlContext } from './index';

// ---------------------------------------------------------------------------
// Fixture. "Now" is Wednesday 18 March 2026, 10:30 local time.
// ---------------------------------------------------------------------------

const NOW = new Date(2026, 2, 18, 10, 30, 0, 0);
const at = (y: number, m: number, d: number, hh = 0, mm = 0): string => new Date(y, m - 1, d, hh, mm).toISOString();

const alice: User = { id: 'u1', name: 'Alice Rossi', email: 'alice@example.com', groups: ['dev', 'admins'] };
const bob: User = { id: 'u2', name: 'Bob Chen', email: 'bob@example.com', groups: ['dev'] };
const carol: User = { id: 'u3', name: 'Carol Diaz', email: 'carol@example.com', groups: ['qa'] };

const LACE: Project = { id: '10000', key: 'LACE', name: 'Lace Platform' };
const OPS: Project = { id: '10001', key: 'OPS', name: 'Operations' };

const epic: IssueType = { id: '1', name: 'Epic', subtask: false, level: 1 };
const story: IssueType = { id: '2', name: 'Story', subtask: false, level: 0 };
const bug: IssueType = { id: '3', name: 'Bug', subtask: false, level: 0 };
const task: IssueType = { id: '4', name: 'Task', subtask: false, level: 0 };
const subtask: IssueType = { id: '5', name: 'Sub-task', subtask: true, level: -1 };

const todo: Status = { id: '1', name: 'To Do', category: 'new' };
const inProgress: Status = { id: '3', name: 'In Progress', category: 'indeterminate' };
const inReview: Status = { id: '4', name: 'In Review', category: 'indeterminate' };
const done: Status = { id: '5', name: 'Done', category: 'done' };

const highest: Priority = { id: '1', name: 'Highest', rank: 0 };
const high: Priority = { id: '2', name: 'High', rank: 1 };
const medium: Priority = { id: '3', name: 'Medium', rank: 2 };
const low: Priority = { id: '4', name: 'Low', rank: 3 };

const s1: Sprint = { id: '11', name: 'Sprint 1', state: 'closed' };
const s2: Sprint = { id: '12', name: 'Sprint 2', state: 'active' };
const s3: Sprint = { id: '13', name: 'Sprint 3', state: 'future' };

const v10: Version = { id: '100', name: '1.0', projectKey: 'LACE', released: true, releaseDate: '2026-02-01' };
const v11: Version = { id: '101', name: '1.1', projectKey: 'LACE', released: true, releaseDate: '2026-03-01' };
const v20: Version = { id: '102', name: '2.0', projectKey: 'LACE', released: false };
const opsV10: Version = { id: '200', name: '1.0', projectKey: 'OPS', released: false };

const blocks: LinkType = { id: 'lt1', name: 'Blocks', outward: 'blocks', inward: 'is blocked by' };
const relates: LinkType = { id: 'lt2', name: 'Relates', outward: 'relates to', inward: 'relates to' };

const link = (id: string, typeId: string, direction: IssueLink['direction'], key: string): IssueLink => ({
  id,
  typeId,
  direction,
  key,
});

const sys = (id: string, name: string, kind: FieldDef['kind'], extra: Partial<FieldDef> = {}): FieldDef => ({
  id,
  name,
  kind,
  custom: false,
  editable: true,
  jqlNames: [name.toLowerCase()],
  ...extra,
});

const fields: FieldDef[] = [
  sys('summary', 'Summary', 'string'),
  sys('description', 'Description', 'text'),
  sys('issuetype', 'Issue Type', 'issuetype', { jqlNames: ['issuetype', 'type'] }),
  sys('status', 'Status', 'status'),
  sys('priority', 'Priority', 'priority'),
  sys('assignee', 'Assignee', 'user'),
  sys('reporter', 'Reporter', 'user'),
  sys('project', 'Project', 'project'),
  sys('labels', 'Labels', 'label', { array: true }),
  sys('components', 'Components', 'component', { array: true, jqlNames: ['component'] }),
  sys('fixVersions', 'Fix Versions', 'version', { array: true, jqlNames: ['fixversion'] }),
  sys('versions', 'Affects Versions', 'version', { array: true, jqlNames: ['affectedversion'] }),
  sys('created', 'Created', 'datetime'),
  sys('updated', 'Updated', 'datetime'),
  sys('duedate', 'Due date', 'date', { jqlNames: ['due', 'duedate'] }),
  sys('resolution', 'Resolution', 'resolution'),
  sys('resolutiondate', 'Resolved', 'datetime', { jqlNames: ['resolved', 'resolutiondate'] }),
  sys('timeoriginalestimate', 'Original Estimate', 'duration', { jqlNames: ['originalestimate'] }),
  sys('timeestimate', 'Remaining Estimate', 'duration', { jqlNames: ['remainingestimate'] }),
  sys('timespent', 'Time Spent', 'duration', { jqlNames: ['timespent'] }),
  sys('parent', 'Parent', 'parent'),
  sys('issuelinks', 'Linked Issues', 'links', { array: true, jqlNames: [] }),
  sys('customfield_10015', 'Start date', 'date', { custom: true, jqlNames: ['start date', 'cf[10015]'] }),
  sys('customfield_10016', 'Story Points', 'number', { custom: true, jqlNames: ['story points', 'cf[10016]'] }),
  sys('customfield_10020', 'Sprint', 'sprint', { custom: true, array: true, jqlNames: ['sprint', 'cf[10020]'] }),
  sys('customfield_10011', 'Epic Name', 'string', { custom: true, jqlNames: ['epic name', 'cf[10011]'] }),
  sys('customfield_10030', 'Team', 'option', { custom: true, jqlNames: ['team', 'cf[10030]'] }),
  sys('customfield_10031', 'Release Notes', 'text', { custom: true, jqlNames: ['release notes', 'cf[10031]'] }),
];

const issues: Issue[] = [
  {
    id: '20001',
    key: 'LACE-1',
    fields: {
      summary: 'Platform foundation',
      description: 'Core services for the platform.',
      issuetype: epic,
      status: inProgress,
      priority: high,
      assignee: alice,
      reporter: bob,
      project: LACE,
      labels: ['backend', 'q1'],
      components: [{ id: 'c1', name: 'API', projectKey: 'LACE' }],
      fixVersions: [v10],
      versions: [],
      created: at(2026, 1, 5, 9, 0),
      updated: at(2026, 3, 17, 15, 0),
      duedate: '2026-03-31',
      resolution: null,
      resolutiondate: null,
      parent: null,
      issuelinks: [link('l1', 'lt1', 'outward', 'OPS-1')],
      customfield_10011: 'Foundation',
      customfield_10016: null,
      customfield_10020: [],
    },
  },
  {
    id: '20002',
    key: 'LACE-2',
    fields: {
      summary: 'Login page',
      description: 'Build the login page with SSO support',
      issuetype: story,
      status: todo,
      priority: medium,
      assignee: bob,
      reporter: alice,
      project: LACE,
      labels: ['frontend'],
      components: [{ id: 'c2', name: 'UI', projectKey: 'LACE' }],
      fixVersions: [v10, v11],
      versions: [],
      created: at(2026, 3, 18, 8, 0),
      updated: at(2026, 3, 18, 9, 0),
      duedate: '2026-03-18',
      resolution: null,
      resolutiondate: null,
      timeoriginalestimate: 28800,
      timeestimate: 14400,
      timespent: 14400,
      parent: { id: '20001', key: 'LACE-1' },
      issuelinks: [link('l2', 'lt1', 'outward', 'LACE-10')],
      customfield_10016: 5,
      customfield_10020: [s1, s2],
    },
  },
  {
    id: '20003',
    key: 'LACE-3',
    fields: {
      summary: 'Write tests',
      description: '',
      issuetype: subtask,
      status: done,
      priority: low,
      assignee: null,
      reporter: bob,
      project: LACE,
      labels: [],
      components: [],
      fixVersions: [],
      versions: [],
      created: at(2026, 2, 1, 12, 0),
      updated: at(2026, 3, 10, 12, 0),
      duedate: null,
      resolution: { id: 'r1', name: 'Done' },
      resolutiondate: at(2026, 3, 10, 12, 0),
      timeoriginalestimate: 7200,
      parent: { id: '20002', key: 'LACE-2' },
      issuelinks: [],
      customfield_10016: 2,
      customfield_10020: [s2],
    },
  },
  {
    id: '20010',
    key: 'LACE-10',
    fields: {
      summary: 'Crash on save',
      description: 'The editor crashes when saving a large document.',
      issuetype: bug,
      status: inReview,
      priority: highest,
      assignee: carol,
      reporter: carol,
      project: LACE,
      labels: ['backend'],
      components: [
        { id: 'c1', name: 'API', projectKey: 'LACE' },
        { id: 'c2', name: 'UI', projectKey: 'LACE' },
      ],
      fixVersions: [v20],
      versions: [v10],
      created: at(2026, 3, 11, 10, 30),
      updated: at(2026, 3, 16, 9, 0),
      duedate: '2026-03-10',
      resolution: null,
      resolutiondate: null,
      parent: null,
      issuelinks: [link('l2', 'lt1', 'inward', 'LACE-2'), link('l3', 'lt2', 'outward', 'OPS-1')],
      customfield_10016: 3,
      customfield_10020: [s3],
      customfield_10031: 'Fixes a crash in the editor',
    },
  },
  {
    id: '30001',
    key: 'OPS-1',
    fields: {
      summary: 'Rotate credentials',
      description: null,
      issuetype: task,
      status: todo,
      priority: medium,
      assignee: alice,
      reporter: alice,
      project: OPS,
      labels: ['security'],
      components: [],
      fixVersions: [opsV10],
      versions: [],
      created: at(2025, 12, 20, 9, 0),
      updated: at(2026, 3, 1, 9, 0),
      duedate: '2026-04-15',
      resolution: null,
      resolutiondate: null,
      parent: null,
      issuelinks: [link('l1', 'lt1', 'inward', 'LACE-1'), link('l3', 'lt2', 'inward', 'LACE-10')],
      customfield_10015: '2026-03-20',
      customfield_10016: 8,
      customfield_10020: [],
      customfield_10030: { id: 'o1', name: 'Infra' },
    },
  },
];

const byKey = new Map(issues.map((i) => [i.key, i]));

const ctx: JqlContext = {
  fields,
  wellKnown: {
    startDate: 'customfield_10015',
    storyPoints: 'customfield_10016',
    sprint: 'customfield_10020',
    epicName: 'customfield_10011',
  },
  linkTypes: [blocks, relates],
  currentUser: alice,
  now: NOW,
  users: [alice, bob, carol],
  sprints: [s1, s2, s3],
  versions: [v10, v11, v20, opsV10],
  getIssue: (key) => byKey.get(key),
  priorities: [highest, high, medium, low],
};

/** Keys matching the query: in fixture order, or in ORDER BY order when the query has one. */
function keys(jql: string, context: JqlContext = ctx): string[] {
  const compiled = compileJql(jql, context);
  const hits = issues.filter((i) => compiled.matches(i));
  if (compiled.hasOrderBy) hits.sort((a, b) => compiled.compare(a, b));
  return hits.map((i) => i.key);
}

const ALL = ['LACE-1', 'LACE-2', 'LACE-3', 'LACE-10', 'OPS-1'];

function errorOf(jql: string): JqlError {
  try {
    compileJql(jql, ctx);
  } catch (err) {
    if (err instanceof JqlError) return err;
    throw err;
  }
  throw new Error(`Expected a JqlError for: ${jql}`);
}

// ---------------------------------------------------------------------------

describe('empty queries', () => {
  it('matches everything', () => {
    expect(keys('')).toEqual(ALL);
    expect(keys('   \n ')).toEqual(ALL);
  });

  it('matches everything with only an ORDER BY', () => {
    expect(keys('ORDER BY key DESC')).toEqual(['OPS-1', 'LACE-10', 'LACE-3', 'LACE-2', 'LACE-1']);
  });
});

describe('equality', () => {
  it('matches project by key, name or id, case-insensitively', () => {
    expect(keys('project = LACE')).toEqual(['LACE-1', 'LACE-2', 'LACE-3', 'LACE-10']);
    expect(keys('project = lace')).toEqual(['LACE-1', 'LACE-2', 'LACE-3', 'LACE-10']);
    expect(keys('project = "Operations"')).toEqual(['OPS-1']);
    expect(keys('project = 10001')).toEqual(['OPS-1']);
  });

  it('matches named values by name or id', () => {
    expect(keys('status = "In Progress"')).toEqual(['LACE-1']);
    expect(keys("status = 'to do'")).toEqual(['LACE-2', 'OPS-1']);
    expect(keys('status = 5')).toEqual(['LACE-3']);
    expect(keys('type = Epic')).toEqual(['LACE-1']);
    expect(keys('issuetype = bug')).toEqual(['LACE-10']);
    expect(keys('priority = Medium')).toEqual(['LACE-2', 'OPS-1']);
    expect(keys('team = Infra')).toEqual(['OPS-1']);
  });

  it('matches users by display name, id or email', () => {
    expect(keys('assignee = "Alice Rossi"')).toEqual(['LACE-1', 'OPS-1']);
    expect(keys('assignee = u2')).toEqual(['LACE-2']);
    expect(keys('reporter = "carol@example.com"')).toEqual(['LACE-10']);
  });

  it('matches issue keys and ids', () => {
    expect(keys('key = LACE-2')).toEqual(['LACE-2']);
    expect(keys('issuekey = lace-10')).toEqual(['LACE-10']);
    expect(keys('issue = OPS-1')).toEqual(['OPS-1']);
    expect(keys('id = 20003')).toEqual(['LACE-3']);
  });

  it('matches numbers', () => {
    expect(keys('"Story Points" = 5')).toEqual(['LACE-2']);
    expect(keys('cf[10016] = 8')).toEqual(['OPS-1']);
    expect(keys('storyPoints = "3"')).toEqual(['LACE-10']);
  });

  it('matches status category by key or display name', () => {
    expect(keys('statusCategory = Done')).toEqual(['LACE-3']);
    expect(keys('statusCategory = "In Progress"')).toEqual(['LACE-1', 'LACE-10']);
    expect(keys('statusCategory = new')).toEqual(['LACE-2', 'OPS-1']);
    expect(keys('statusCategory != Done')).toEqual(['LACE-1', 'LACE-2', 'LACE-10', 'OPS-1']);
  });

  it('matches parent and epic link', () => {
    expect(keys('parent = LACE-1')).toEqual(['LACE-2']);
    expect(keys('parent = LACE-2')).toEqual(['LACE-3']);
    expect(keys('parent in (LACE-1, LACE-2)')).toEqual(['LACE-2', 'LACE-3']);
    // Only a parent that is an epic counts as an epic link.
    expect(keys('"Epic Link" = LACE-1')).toEqual(['LACE-2']);
    expect(keys('"Epic Link" = LACE-2')).toEqual([]);
    expect(keys('"Epic Link" = Foundation')).toEqual(['LACE-2']);
    expect(keys('"Epic Link" is not EMPTY')).toEqual(['LACE-2']);
    expect(keys('parent is EMPTY')).toEqual(['LACE-1', 'LACE-10', 'OPS-1']);
  });

  it('matches a plain string field exactly', () => {
    expect(keys('"Epic Name" = foundation')).toEqual(['LACE-1']);
    expect(keys('"Epic Name" = found')).toEqual([]);
  });
});

describe('inequality and empties', () => {
  it('!= does not match issues where the field is empty', () => {
    expect(keys('assignee != "Bob Chen"')).toEqual(['LACE-1', 'LACE-10', 'OPS-1']);
    expect(keys('"Story Points" != 5')).toEqual(['LACE-3', 'LACE-10', 'OPS-1']);
  });

  it('IS EMPTY / IS NOT EMPTY, and = EMPTY / != EMPTY', () => {
    expect(keys('assignee is EMPTY')).toEqual(['LACE-3']);
    expect(keys('assignee IS NULL')).toEqual(['LACE-3']);
    expect(keys('assignee = empty')).toEqual(['LACE-3']);
    expect(keys('assignee is not EMPTY')).toEqual(['LACE-1', 'LACE-2', 'LACE-10', 'OPS-1']);
    expect(keys('assignee != null')).toEqual(['LACE-1', 'LACE-2', 'LACE-10', 'OPS-1']);
    expect(keys('due is empty')).toEqual(['LACE-3']);
    expect(keys('description is EMPTY')).toEqual(['LACE-3', 'OPS-1']);
    expect(keys('labels is EMPTY')).toEqual(['LACE-3']);
    expect(keys('sprint is EMPTY')).toEqual(['LACE-1', 'OPS-1']);
  });

  it('treats Unresolved as an empty resolution', () => {
    expect(keys('resolution = Unresolved')).toEqual(['LACE-1', 'LACE-2', 'LACE-10', 'OPS-1']);
    expect(keys('resolution != Unresolved')).toEqual(['LACE-3']);
    expect(keys('resolution = Done')).toEqual(['LACE-3']);
    expect(keys('resolution in (Unresolved, Done)')).toEqual(ALL);
    expect(keys('resolution is EMPTY')).toEqual(['LACE-1', 'LACE-2', 'LACE-10', 'OPS-1']);
  });
});

describe('IN and NOT IN', () => {
  it('matches any listed value', () => {
    expect(keys('status in ("To Do", Done)')).toEqual(['LACE-2', 'LACE-3', 'OPS-1']);
    expect(keys('key in (LACE-1, OPS-1, NOPE-9)')).toEqual(['LACE-1', 'OPS-1']);
    expect(keys('"Story Points" in (2, 3)')).toEqual(['LACE-3', 'LACE-10']);
  });

  it('NOT IN skips issues where the field is empty', () => {
    expect(keys('assignee not in ("Alice Rossi", "Bob Chen")')).toEqual(['LACE-10']);
    expect(keys('priority NOT IN (Medium)')).toEqual(['LACE-1', 'LACE-3', 'LACE-10']);
  });

  it('accepts EMPTY inside a list', () => {
    expect(keys('assignee in (EMPTY, "Bob Chen")')).toEqual(['LACE-2', 'LACE-3']);
    expect(keys('assignee not in (EMPTY, "Bob Chen")')).toEqual(['LACE-1', 'LACE-10', 'OPS-1']);
  });

  it('accepts functions inside a list', () => {
    expect(keys('assignee in (currentUser(), "Carol Diaz")')).toEqual(['LACE-1', 'LACE-10', 'OPS-1']);
  });
});

describe('array fields', () => {
  it('matches when any element matches', () => {
    expect(keys('labels = backend')).toEqual(['LACE-1', 'LACE-10']);
    expect(keys('labels = BACKEND')).toEqual(['LACE-1', 'LACE-10']);
    expect(keys('labels in (q1, security)')).toEqual(['LACE-1', 'OPS-1']);
    expect(keys('component = UI')).toEqual(['LACE-2', 'LACE-10']);
    expect(keys('fixVersion = 1.1')).toEqual(['LACE-2']);
    expect(keys('fixVersion = "1.0"')).toEqual(['LACE-1', 'LACE-2', 'OPS-1']);
    expect(keys('affectedVersion = 1.0')).toEqual(['LACE-10']);
  });

  it('negative operators need a value and no matching element', () => {
    // LACE-3 has no labels, so it is not returned by != either.
    expect(keys('labels != backend')).toEqual(['LACE-2', 'OPS-1']);
    expect(keys('labels not in (backend, frontend)')).toEqual(['OPS-1']);
    expect(keys('component != API')).toEqual(['LACE-2']);
  });

  it('matches sprints by name or id', () => {
    expect(keys('sprint = "Sprint 2"')).toEqual(['LACE-2', 'LACE-3']);
    expect(keys('sprint = 11')).toEqual(['LACE-2']);
    expect(keys('sprint in ("Sprint 1", "Sprint 3")')).toEqual(['LACE-2', 'LACE-10']);
  });
});

describe('ordering comparisons', () => {
  it('compares numbers and skips empties', () => {
    expect(keys('"Story Points" > 3')).toEqual(['LACE-2', 'OPS-1']);
    expect(keys('"Story Points" >= 3')).toEqual(['LACE-2', 'LACE-10', 'OPS-1']);
    expect(keys('"Story Points" < 3')).toEqual(['LACE-3']);
    expect(keys('"Story Points" <= 2.5')).toEqual(['LACE-3']);
  });

  it('compares priorities by urgency', () => {
    expect(keys('priority > Medium')).toEqual(['LACE-1', 'LACE-10']);
    expect(keys('priority >= High')).toEqual(['LACE-1', 'LACE-10']);
    expect(keys('priority < Medium')).toEqual(['LACE-3']);
    expect(keys('priority <= Medium')).toEqual(['LACE-2', 'LACE-3', 'OPS-1']);
  });

  it('falls back to default priority names without a priority list', () => {
    const { priorities: _omit, ...rest } = ctx;
    expect(keys('priority > Medium', rest)).toEqual(['LACE-1', 'LACE-10']);
  });

  it('compares versions within a project', () => {
    expect(keys('fixVersion > 1.0')).toEqual(['LACE-2', 'LACE-10']);
    expect(keys('fixVersion >= 2.0')).toEqual(['LACE-10']);
    expect(keys('fixVersion < 1.1')).toEqual(['LACE-1', 'LACE-2']);
  });

  it('compares issue keys within a project', () => {
    expect(keys('key > LACE-2')).toEqual(['LACE-3', 'LACE-10']);
    expect(keys('key <= LACE-2')).toEqual(['LACE-1', 'LACE-2']);
  });

  it('compares durations, with a bare number meaning minutes', () => {
    expect(keys('originalEstimate = 8h')).toEqual(['LACE-2']);
    expect(keys('originalEstimate = 1d')).toEqual(['LACE-2']);
    expect(keys('originalEstimate >= 2h')).toEqual(['LACE-2', 'LACE-3']);
    expect(keys('originalEstimate < "1d"')).toEqual(['LACE-3']);
    expect(keys('originalEstimate = 120')).toEqual(['LACE-3']);
    expect(keys('remainingEstimate > 0')).toEqual(['LACE-2']);
    expect(keys('timeSpent = "4h"')).toEqual(['LACE-2']);
    expect(keys('timeSpent is EMPTY')).toEqual(['LACE-1', 'LACE-3', 'LACE-10', 'OPS-1']);
  });
});

describe('text search', () => {
  it('~ is a case-insensitive contains', () => {
    expect(keys('summary ~ login')).toEqual(['LACE-2']);
    expect(keys('summary ~ "LOGIN"')).toEqual(['LACE-2']);
    expect(keys('summary ~ plat')).toEqual(['LACE-1']);
    expect(keys('description ~ "sso"')).toEqual(['LACE-2']);
  });

  it('requires every term, in any order', () => {
    expect(keys('description ~ "page login"')).toEqual(['LACE-2']);
    expect(keys('description ~ "login missing"')).toEqual([]);
  });

  it('matches an inner quoted phrase exactly', () => {
    expect(keys('description ~ "\\"login page\\""')).toEqual(['LACE-2']);
    expect(keys('description ~ "\\"page login\\""')).toEqual([]);
  });

  it('tolerates wildcards', () => {
    expect(keys('summary ~ "cras*"')).toEqual(['LACE-10']);
    expect(keys('summary ~ "cr?sh"')).toEqual(['LACE-10']);
    expect(keys('summary ~ "pl*rm"')).toEqual(['LACE-1']);
  });

  it('!~ needs a value that does not contain the text', () => {
    expect(keys('summary !~ login')).toEqual(['LACE-1', 'LACE-3', 'LACE-10', 'OPS-1']);
    // LACE-3 and OPS-1 have no description, so they are not returned.
    expect(keys('description !~ login')).toEqual(['LACE-1', 'LACE-10']);
  });

  it('text searches summary, description and text custom fields', () => {
    expect(keys('text ~ crash')).toEqual(['LACE-10']);
    expect(keys('text ~ platform')).toEqual(['LACE-1']);
    expect(keys('text ~ "fixes"')).toEqual(['LACE-10']);
    expect(keys('text ~ foundation')).toEqual(['LACE-1']);
  });

  it('searches custom text fields by name or cf[] id', () => {
    expect(keys('"Release Notes" ~ editor')).toEqual(['LACE-10']);
    expect(keys('cf[10031] ~ editor')).toEqual(['LACE-10']);
  });
});

describe('dates', () => {
  it('compares date-only fields with literals', () => {
    expect(keys('due = "2026-03-18"')).toEqual(['LACE-2']);
    expect(keys('due = 2026-03-18')).toEqual(['LACE-2']);
    expect(keys('duedate = "2026/03/18"')).toEqual(['LACE-2']);
    expect(keys('due < "2026-03-18"')).toEqual(['LACE-10']);
    expect(keys('due <= "2026-03-18"')).toEqual(['LACE-2', 'LACE-10']);
    expect(keys('due > "2026-03-31"')).toEqual(['OPS-1']);
    expect(keys('due >= "2026-03-31"')).toEqual(['LACE-1', 'OPS-1']);
    expect(keys('due != "2026-03-18"')).toEqual(['LACE-1', 'LACE-10', 'OPS-1']);
    expect(keys('due in ("2026-03-18", "2026-03-10")')).toEqual(['LACE-2', 'LACE-10']);
  });

  it('a date-only literal with = matches any time that day on datetime fields', () => {
    expect(keys('created = "2026-03-18"')).toEqual(['LACE-2']);
    expect(keys('created = "2026-03-11"')).toEqual(['LACE-10']);
    expect(keys('created != "2026-03-18"')).toEqual(['LACE-1', 'LACE-3', 'LACE-10', 'OPS-1']);
  });

  it('accepts a time of day', () => {
    expect(keys('created >= "2026-03-18 08:00"')).toEqual(['LACE-2']);
    expect(keys('created > "2026-03-18 08:00"')).toEqual([]);
    expect(keys('created = "2026-03-18 08:00"')).toEqual(['LACE-2']);
    expect(keys('created < "2026/01/05 09:01"')).toEqual(['LACE-1', 'OPS-1']);
  });

  it('accepts offsets relative to now', () => {
    expect(keys('created >= -1d')).toEqual(['LACE-2']);
    // LACE-10 was created exactly seven days ago.
    expect(keys('created >= -7d')).toEqual(['LACE-2', 'LACE-10']);
    expect(keys('created > -7d')).toEqual(['LACE-2']);
    expect(keys('created >= -1w')).toEqual(['LACE-2', 'LACE-10']);
    expect(keys('created >= "-1w 1d"')).toEqual(['LACE-2', 'LACE-10']);
    expect(keys('updated < -2w')).toEqual(['OPS-1']);
    expect(keys('created > -3h')).toEqual(['LACE-2']);
    expect(keys('created > -90m')).toEqual([]);
    expect(keys('due <= 2w')).toEqual(['LACE-1', 'LACE-2', 'LACE-10']);
    expect(keys('due > 4w')).toEqual([]);
    expect(keys('due >= "3w 6d"')).toEqual(['OPS-1']);
  });

  it('resolves well-known date fields', () => {
    expect(keys('"Start date" = "2026-03-20"')).toEqual(['OPS-1']);
    expect(keys('"Start date" is EMPTY')).toEqual(['LACE-1', 'LACE-2', 'LACE-3', 'LACE-10']);
    expect(keys('resolved >= "2026-03-10"')).toEqual(['LACE-3']);
    expect(keys('resolutiondate is not EMPTY')).toEqual(['LACE-3']);
  });
});

describe('date functions', () => {
  it('now()', () => {
    // A date-only field is midnight, so an issue due today is already before now().
    expect(keys('due < now()')).toEqual(['LACE-2', 'LACE-10']);
    expect(keys('due >= now()')).toEqual(['LACE-1', 'OPS-1']);
    expect(keys('created < now()')).toEqual(ALL);
  });

  it('startOfDay() and endOfDay()', () => {
    expect(keys('created >= startOfDay()')).toEqual(['LACE-2']);
    expect(keys('due < startOfDay()')).toEqual(['LACE-10']);
    expect(keys('due = startOfDay()')).toEqual(['LACE-2']);
    expect(keys('due <= endOfDay()')).toEqual(['LACE-2', 'LACE-10']);
    expect(keys('updated >= startOfDay("-1d") AND updated < startOfDay()')).toEqual(['LACE-1']);
    expect(keys('updated >= startOfDay(-2d)')).toEqual(['LACE-1', 'LACE-2', 'LACE-10']);
    expect(keys('due <= endOfDay("+13d")')).toEqual(['LACE-1', 'LACE-2', 'LACE-10']);
    expect(keys('due <= endOfDay("+12d")')).toEqual(['LACE-2', 'LACE-10']);
    // A bare number increments by the function's own unit.
    expect(keys('updated >= startOfDay("-1")')).toEqual(['LACE-1', 'LACE-2']);
  });

  it('startOfWeek() and endOfWeek(), Monday first by default', () => {
    // The week is Mon 16 - Sun 22 March.
    expect(keys('updated >= startOfWeek()')).toEqual(['LACE-1', 'LACE-2', 'LACE-10']);
    expect(keys('created >= startOfWeek("-1w") AND created < startOfWeek()')).toEqual(['LACE-10']);
    expect(keys('due <= endOfWeek()')).toEqual(['LACE-2', 'LACE-10']);
    expect(keys('due > endOfWeek("+1w") AND due <= endOfWeek("+2w")')).toEqual(['LACE-1']);
  });

  it('startOfWeek() can start on Sunday', () => {
    // LACE-10 was updated on Monday 16 March; a Sunday-based week starts on the 15th.
    const sunday: JqlContext = { ...ctx, weekStartsOn: 'sunday' };
    expect(keys('updated >= startOfWeek("+1d")', sunday)).toEqual(['LACE-1', 'LACE-2', 'LACE-10']);
    expect(keys('updated >= startOfWeek("+1d")', ctx)).toEqual(['LACE-1', 'LACE-2']);
  });

  it('startOfMonth() and endOfMonth()', () => {
    expect(keys('created >= startOfMonth()')).toEqual(['LACE-2', 'LACE-10']);
    expect(keys('created >= startOfMonth("-1M") AND created < startOfMonth()')).toEqual(['LACE-3']);
    // Start of the month plus 14 days is the 15th.
    expect(keys('updated >= startOfMonth("+14d")')).toEqual(['LACE-1', 'LACE-2', 'LACE-10']);
    expect(keys('due <= endOfMonth()')).toEqual(['LACE-1', 'LACE-2', 'LACE-10']);
    expect(keys('due > endOfMonth() AND due <= endOfMonth("+1M")')).toEqual(['OPS-1']);
    // End of March minus one month is the end of February, not 28 March.
    expect(keys('updated > endOfMonth("-1M")')).toEqual(['LACE-1', 'LACE-2', 'LACE-3', 'LACE-10', 'OPS-1']);
    expect(keys('updated > endOfMonth("-1M") AND created < startOfMonth()')).toEqual(['LACE-1', 'LACE-3', 'OPS-1']);
  });

  it('startOfYear() and endOfYear()', () => {
    expect(keys('created < startOfYear()')).toEqual(['OPS-1']);
    expect(keys('created >= startOfYear()')).toEqual(['LACE-1', 'LACE-2', 'LACE-3', 'LACE-10']);
    expect(keys('created >= startOfYear("-1y") AND created <= endOfYear("-1y")')).toEqual(['OPS-1']);
    expect(keys('due <= endOfYear()')).toEqual(['LACE-1', 'LACE-2', 'LACE-10', 'OPS-1']);
  });
});

describe('other functions', () => {
  it('currentUser()', () => {
    expect(keys('assignee = currentUser()')).toEqual(['LACE-1', 'OPS-1']);
    expect(keys('assignee != currentUser()')).toEqual(['LACE-2', 'LACE-10']);
    expect(keys('reporter = currentUser() AND assignee = currentUser()')).toEqual(['OPS-1']);
  });

  it('currentUser() matches nothing when signed out', () => {
    const anonymous: JqlContext = { ...ctx, currentUser: null };
    expect(keys('assignee = currentUser()', anonymous)).toEqual([]);
  });

  it('membersOf()', () => {
    expect(keys('assignee in membersOf("dev")')).toEqual(['LACE-1', 'LACE-2', 'OPS-1']);
    expect(keys('assignee in membersOf(QA)')).toEqual(['LACE-10']);
    expect(keys('assignee not in membersOf("dev")')).toEqual(['LACE-10']);
    expect(keys('assignee in membersOf("nobody")')).toEqual([]);
  });

  it('sprint state functions', () => {
    expect(keys('sprint in openSprints()')).toEqual(['LACE-2', 'LACE-3']);
    expect(keys('sprint in closedSprints()')).toEqual(['LACE-2']);
    expect(keys('sprint in futureSprints()')).toEqual(['LACE-10']);
    expect(keys('sprint not in openSprints()')).toEqual(['LACE-10']);
  });

  it('version functions', () => {
    expect(keys('fixVersion in releasedVersions()')).toEqual(['LACE-1', 'LACE-2']);
    expect(keys('fixVersion in unreleasedVersions()')).toEqual(['LACE-10', 'OPS-1']);
    expect(keys('fixVersion in unreleasedVersions(LACE)')).toEqual(['LACE-10']);
    expect(keys('fixVersion in unreleasedVersions("OPS")')).toEqual(['OPS-1']);
    expect(keys('fixVersion = latestReleasedVersion(LACE)')).toEqual(['LACE-2']);
    expect(keys('fixVersion = earliestUnreleasedVersion()')).toEqual(['LACE-10', 'OPS-1']);
  });

  it('linkedIssues()', () => {
    expect(keys('issue in linkedIssues("LACE-10")')).toEqual(['LACE-2', 'OPS-1']);
    expect(keys('issue in linkedIssues(LACE-10, "is blocked by")')).toEqual(['LACE-2']);
    expect(keys('issue in linkedIssues(LACE-10, "blocks")')).toEqual([]);
    expect(keys('issue in linkedIssues(LACE-2, "blocks")')).toEqual(['LACE-10']);
    // "blocks" is read from OPS-1's side: OPS-1 blocks nothing, but is blocked by LACE-1.
    expect(keys('issue in linkedIssues(OPS-1, Blocks)')).toEqual([]);
    expect(keys('issue in linkedIssues(OPS-1, "is blocked by")')).toEqual(['LACE-1']);
    // A link type name that is not also a description matches both directions.
    expect(keys('issue in linkedIssues(OPS-1, Relates)')).toEqual(['LACE-10']);
    expect(keys('issue in linkedIssues(LACE-10, relates)')).toEqual(['OPS-1']);
    expect(keys('issue in linkedIssues(OPS-1, "relates to")')).toEqual(['LACE-10']);
    expect(keys('issue not in linkedIssues(LACE-10)')).toEqual(['LACE-1', 'LACE-3', 'LACE-10']);
    expect(keys('key in linkedIssues(lace-1)')).toEqual(['OPS-1']);
  });

  it('issue type functions', () => {
    expect(keys('issuetype in subTaskIssueTypes()')).toEqual(['LACE-3']);
    expect(keys('type in standardIssueTypes()')).toEqual(['LACE-1', 'LACE-2', 'LACE-10', 'OPS-1']);
  });
});

describe('logic', () => {
  it('AND binds tighter than OR', () => {
    expect(keys('project = OPS OR project = LACE AND type = Bug')).toEqual(['LACE-10', 'OPS-1']);
    expect(keys('type = Bug AND project = LACE OR project = OPS')).toEqual(['LACE-10', 'OPS-1']);
    expect(keys('(project = OPS OR project = LACE) AND type = Bug')).toEqual(['LACE-10']);
  });

  it('accepts && || and !', () => {
    expect(keys('project = LACE && type = Story')).toEqual(['LACE-2']);
    expect(keys('type = Story || type = Bug')).toEqual(['LACE-2', 'LACE-10']);
    expect(keys('project = LACE && !(type = Story || type = Bug)')).toEqual(['LACE-1', 'LACE-3']);
    expect(keys('! type = Story')).toEqual(['LACE-1', 'LACE-3', 'LACE-10', 'OPS-1']);
  });

  it('keywords and field names are case-insensitive', () => {
    expect(keys('PROJECT = lace and TYPE in (story, BUG) Or Key = ops-1')).toEqual(['LACE-2', 'LACE-10', 'OPS-1']);
    expect(keys('Assignee Is Not Empty AnD StatusCategory = done')).toEqual([]);
  });

  it('NOT is pushed down, so a negated clause still skips empty fields', () => {
    expect(keys('NOT assignee = "Bob Chen"')).toEqual(['LACE-1', 'LACE-10', 'OPS-1']);
    expect(keys('NOT (assignee = "Bob Chen" OR assignee = "Carol Diaz")')).toEqual(['LACE-1', 'OPS-1']);
    expect(keys('NOT (project = LACE AND type = Epic)')).toEqual(['LACE-2', 'LACE-3', 'LACE-10', 'OPS-1']);
    expect(keys('NOT NOT type = Epic')).toEqual(['LACE-1']);
    expect(keys('NOT assignee is EMPTY')).toEqual(['LACE-1', 'LACE-2', 'LACE-10', 'OPS-1']);
    expect(keys('NOT "Story Points" > 3')).toEqual(['LACE-3', 'LACE-10']);
    expect(keys('NOT labels in (backend)')).toEqual(['LACE-2', 'OPS-1']);
  });

  it('handles nested parentheses', () => {
    expect(keys('((project = LACE) AND ((type = Epic) OR (type = "Sub-task")))')).toEqual(['LACE-1', 'LACE-3']);
  });
});

describe('ORDER BY', () => {
  it('sorts numbers with empties last when ascending', () => {
    expect(keys('ORDER BY "Story Points" ASC')).toEqual(['LACE-3', 'LACE-10', 'LACE-2', 'OPS-1', 'LACE-1']);
    expect(keys('ORDER BY "Story Points" DESC')).toEqual(['LACE-1', 'OPS-1', 'LACE-2', 'LACE-10', 'LACE-3']);
  });

  it('sorts dates chronologically', () => {
    expect(keys('ORDER BY created')).toEqual(['OPS-1', 'LACE-1', 'LACE-3', 'LACE-10', 'LACE-2']);
    expect(keys('due is not EMPTY ORDER BY due DESC')).toEqual(['OPS-1', 'LACE-1', 'LACE-2', 'LACE-10']);
  });

  it('sorts priority with the most urgent first when descending', () => {
    expect(keys('ORDER BY priority DESC, key ASC')).toEqual(['LACE-10', 'LACE-1', 'LACE-2', 'OPS-1', 'LACE-3']);
    expect(keys('ORDER BY priority ASC, key DESC')).toEqual(['LACE-3', 'OPS-1', 'LACE-2', 'LACE-1', 'LACE-10']);
  });

  it('sorts status by category then name', () => {
    expect(keys('ORDER BY status, key')).toEqual(['LACE-2', 'OPS-1', 'LACE-1', 'LACE-10', 'LACE-3']);
  });

  it('sorts text case-insensitively and keys numerically', () => {
    expect(keys('ORDER BY summary')).toEqual(['LACE-10', 'LACE-2', 'LACE-1', 'OPS-1', 'LACE-3']);
    expect(keys('project = LACE ORDER BY key DESC')).toEqual(['LACE-10', 'LACE-3', 'LACE-2', 'LACE-1']);
    expect(keys('ORDER BY assignee, key')).toEqual(['LACE-1', 'OPS-1', 'LACE-2', 'LACE-10', 'LACE-3']);
  });

  it('applies several sort fields in order', () => {
    expect(keys('ORDER BY project DESC, "Story Points" DESC')).toEqual(['OPS-1', 'LACE-1', 'LACE-2', 'LACE-10', 'LACE-3']);
    expect(keys('ORDER BY type ASC, created DESC')).toEqual(['LACE-10', 'LACE-1', 'LACE-2', 'LACE-3', 'OPS-1']);
  });

  it('reports hasOrderBy and a neutral comparator without one', () => {
    const plain = compileJql('project = LACE', ctx);
    expect(plain.hasOrderBy).toBe(false);
    expect(plain.compare(issues[0]!, issues[1]!)).toBe(0);
    expect(compileJql('project = LACE ORDER BY key', ctx).hasOrderBy).toBe(true);
  });
});

describe('errors', () => {
  it('names an unknown field', () => {
    const err = errorOf('nosuchfield = 1');
    expect(err.message).toContain("'nosuchfield'");
    expect(err.position).toBe(0);
    expect(errorOf('project = LACE AND cf[99999] = 1').message).toContain('cf[99999]');
    expect(errorOf('ORDER BY nosuchfield').message).toContain("'nosuchfield'");
  });

  it('rejects history operators', () => {
    expect(errorOf('status WAS "In Progress"').message).toMatch(/not supported by the mock/);
    expect(errorOf('status CHANGED').message).toMatch(/not supported by the mock/);
  });

  it('rejects unknown and unsupported functions', () => {
    expect(errorOf('assignee = nobody()').message).toContain("'nobody'");
    expect(errorOf('issue in issueHistory()').message).toMatch(/not supported by the mock/);
  });

  it('rejects = on text fields and ordering on unordered fields', () => {
    expect(errorOf('summary = "Login page"').message).toContain("'summary'");
    expect(errorOf('status > Done').message).toContain("'>'");
    expect(errorOf('labels ~ back').message).toContain("'~'");
  });

  it('rejects malformed values', () => {
    expect(errorOf('"Story Points" > abc').message).toContain('not a number');
    expect(errorOf('created > "not a date"').message).toContain('is invalid');
    expect(errorOf('originalEstimate > "soon"').message).toContain('not a valid duration');
    expect(errorOf('statusCategory = Nope').message).toContain('does not exist');
    expect(errorOf('priority > Nope').message).toContain('does not exist');
    expect(errorOf('issue in linkedIssues(NOPE-1)').message).toContain("'NOPE-1'");
    expect(errorOf('issue in linkedIssues(LACE-1, "nonsense")').message).toContain("'nonsense'");
  });

  it('rejects list functions with = and lists with scalar operators', () => {
    expect(errorOf('sprint = openSprints()').message).toContain('IN');
    expect(errorOf('status = (Done, "To Do")').message).toContain('IN');
    expect(errorOf('status in Done').message).toContain('list');
    expect(errorOf('assignee is "Bob Chen"').message).toContain('EMPTY');
  });

  it('rejects syntax errors with a position', () => {
    expect(errorOf('project = ').message).toContain('value');
    expect(errorOf('project LACE').message).toContain('operator');
    expect(errorOf('(project = LACE').message).toContain("')'");
    expect(errorOf('project = LACE)').position).toBe(14);
    expect(errorOf('project = "LACE').message).toContain('not closed');
    expect(errorOf('project = LACE AND').message).toContain('field name');
    expect(errorOf('project = LACE type = Bug').message).toContain("'type'");
    expect(errorOf('status in ()').message).toContain('empty');
    expect(errorOf('project = LACE & type = Bug').message).toContain("'&'");
    expect(errorOf('project = LACE ORDER BY').message).toContain('ORDER BY');
  });

  it('validateJql returns messages instead of throwing', () => {
    expect(validateJql('project = LACE ORDER BY created DESC', ctx)).toEqual([]);
    expect(validateJql('', ctx)).toEqual([]);
    const problems = validateJql('nosuchfield = 1', ctx);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("'nosuchfield'");
  });
});

describe('quoting', () => {
  it('handles escapes and both quote styles', () => {
    expect(keys("summary ~ 'login'")).toEqual(['LACE-2']);
    expect(keys('assignee = "Alice Rossi"')).toEqual(keys("assignee = 'Alice Rossi'"));
    expect(keys('"status" = "Done"')).toEqual(['LACE-3']);
  });

  it('treats quoted keywords as values', () => {
    // A quoted "empty" is a literal value, not the EMPTY keyword.
    expect(keys('labels = "empty"')).toEqual([]);
  });
});
