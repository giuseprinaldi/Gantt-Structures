import { describe, expect, it } from 'vitest';
import type { FieldDef } from '../../../shared/types';
import { JiraError } from '../client';
import {
  AGILE_SPRINT,
  CLOUD_COMMENT,
  CLOUD_FIELDS,
  CLOUD_ISSUE,
  CLOUD_ISSUE_TYPES,
  CLOUD_USER,
  DC_COMMENT,
  DC_FIELDS,
  DC_ISSUE,
  DC_ISSUE_TYPES,
  DC_SUBTASK,
  DC_USER,
  ERROR_BAD_JQL,
  ERROR_FIELD,
  LINK_TYPES,
  PRIORITIES,
  STATUSES,
  TRANSITIONS,
  VERSION,
} from './fixtures';
import {
  adfToText,
  andJql,
  buildFieldModel,
  chunk,
  dateOnly,
  isoDateTime,
  jqlQuote,
  normalizeBoard,
  normalizeComment,
  normalizeIssue,
  normalizeIssueType,
  normalizeLinkTypes,
  normalizePriorities,
  normalizeSprint,
  normalizeStatus,
  normalizeTransitions,
  normalizeUser,
  normalizeVersion,
  parseLegacySprint,
  requestedFields,
  safeKeys,
  splitOrderBy,
  textToAdf,
  toJiraError,
  toJiraFields,
} from './normalize';
import type { Flavor, NormalizeContext, WriteContext } from './normalize';

function contextFor(flavor: Flavor): NormalizeContext & { model: ReturnType<typeof buildFieldModel> } {
  const model = buildFieldModel(flavor === 'cloud' ? CLOUD_FIELDS : DC_FIELDS, { flavor });
  return {
    model,
    flavor,
    fields: model.fields,
    epicLinkField: model.epicLinkField,
    issueTypeRules: { flavor, epicTypeNames: ['epic'] },
    priorityRanks: new Map(normalizePriorities(PRIORITIES).map((p) => [p.id, p.rank])),
  };
}

const field = (fields: FieldDef[], id: string): FieldDef => {
  const def = fields.find((f) => f.id === id);
  if (!def) throw new Error(`no field ${id}`);
  return def;
};

describe('buildFieldModel', () => {
  const { model } = contextFor('cloud');

  it('maps system fields to their kinds', () => {
    expect(field(model.fields, 'summary')).toMatchObject({ kind: 'string', custom: false, editable: true });
    expect(field(model.fields, 'description')).toMatchObject({ kind: 'text', editable: true });
    expect(field(model.fields, 'status')).toMatchObject({ kind: 'status', editable: false });
    expect(field(model.fields, 'labels')).toMatchObject({ kind: 'label', array: true, editable: true });
    expect(field(model.fields, 'fixVersions')).toMatchObject({ kind: 'version', array: true });
    expect(field(model.fields, 'timeoriginalestimate')).toMatchObject({ kind: 'duration', editable: true });
    expect(field(model.fields, 'timespent')).toMatchObject({ kind: 'duration', editable: false });
    expect(field(model.fields, 'parent')).toMatchObject({ kind: 'parent', editable: true });
    expect(field(model.fields, 'issuelinks')).toMatchObject({ kind: 'links', array: true, editable: false });
  });

  it('maps custom fields by schema', () => {
    expect(field(model.fields, 'customfield_10015')).toMatchObject({ kind: 'date', custom: true, editable: true });
    expect(field(model.fields, 'customfield_10020')).toMatchObject({ kind: 'sprint', array: true, editable: true });
    expect(field(model.fields, 'customfield_10050')).toMatchObject({ kind: 'option', editable: true });
    expect(field(model.fields, 'customfield_10051')).toMatchObject({ kind: 'text' });
    expect(field(model.fields, 'customfield_10052')).toMatchObject({ kind: 'option', array: true });
    expect(field(model.fields, 'customfield_10053')).toMatchObject({ kind: 'user', array: true });
    expect(field(model.fields, 'customfield_10054')).toMatchObject({ kind: 'option', editable: false });
    expect(field(model.fields, 'customfield_10019')).toMatchObject({ kind: 'string', editable: false });
  });

  it('leaves out fields it cannot represent, and the epic link', () => {
    const ids = model.fields.map((f) => f.id);
    expect(ids).not.toContain('attachment');
    expect(ids).not.toContain('customfield_10060');
    expect(ids).not.toContain('customfield_10014');
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('finds the well-known fields', () => {
    expect(model.wellKnown).toEqual({
      startDate: 'customfield_10015',
      storyPoints: 'customfield_10026',
      sprint: 'customfield_10020',
      rank: 'customfield_10019',
      epicName: 'customfield_10011',
    });
    expect(model.epicLinkField).toBeUndefined();
    expect(model.warnings).toEqual([]);
  });

  it('gives JQL names in lower case, the unambiguous cf[...] form first for custom fields', () => {
    expect(field(model.fields, 'customfield_10015').jqlNames).toEqual(['cf[10015]', 'start date']);
    expect(field(model.fields, 'fixVersions').jqlNames).toContain('fixversion');
    expect(field(model.fields, 'issuetype').jqlNames).toEqual(['issuetype', 'type']);
    for (const f of model.fields) {
      expect(f.jqlNames.length).toBeGreaterThan(0);
      for (const name of f.jqlNames) expect(name).toBe(name.toLowerCase());
    }
  });

  it('on Data Center, keeps the epic link aside and adds the parent field Jira does not list', () => {
    const dc = contextFor('datacenter').model;
    expect(dc.epicLinkField).toBe('customfield_10014');
    expect(dc.parentLinkField).toBe('customfield_10100');
    expect(dc.fields.map((f) => f.id)).not.toContain('customfield_10100');
    expect(contextFor('cloud').model.parentLinkField).toBeUndefined();
    expect(field(dc.fields, 'parent')).toMatchObject({ kind: 'parent', editable: true, custom: false });
    expect(dc.wellKnown.sprint).toBe('customfield_10020');
    expect(field(dc.fields, 'customfield_10020')).toMatchObject({ kind: 'sprint', array: true });
  });

  it('honours overrides by id or by name, and reports ones that match nothing', () => {
    const byId = buildFieldModel(CLOUD_FIELDS, { flavor: 'cloud', overrides: { storyPoints: 'customfield_10016' } });
    expect(byId.wellKnown.storyPoints).toBe('customfield_10016');
    const byName = buildFieldModel(CLOUD_FIELDS, { flavor: 'cloud', overrides: { storyPoints: 'story point estimate' } });
    expect(byName.wellKnown.storyPoints).toBe('customfield_10016');
    const missing = buildFieldModel(CLOUD_FIELDS, { flavor: 'cloud', overrides: { startDate: 'Kickoff' } });
    expect(missing.wellKnown.startDate).toBe('customfield_10015');
    expect(missing.warnings.join(' ')).toContain('Kickoff');
  });

  it('can be limited to chosen custom fields; well-known ones always stay', () => {
    const limited = buildFieldModel(CLOUD_FIELDS, { flavor: 'cloud', customFields: ['Team', 'customfield_10053', 'nope'] });
    const custom = limited.fields.filter((f) => f.custom).map((f) => f.id).sort();
    expect(custom).toEqual(['customfield_10011', 'customfield_10015', 'customfield_10019', 'customfield_10020', 'customfield_10026', 'customfield_10050', 'customfield_10053']);
    expect(limited.warnings.join(' ')).toContain('nope');
  });

  it('lists what to request from Jira', () => {
    const dc = contextFor('datacenter');
    expect(requestedFields(dc)).toContain('customfield_10014');
    expect(requestedFields(contextFor('cloud'))).not.toContain('customfield_10014');
  });
});

describe('normalizeIssue on Cloud', () => {
  const ctx = contextFor('cloud');
  const issue = normalizeIssue(CLOUD_ISSUE, ctx);
  const f = issue.fields;

  it('keeps id and key', () => {
    expect(issue.id).toBe('10042');
    expect(issue.key).toBe('PLAT-42');
  });

  it('normalizes simple values', () => {
    expect(f.summary).toBe('OIDC login flow');
    expect(f.duedate).toBe('2026-12-18');
    expect(f.customfield_10015).toBe('2026-12-01');
    expect(f.customfield_10026).toBe(5);
    expect(f.timeoriginalestimate).toBe(57600);
    expect(f.labels).toEqual(['security', 'sso']);
    expect(f.resolution).toBeNull();
    expect(f.resolutiondate).toBeNull();
    expect(f.customfield_10011).toBe('');
    expect(f.customfield_10019).toBe('0|i000ab:');
  });

  it('turns date-times into ISO-8601', () => {
    expect(f.created).toBe('2026-10-01T07:15:22.345Z');
    expect(f.updated).toBe('2026-12-03T15:02:11.000Z');
  });

  it('flattens rich text', () => {
    expect(f.description).toBe('Support authorization code flow.\n\n- PKCE\n- Refresh tokens\n\nAsk @Mia Krystof\nbefore changing scopes.');
    expect(f.customfield_10051).toBe('Pair with security.');
  });

  it('normalizes people by accountId', () => {
    expect(f.assignee).toEqual({
      id: '5b10a2844c20165700ede21g',
      name: 'Mia Krystof',
      email: 'mia@example.com',
      active: true,
      avatarUrl: 'https://avatar.example.com/mia-48.png',
      groups: ['jira-software-users', 'platform-team'],
    });
    expect((f.reporter as { id: string; email?: string }).id).toBe('5b10ac8d82e05b22cc7d4ef5');
    expect(f.reporter).not.toHaveProperty('email');
    expect((f.customfield_10053 as unknown[]).length).toBe(1);
  });

  it('normalizes reference values', () => {
    expect(f.status).toEqual({ id: '10001', name: 'In Progress', category: 'indeterminate' });
    expect(f.issuetype).toEqual({ id: '10001', name: 'Story', subtask: false, level: 0, iconUrl: 'https://example.atlassian.net/story.svg' });
    expect(f.priority).toMatchObject({ id: '2', name: 'High', rank: 1 });
    expect(f.project).toEqual({ id: '10000', key: 'PLAT', name: 'Platform' });
    expect(f.components).toEqual([{ id: '10010', name: 'Auth', projectKey: 'PLAT' }]);
    expect(f.fixVersions).toEqual([{ id: '10001', name: '2027.1', projectKey: 'PLAT', released: false, releaseDate: '2027-01-25' }]);
    expect(f.versions).toEqual([]);
    expect(f.customfield_10050).toEqual({ id: '10100', name: 'Identity' });
    expect(f.customfield_10052).toEqual([{ id: '10200', name: 'Web' }, { id: '10201', name: 'iOS' }]);
    expect(f.customfield_10054).toEqual({ id: '10300', name: 'Europe - Italy' });
  });

  it('reads the parent from the parent field', () => {
    expect(f.parent).toEqual({ id: '10007', key: 'PLAT-7' });
  });

  it('reads link direction from which end is named', () => {
    expect(f.issuelinks).toEqual([
      { id: '20001', typeId: '10000', direction: 'outward', key: 'PLAT-43' },
      { id: '20002', typeId: '10000', direction: 'inward', key: 'PLAT-41' },
    ]);
  });

  it('normalizes sprints given as objects', () => {
    expect(f.customfield_10020).toEqual([
      { id: '37', name: 'PLAT Sprint 6', state: 'closed', startDate: '2026-11-16', endDate: '2026-11-30', boardId: '3' },
      { id: '38', name: 'PLAT Sprint 7', state: 'active', startDate: '2026-11-30', endDate: '2026-12-14', boardId: '3' },
    ]);
  });

  it('gives every known field a value, and nothing else', () => {
    expect(Object.keys(f).sort()).toEqual(ctx.fields.map((d) => d.id).sort());
    const bare = normalizeIssue({ id: '1', key: 'X-1', fields: {} }, ctx).fields;
    for (const def of ctx.fields) {
      if (def.array) expect(bare[def.id]).toEqual([]);
      else if (def.kind === 'string' || def.kind === 'text') expect(bare[def.id]).toBe('');
      else expect(bare[def.id]).toBeNull();
    }
  });
});

describe('normalizeIssue on Data Center', () => {
  const ctx = contextFor('datacenter');
  const f = normalizeIssue(DC_ISSUE, ctx).fields;

  it('identifies people by username', () => {
    expect(f.assignee).toMatchObject({ id: 'fred', name: 'Fred F. User', email: 'fred@example.com' });
    expect((f.customfield_10053 as { id: string }[])[0]!.id).toBe('fred');
  });

  it('keeps wiki text as it is', () => {
    expect(f.description).toBe('Support *authorization code* flow.\n\n* PKCE\n* Refresh tokens');
  });

  it('reads the epic from the Epic Link field', () => {
    expect(f.parent).toEqual({ id: 'PLAT-7', key: 'PLAT-7' });
    expect(f).not.toHaveProperty('customfield_10014');
  });

  it('reads the parent of an epic from the Parent Link, as a key or as an object around one', () => {
    const withLink: NormalizeContext = { ...ctx, parentLinkField: 'customfield_10100' };
    const epic = (link: unknown) => normalizeIssue({ ...DC_ISSUE, fields: { ...DC_ISSUE.fields, customfield_10014: null, customfield_10100: link } }, withLink).fields;
    expect(epic('ROAD-3').parent).toEqual({ id: 'ROAD-3', key: 'ROAD-3' });
    expect(epic({ id: 12, key: 'ROAD-3' }).parent).toEqual({ id: '12', key: 'ROAD-3' });
    expect(epic({ data: { id: 12, key: 'ROAD-3' } }).parent).toEqual({ id: '12', key: 'ROAD-3' });
    expect(epic(null).parent).toBeNull();
    expect(epic('ROAD-3')).not.toHaveProperty('customfield_10100');
    // The Epic Link still wins for an issue in an epic.
    expect(normalizeIssue(DC_ISSUE, withLink).fields.parent).toEqual({ id: 'PLAT-7', key: 'PLAT-7' });
    expect(requestedFields(withLink)).toContain('customfield_10100');
  });

  it('reads a sub-task parent from the parent field', () => {
    expect(normalizeIssue(DC_SUBTASK, ctx).fields.parent).toEqual({ id: '10042', key: 'PLAT-42' });
  });

  it('works out the issue type level from the sub-task flag and the epic names', () => {
    expect(f.issuetype).toMatchObject({ name: 'Story', level: 0 });
    const types = DC_ISSUE_TYPES.map((t) => normalizeIssueType(t, ctx.issueTypeRules));
    expect(types.map((t) => [t!.name, t!.level])).toEqual([['Epic', 1], ['Story', 0], ['Task', 0], ['Sub-task', -1]]);
  });

  it('parses legacy sprint strings, including names with commas', () => {
    expect(f.customfield_10020).toEqual([
      { id: '37', name: 'PLAT Sprint 6', state: 'closed', startDate: '2026-11-16', endDate: '2026-11-30', boardId: '3' },
      { id: '38', name: 'PLAT Sprint 7, hardening', state: 'active', startDate: '2026-11-30', endDate: '2026-12-14', boardId: '3' },
    ]);
  });
});

describe('reference data', () => {
  it('users', () => {
    expect(normalizeUser(CLOUD_USER, 'cloud')!.id).toBe(CLOUD_USER.accountId);
    expect(normalizeUser(DC_USER, 'datacenter')!.id).toBe('fred');
    expect(normalizeUser(null, 'cloud')).toBeNull();
    expect(normalizeUser({ displayName: 'No id' }, 'cloud')).toBeNull();
  });

  it('statuses, with unknown categories counted as not started', () => {
    expect(STATUSES.map((s) => normalizeStatus(s)!.category)).toEqual(['new', 'indeterminate', 'done', 'new']);
  });

  it('issue types take their level from Cloud when given', () => {
    const types = CLOUD_ISSUE_TYPES.map((t) => normalizeIssueType(t, { flavor: 'cloud', epicTypeNames: [] })!);
    expect(types.map((t) => t.level)).toEqual([1, 0, 0, -1, 2]);
    expect(types[3]!.subtask).toBe(true);
  });

  it('priorities are ranked by position', () => {
    expect(normalizePriorities(PRIORITIES).map((p) => [p.name, p.rank])).toEqual([['Highest', 0], ['High', 1], ['Medium', 2]]);
  });

  it('link types', () => {
    expect(normalizeLinkTypes(LINK_TYPES)[0]).toEqual({ id: '10000', name: 'Blocks', outward: 'blocks', inward: 'is blocked by' });
    expect(normalizeLinkTypes({})).toEqual([]);
  });

  it('versions, sprints and boards', () => {
    expect(normalizeVersion(VERSION, 'PLAT')).toEqual({ id: '10001', name: '2027.1', projectKey: 'PLAT', released: false, startDate: '2026-11-25', releaseDate: '2027-01-25' });
    expect(normalizeSprint(AGILE_SPRINT)).toEqual({ id: '38', name: 'PLAT Sprint 7', state: 'active', startDate: '2026-11-30', endDate: '2026-12-14', boardId: '3' });
    expect(normalizeBoard({ id: 3, name: 'PLAT board', type: 'scrum' }, 'project = PLAT ORDER BY Rank')).toEqual({ id: '3', name: 'PLAT board', type: 'scrum', jql: 'project = PLAT ORDER BY Rank' });
    expect(normalizeBoard({ id: 4, name: 'Ops', type: 'kanban' }, '')!.type).toBe('kanban');
  });

  it('legacy sprints with missing dates', () => {
    expect(parseLegacySprint('com.atlassian.greenhopper.service.sprint.Sprint@1689feb[id=2,rapidViewId=1,state=FUTURE,name=Sprint 2,startDate=<null>,endDate=<null>,completeDate=<null>,sequence=2]')).toEqual({
      id: '2',
      name: 'Sprint 2',
      state: 'future',
      boardId: '1',
    });
    expect(parseLegacySprint('not a sprint')).toBeNull();
  });

  it('comments and transitions', () => {
    expect(normalizeComment(CLOUD_COMMENT, 'cloud')).toMatchObject({ id: '30001', body: 'Looks good to me.', created: '2026-12-02T10:30:00.000Z', author: { name: 'Mia Krystof' } });
    expect(normalizeComment(DC_COMMENT, 'datacenter')).toMatchObject({ body: 'Looks good to me.', author: { id: 'fred' } });
    expect(normalizeTransitions(TRANSITIONS)).toEqual([
      { id: '21', name: 'Start review', to: { id: '10003', name: 'In Review', category: 'indeterminate' } },
      { id: '31', name: 'Done', to: { id: '10002', name: 'Done', category: 'done' } },
    ]);
  });

  it('dates', () => {
    expect(isoDateTime('2024-01-22T19:59:46.982+0000')).toBe('2024-01-22T19:59:46.982Z');
    expect(isoDateTime('2024-01-22T19:59:46.982+10:00')).toBe('2024-01-22T09:59:46.982Z');
    expect(isoDateTime('')).toBeNull();
    expect(isoDateTime('rubbish')).toBeNull();
    expect(dateOnly('2026-11-30T09:00:00.000+01:00')).toBe('2026-11-30');
    expect(dateOnly(null)).toBeNull();
  });
});

describe('rich text', () => {
  it('round-trips plain text through ADF', () => {
    const text = 'First line\nsecond line\n\nNew paragraph';
    const adf = textToAdf(text);
    expect(adf).toEqual({
      type: 'doc',
      version: 1,
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'First line' }, { type: 'hardBreak' }, { type: 'text', text: 'second line' }] },
        { type: 'paragraph', content: [{ type: 'text', text: 'New paragraph' }] },
      ],
    });
    expect(adfToText(adf)).toBe(text);
  });

  it('reads numbered lists, code and nested lists', () => {
    const doc = {
      type: 'doc',
      version: 1,
      content: [
        { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Steps' }] },
        {
          type: 'orderedList',
          content: [
            { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'One' }] }] },
            {
              type: 'listItem',
              content: [
                { type: 'paragraph', content: [{ type: 'text', text: 'Two' }] },
                { type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Inner' }] }] }] },
              ],
            },
          ],
        },
        { type: 'codeBlock', attrs: { language: 'sh' }, content: [{ type: 'text', text: 'npm test\nnpm start' }] },
        { type: 'panel', attrs: { panelType: 'info' }, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Note' }] }] },
      ],
    };
    expect(adfToText(doc)).toBe('Steps\n\n1. One\n2. Two\n  - Inner\n\nnpm test\nnpm start\n\nNote');
  });

  it('copes with nothing', () => {
    expect(adfToText(null)).toBe('');
    expect(adfToText('already text')).toBe('already text');
    expect(textToAdf('')).toEqual({ type: 'doc', version: 1, content: [] });
  });
});

describe('toJiraFields', () => {
  const writeCtx = (flavor: Flavor, extra: Partial<WriteContext> = {}): WriteContext => {
    const ctx = contextFor(flavor);
    return { flavor, fields: ctx.fields, epicLinkField: ctx.epicLinkField, subtask: false, ...extra };
  };

  it('writes simple values and clears them with null', () => {
    const cloud = writeCtx('cloud');
    expect(toJiraFields({ summary: 'New title', duedate: '2026-12-24', customfield_10026: 8 }, cloud)).toEqual({
      summary: 'New title',
      duedate: '2026-12-24',
      customfield_10026: 8,
    });
    expect(toJiraFields({ duedate: null, customfield_10026: null, customfield_10015: '' }, cloud)).toEqual({
      duedate: null,
      customfield_10026: null,
      customfield_10015: null,
    });
  });

  it('writes people by accountId on Cloud and by username on Data Center', () => {
    expect(toJiraFields({ assignee: 'abc123' }, writeCtx('cloud'))).toEqual({ assignee: { accountId: 'abc123' } });
    expect(toJiraFields({ assignee: 'fred' }, writeCtx('datacenter'))).toEqual({ assignee: { name: 'fred' } });
    expect(toJiraFields({ assignee: null }, writeCtx('cloud'))).toEqual({ assignee: null });
    expect(toJiraFields({ customfield_10053: ['a', 'b'] }, writeCtx('cloud'))).toEqual({ customfield_10053: [{ accountId: 'a' }, { accountId: 'b' }] });
  });

  it('writes reference values by id, arrays whole', () => {
    const cloud = writeCtx('cloud');
    expect(toJiraFields({ priority: '2', customfield_10050: '10100' }, cloud)).toEqual({ priority: { id: '2' }, customfield_10050: { id: '10100' } });
    expect(toJiraFields({ fixVersions: ['10001', '10002'], components: [], labels: ['a', ' b ', ''] }, cloud)).toEqual({
      fixVersions: [{ id: '10001' }, { id: '10002' }],
      components: [],
      labels: ['a', 'b'],
    });
    expect(toJiraFields({ customfield_10052: ['10200'] }, cloud)).toEqual({ customfield_10052: [{ id: '10200' }] });
    expect(toJiraFields({ customfield_10050: null }, cloud)).toEqual({ customfield_10050: null });
  });

  it('writes the sprint as one number: the last id given', () => {
    const cloud = writeCtx('cloud');
    expect(toJiraFields({ customfield_10020: ['37', '38'] }, cloud)).toEqual({ customfield_10020: 38 });
    expect(toJiraFields({ customfield_10020: [] }, cloud)).toEqual({ customfield_10020: null });
    expect(() => toJiraFields({ customfield_10020: ['next'] }, cloud)).toThrow(JiraError);
  });

  it('writes estimates through timetracking, in minutes', () => {
    const cloud = writeCtx('cloud');
    expect(toJiraFields({ timeoriginalestimate: 7200, timeestimate: 5400 }, cloud)).toEqual({ timetracking: { originalEstimate: '120m', remainingEstimate: '90m' } });
    expect(toJiraFields({ timeestimate: null }, cloud)).toEqual({ timetracking: { remainingEstimate: '0m' } });
    expect(toJiraFields({ timeestimate: null, summary: 'x' }, { ...cloud, creating: true })).toEqual({ summary: 'x' });
  });

  it('writes rich text as ADF on Cloud and as a string on Data Center', () => {
    expect(toJiraFields({ description: 'Hello' }, writeCtx('cloud'))).toEqual({
      description: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Hello' }] }] },
    });
    expect(toJiraFields({ description: 'Hello' }, writeCtx('datacenter'))).toEqual({ description: 'Hello' });
    expect(toJiraFields({ description: '' }, writeCtx('cloud'))).toEqual({ description: null });
  });

  it('writes the parent through the parent field on Cloud', () => {
    expect(toJiraFields({ parent: 'PLAT-7' }, writeCtx('cloud'))).toEqual({ parent: { key: 'PLAT-7' } });
    expect(toJiraFields({ parent: null }, writeCtx('cloud'))).toEqual({ parent: null });
  });

  it('writes the parent through the Epic Link on Data Center', () => {
    expect(toJiraFields({ parent: 'PLAT-7' }, writeCtx('datacenter'))).toEqual({ customfield_10014: 'PLAT-7' });
    expect(toJiraFields({ parent: null }, writeCtx('datacenter'))).toEqual({ customfield_10014: null });
  });

  it('on Data Center an epic or higher takes its parent through the Parent Link', () => {
    const above = { level: 1, parentLinkField: 'customfield_10100' };
    expect(toJiraFields({ parent: 'ROAD-3' }, writeCtx('datacenter', above))).toEqual({ customfield_10100: 'ROAD-3' });
    expect(toJiraFields({ parent: null }, writeCtx('datacenter', above))).toEqual({ customfield_10100: null });
    expect(toJiraFields({ parent: 'ROAD-1' }, writeCtx('datacenter', { ...above, level: 2 }))).toEqual({ customfield_10100: 'ROAD-1' });
    expect(() => toJiraFields({ parent: 'ROAD-3' }, writeCtx('datacenter', { level: 1 }))).toThrow(/no Parent Link field/);
    // A story still goes through the Epic Link, and Cloud uses parent at every level.
    expect(toJiraFields({ parent: 'PLAT-7' }, writeCtx('datacenter', { ...above, level: 0 }))).toEqual({ customfield_10014: 'PLAT-7' });
    expect(toJiraFields({ parent: 'ROAD-3' }, writeCtx('cloud', { level: 1 }))).toEqual({ parent: { key: 'ROAD-3' } });
  });

  it('on Data Center a sub-task gets its parent at creation and cannot change it later', () => {
    expect(toJiraFields({ parent: 'PLAT-42' }, writeCtx('datacenter', { subtask: true, creating: true }))).toEqual({ parent: { key: 'PLAT-42' } });
    expect(() => toJiraFields({ parent: 'PLAT-43' }, writeCtx('datacenter', { subtask: true }))).toThrow(/cannot move a sub-task/);
    expect(() => toJiraFields({ parent: null }, writeCtx('datacenter', { subtask: true }))).toThrow(/must have a parent/);
  });

  it('refuses unknown fields, read-only fields and malformed values with a 400', () => {
    const cloud = writeCtx('cloud');
    const failure = (writes: Record<string, unknown>): JiraError => {
      try {
        toJiraFields(writes, cloud);
      } catch (err) {
        return err as JiraError;
      }
      throw new Error('accepted');
    };
    expect(failure({ nope: 1 })).toMatchObject({ status: 400, message: 'Field nope does not exist.' });
    expect(failure({ status: '10001' })).toMatchObject({ status: 400, message: 'Field "Status" cannot be edited.' });
    expect(failure({ duedate: '24/12/2026' }).status).toBe(400);
    expect(failure({ customfield_10026: 'many' }).status).toBe(400);
    expect(failure({ timeestimate: -5 }).status).toBe(400);
  });
});

describe('JQL helpers', () => {
  it('splits ORDER BY off, ignoring quoted text', () => {
    expect(splitOrderBy('project = A ORDER BY rank')).toEqual({ where: 'project = A', orderBy: 'ORDER BY rank' });
    expect(splitOrderBy('project = A order   by created DESC, key')).toEqual({ where: 'project = A', orderBy: 'order   by created DESC, key' });
    expect(splitOrderBy('summary ~ "order by date"')).toEqual({ where: 'summary ~ "order by date"', orderBy: '' });
    expect(splitOrderBy('summary ~ "order by date" ORDER BY key')).toEqual({ where: 'summary ~ "order by date"', orderBy: 'ORDER BY key' });
    expect(splitOrderBy('ORDER BY created')).toEqual({ where: '', orderBy: 'ORDER BY created' });
    expect(splitOrderBy('labels = reorder')).toEqual({ where: 'labels = reorder', orderBy: '' });
    expect(splitOrderBy('(a = 1)order by key')).toEqual({ where: '(a = 1)', orderBy: 'order by key' });
  });

  it('adds a clause while keeping ORDER BY last', () => {
    expect(andJql('a = 1 OR b = 2 ORDER BY key', 'project in ("X")')).toBe('(a = 1 OR b = 2) AND project in ("X") ORDER BY key');
    expect(andJql('', 'project in ("X")')).toBe('project in ("X")');
    expect(andJql('ORDER BY key', 'project in ("X")')).toBe('project in ("X") ORDER BY key');
  });

  it('quotes values and keeps only well-formed keys', () => {
    expect(jqlQuote('My "big" project\\')).toBe('"My \\"big\\" project\\\\"');
    expect(safeKeys(['A-1', 'A-1', 'B2_X-30', 'A-1) OR project = SECRET --', '', '-1'])).toEqual(['A-1', 'B2_X-30']);
    expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
  });
});

describe('toJiraError', () => {
  it('joins Jira error messages', () => {
    const err = toJiraError(400, ERROR_BAD_JQL, 'fallback');
    expect(err).toBeInstanceOf(JiraError);
    expect(err.status).toBe(400);
    expect(err.message).toBe("Field 'universe' does not exist or you do not have permission to view it.");
  });

  it('names the field for field errors', () => {
    expect(toJiraError(400, ERROR_FIELD, 'fallback').message).toContain('customfield_10026:');
  });

  it('keeps 401, 403 and 404; turns other client errors into 400 and server trouble into 502', () => {
    expect(toJiraError(401, '', 'x').status).toBe(401);
    expect(toJiraError(403, {}, 'x').status).toBe(403);
    expect(toJiraError(404, { errorMessages: ['Issue Does Not Exist'] }, 'x')).toMatchObject({ status: 404, message: 'Issue Does Not Exist' });
    expect(toJiraError(409, {}, 'fallback text')).toMatchObject({ status: 400, message: 'fallback text' });
    expect(toJiraError(500, '<html>Oops</html>', 'Jira answered 500.')).toMatchObject({ status: 502, message: 'Jira answered 500.' });
    expect(toJiraError(429, '', 'x').status).toBe(502);
  });
});
