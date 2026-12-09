import { describe, expect, it } from 'vitest';
import type { OpsResponse, StructureOp } from '../shared/api';
import { indexForest } from '../shared/forest/tree';
import type { ForestPayload, GeneratorSpec, Issue, IssueType, StructureDoc, StructureSummary, User } from '../shared/types';
import { issueKeyOf, itemType } from '../shared/values';
import { buildApp } from './app';
import { MOCK_USER_HEADER, MockAuthProvider } from './auth';
import { CF } from './jira/mock/dataset';
import { MockJira } from './jira/mock/mockJira';
import { seedDemoStructures } from './seedDemo';
import { MemoryStore } from './store/store';

const TODAY = '2026-12-08';

function setup() {
  const jira = new MockJira({ today: TODAY, now: () => new Date(`${TODAY}T12:00:00Z`) });
  const app = buildApp({
    store: new MemoryStore(),
    jira,
    auth: new MockAuthProvider(() => jira.listUsers()),
    options: { forestCacheMs: 0, adminUserIds: [] },
  });
  const call = async <T>(method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, body?: unknown, user = 'u1') => {
    const res = await app.server.inject({
      method,
      url: `/api${url}`,
      headers: { [MOCK_USER_HEADER]: user },
      ...(body === undefined ? {} : { payload: body as object }),
    });
    return { status: res.statusCode, body: (res.body ? JSON.parse(res.body) : undefined) as T, headers: res.headers };
  };
  const create = async (template: object, everyone = 'edit') =>
    (await call<StructureDoc>('POST', '/structures', { name: 'Test', template, everyone })).body;
  const forest = async (id: string, user = 'u1') => (await call<ForestPayload>('GET', `/structures/${id}/forest`, undefined, user)).body;
  const ops = (id: string, list: StructureOp[], user = 'u1') => call<OpsResponse>('POST', `/structures/${id}/ops`, { ops: list }, user);
  const addGen = (id: string, spec: GeneratorSpec, parentId: string | null = null) => ops(id, [{ op: 'addGenerator', spec, parentId }]);
  return { jira, app, call, create, forest, ops, addGen };
}

const typeOf = (f: ForestPayload, key: string) => (f.issues[key]!.fields.issuetype as IssueType).name;
const summaryOf = (f: ForestPayload, key: string) => String(f.issues[key]!.fields.summary);
const topRows = (f: ForestPayload) => f.rows.filter((r) => r.depth === 0);
const rowOf = (f: ForestPayload, key: string) => f.rows.find((r) => r.item === `issue/${key}`)!;
const keyBySummary = (f: ForestPayload, summary: string) =>
  Object.values(f.issues).find((i) => i.fields.summary === summary)!.key;

describe('structure generation', () => {
  it('builds an epic > story > sub-task hierarchy without top-level duplicates', async () => {
    const t = setup();
    const doc = await t.create({ kind: 'agile', jql: 'project = PLAT', subtasks: true });
    const f = await t.forest(doc.id);
    expect(f.warnings).toEqual([]);
    const index = indexForest(f.rows);

    const top = topRows(f).map((r) => issueKeyOf(r.item)!);
    const topTypes = top.map((k) => typeOf(f, k));
    expect(topTypes.filter((n) => n === 'Epic')).toHaveLength(6);
    // The only non-epic at the top is the story that belongs to no epic.
    expect(top.filter((k) => typeOf(f, k) !== 'Epic').map((k) => summaryOf(f, k))).toEqual(['Webhook delivery retries']);

    for (const row of f.rows) {
      const key = issueKeyOf(row.item)!;
      const parentRow = index.parent.get(row.id);
      const parentField = f.issues[key]!.fields.parent as { key: string } | null;
      // An epic's initiative lives in another project, which this structure does not include.
      if (parentField && f.issues[parentField.key]) expect(issueKeyOf(index.byId.get(parentRow!)!.item)).toBe(parentField.key);
      else expect(parentRow).toBeNull();
    }
    // Each issue appears exactly once.
    expect(new Set(f.rows.map((r) => r.item)).size).toBe(f.rows.length);
    expect(f.rows.some((r) => r.depth === 2 && typeOf(f, issueKeyOf(r.item)!) === 'Sub-task')).toBe(true);
  });

  it('nests every level above epics: theme > initiative > epic > story > sub-task', async () => {
    const t = setup();
    const doc = await t.create({ kind: 'agile', jql: 'project in (ROAD, PLAT, MOB)', subtasks: true });
    const f = await t.forest(doc.id);
    expect(f.warnings).toEqual([]);
    const index = indexForest(f.rows);
    for (const row of f.rows) {
      const key = issueKeyOf(row.item)!;
      const parentRow = index.parent.get(row.id);
      const parentField = f.issues[key]!.fields.parent as { key: string } | null;
      if (parentField) expect(issueKeyOf(index.byId.get(parentRow!)!.item)).toBe(parentField.key);
      else expect(parentRow).toBeNull();
    }
    expect(new Set(f.rows.map((r) => r.item)).size).toBe(f.rows.length);
    const depthOf = (name: string) => [...new Set(f.rows.filter((r) => typeOf(f, issueKeyOf(r.item)!) === name).map((r) => r.depth))].sort();
    expect(depthOf('Theme')).toEqual([0]);
    // One initiative has no theme, one epic has no initiative, and one story has no epic: they sit at the top.
    expect(depthOf('Initiative')).toEqual([0, 1]);
    expect(depthOf('Epic')).toEqual([0, 1, 2]);
    expect(depthOf('Sub-task')).toContain(4);
    expect(Math.max(...f.rows.map((r) => r.depth))).toBe(4);
    const top = topRows(f).map((r) => summaryOf(f, issueKeyOf(r.item)!));
    expect(top).toEqual(expect.arrayContaining(['Enterprise readiness', 'Reliability at scale', 'Mobile growth', 'Developer ecosystem', 'Accessibility audit fixes']));
    // An initiative's epics come from more than one project.
    const identity = rowOf(f, keyBySummary(f, 'Identity and access for enterprise customers'));
    expect(index.children.get(identity.id)!.map((id) => summaryOf(f, issueKeyOf(index.byId.get(id)!.item)!)).sort()).toEqual([
      'Single sign-on rollout',
      'Tenant isolation hardening',
    ]);
  });

  it('stops at the chosen level for a roadmap, without loading what is below', async () => {
    const t = setup();
    const doc = await t.create({ kind: 'gantt', jql: 'project in (ROAD, PLAT, MOB)', subtasks: false, minLevel: 1 });
    expect(doc.gantt.enabled).toBe(true);
    const f = await t.forest(doc.id);
    expect(f.warnings).toEqual([]);
    const types = new Set(Object.keys(f.issues).map((k) => typeOf(f, k)));
    expect([...types].sort()).toEqual(['Epic', 'Initiative', 'Theme']);
    expect(Math.max(...f.rows.map((r) => r.depth))).toBe(2);
    expect(f.rows.filter((r) => typeOf(f, issueKeyOf(r.item)!) === 'Epic')).toHaveLength(10);

    // One level higher: themes and initiatives only.
    const higher = await t.create({ kind: 'agile', jql: 'project in (ROAD, PLAT, MOB)', subtasks: false, minLevel: 2 });
    const g = await t.forest(higher.id);
    expect([...new Set(Object.keys(g.issues).map((k) => typeOf(g, k)))].sort()).toEqual(['Initiative', 'Theme']);
  });

  it('moves an epic to another initiative, and refuses to skip a level', async () => {
    const t = setup();
    const doc = await t.create({ kind: 'agile', jql: 'project in (ROAD, PLAT, MOB)', subtasks: false, minLevel: 1 });
    let f = await t.forest(doc.id);
    const epic = keyBySummary(f, 'API rate limiting');
    const target = keyBySummary(f, 'Billing platform renewal');
    const res = await t.ops(doc.id, [{ op: 'move', rowIds: [rowOf(f, epic).id], parentId: rowOf(f, target).id }]);
    expect(res.status).toBe(200);
    expect(res.body.messages[0]).toContain(`parent → ${target}`);
    f = await t.forest(doc.id);
    expect((f.issues[epic]!.fields.parent as { key: string }).key).toBe(target);
    expect(indexForest(f.rows).parent.get(rowOf(f, epic).id)).toBe(rowOf(f, target).id);

    // An epic belongs under an initiative, not directly under a theme.
    const theme = keyBySummary(f, 'Mobile growth');
    const refused = await t.ops(doc.id, [{ op: 'move', rowIds: [rowOf(f, epic).id], parentId: rowOf(f, theme).id }]);
    expect(refused.status).toBe(400);
    // An initiative moves between themes.
    const initiative = keyBySummary(f, 'Developer ecosystem');
    const moved = await t.ops(doc.id, [{ op: 'move', rowIds: [rowOf(f, initiative).id], parentId: rowOf(f, theme).id }]);
    expect(moved.status).toBe(200);
    f = await t.forest(doc.id);
    expect((f.issues[initiative]!.fields.parent as { key: string }).key).toBe(theme);
    expect(indexForest(f.rows).parent.get(rowOf(f, initiative).id)).toBe(rowOf(f, theme).id);

    // Dragged back out to the top level, it has no theme again and stays in the structure.
    const out = await t.ops(doc.id, [{ op: 'move', rowIds: [rowOf(f, initiative).id], parentId: null }]);
    expect(out.status).toBe(200);
    expect(out.body.messages[0]).toContain('parent removed');
    f = await t.forest(doc.id);
    expect(f.issues[initiative]!.fields.parent).toBeNull();
    expect(rowOf(f, initiative).depth).toBe(0);
  });

  it('will not take an issue out of its parent when that would drop it from the structure', async () => {
    const t = setup();
    // Only the roadmap project is inserted; epics are there because of their initiatives.
    const doc = await t.create({ kind: 'agile', jql: 'project = ROAD', subtasks: false, minLevel: 1 });
    const f = await t.forest(doc.id);
    const epic = keyBySummary(f, 'Offline mode');
    const refused = await t.ops(doc.id, [{ op: 'move', rowIds: [rowOf(f, epic).id], parentId: null }]);
    expect(refused.status).toBe(400);
    expect((refused.body as unknown as { error: string }).error).toMatch(/only because of its parent/);
    expect(((await t.forest(doc.id)).issues[epic]!.fields.parent as { key: string } | null)?.key).toBeTruthy();
  });

  it('creates an epic under an initiative with the parent filled in', async () => {
    const t = setup();
    const doc = await t.create({ kind: 'agile', jql: 'project in (ROAD, PLAT)', subtasks: false, minLevel: 1 });
    let f = await t.forest(doc.id);
    const initiative = keyBySummary(f, 'Billing platform renewal');
    const res = await t.ops(doc.id, [
      { op: 'createIssue', projectKey: 'PLAT', issueTypeId: '10000', fields: { summary: 'Usage-based pricing' }, parentId: rowOf(f, initiative).id },
    ]);
    expect(res.status).toBe(200);
    const key = res.body.createdIssueKeys[0]!;
    f = await t.forest(doc.id);
    expect((f.issues[key]!.fields.parent as { key: string }).key).toBe(initiative);
    expect(indexForest(f.rows).parent.get(rowOf(f, key).id)).toBe(rowOf(f, initiative).id);
  });

  it('leaves sub-tasks out when the template says so', async () => {
    const t = setup();
    const doc = await t.create({ kind: 'agile', jql: 'project = PLAT ORDER BY created', subtasks: false });
    const f = await t.forest(doc.id);
    expect(f.warnings).toEqual([]);
    expect(Object.keys(f.issues).some((k) => typeOf(f, k) === 'Sub-task')).toBe(false);
  });

  it('groups by a field, with the empty group last, and nests a second grouping inside', async () => {
    const t = setup();
    const doc = await t.create({ kind: 'jql', jql: 'project = OPS' });
    await t.addGen(doc.id, { kind: 'group-field', fieldId: 'assignee' });
    let f = await t.forest(doc.id);
    const top = topRows(f);
    expect(top.every((r) => itemType(r.item) === 'group')).toBe(true);
    const labels = top.map((r) => f.groups[r.item]!.label);
    expect(labels).toEqual(['Ingrid Solberg', 'Samir Haddad', 'No Assignee']);
    for (const row of f.rows.filter((r) => r.depth === 1)) expect(row.origin?.kind).toBe('insert');

    await t.addGen(doc.id, { kind: 'group-field', fieldId: 'status' });
    f = await t.forest(doc.id);
    const index = indexForest(f.rows);
    // Rules are listed in the order added; the first group rule is the outer level.
    expect(topRows(f).every((r) => f.groups[r.item]!.fieldId === 'assignee')).toBe(true);
    const inner = f.rows.filter((r) => r.depth === 1);
    expect(inner.every((r) => f.groups[r.item]?.fieldId === 'status')).toBe(true);
    for (const leaf of f.rows.filter((r) => r.depth === 2)) {
      const leafIssue = f.issues[issueKeyOf(leaf.item)!]!;
      const statusRow = index.byId.get(index.parent.get(leaf.id)!)!;
      const assigneeRow = index.byId.get(index.parent.get(statusRow.id)!)!;
      expect((leafIssue.fields.status as { name: string }).name).toBe(f.groups[statusRow.item]!.label);
      expect((leafIssue.fields.assignee as User | null)?.name ?? 'No Assignee').toBe(f.groups[assigneeRow.item]!.label);
    }
  });

  it('puts an issue with several labels under each label group', async () => {
    const t = setup();
    const ctx = { user: t.jira.listUsers()[0]! };
    await t.jira.updateIssue(ctx, 'OPS-1', { labels: ['alpha', 'beta'] });
    const doc = await t.create({ kind: 'jql', jql: 'key in (OPS-1, OPS-2)' });
    await t.jira.updateIssue(ctx, 'OPS-2', { labels: [] });
    await t.addGen(doc.id, { kind: 'group-field', fieldId: 'labels' });
    const f = await t.forest(doc.id);
    expect(topRows(f).map((r) => f.groups[r.item]!.label)).toEqual(['alpha', 'beta', 'No Labels']);
    expect(f.rows.filter((r) => r.item === 'issue/OPS-1')).toHaveLength(2);
    expect(new Set(f.rows.map((r) => r.id)).size).toBe(f.rows.length);
  });

  it('filters by JQL keeping ancestors, and sorts with the first sort rule as primary', async () => {
    const t = setup();
    const doc = await t.create({ kind: 'agile', jql: 'project = MOB', subtasks: false });
    await t.addGen(doc.id, { kind: 'filter-jql', jql: 'issuetype = Bug' });
    let f = await t.forest(doc.id);
    const index = indexForest(f.rows);
    const leaves = f.rows.filter((r) => (index.children.get(r.id) ?? []).length === 0);
    expect(leaves.length).toBeGreaterThan(0);
    expect(leaves.every((r) => typeOf(f, issueKeyOf(r.item)!) === 'Bug')).toBe(true);
    expect(topRows(f).every((r) => typeOf(f, issueKeyOf(r.item)!) === 'Epic')).toBe(true);

    const plain = await t.create({ kind: 'jql', jql: 'project = OPS' });
    await t.addGen(plain.id, { kind: 'sort-field', fieldId: 'priority' });
    await t.addGen(plain.id, { kind: 'sort-field', fieldId: 'summary' });
    f = await t.forest(plain.id);
    const rows = f.rows.map((r) => f.issues[issueKeyOf(r.item)!]!);
    const rank = (i: Issue) => (i.fields.priority as { rank: number }).rank;
    for (let i = 1; i < rows.length; i++) {
      const a = rows[i - 1]!;
      const b = rows[i]!;
      expect(rank(a)).toBeLessThanOrEqual(rank(b));
      if (rank(a) === rank(b)) expect(String(a.fields.summary).localeCompare(String(b.fields.summary))).toBeLessThanOrEqual(0);
    }
  });

  it('extends by issue links and filters by position with S-JQL', async () => {
    const t = setup();
    const doc = await t.create({ kind: 'jql', jql: 'project = PLAT AND issuetype != Epic' });
    await t.addGen(doc.id, { kind: 'extend-links', linkTypeId: '10000', direction: 'outward', levels: { from: 1, to: 3 } });
    await t.addGen(doc.id, { kind: 'filter-sjql', sjql: 'child is not empty or parent is not empty' });
    const f = await t.forest(doc.id);
    expect(f.warnings).toEqual([]);
    const index = indexForest(f.rows);
    const blocker = keyBySummary(f, 'Evaluate identity providers');
    const row = topRows(f).find((r) => r.item === `issue/${blocker}`)!;
    const child = index.byId.get(index.children.get(row.id)![0]!)!;
    expect(summaryOf(f, issueKeyOf(child.item)!)).toBe('SAML service provider endpoints');
    expect(child.origin).toMatchObject({ kind: 'extend', relation: 'link' });
    // The chain continues: SAML endpoints block the OIDC flow.
    const grandchild = index.byId.get(index.children.get(child.id)![0]!)!;
    expect(summaryOf(f, issueKeyOf(grandchild.item)!)).toBe('OIDC login flow');
    for (const top of topRows(f)) expect(index.children.get(top.id)!.length).toBeGreaterThan(0);
  });

  it('reports bad JQL as a warning instead of failing', async () => {
    const t = setup();
    const doc = await t.create({ kind: 'jql', jql: 'project = OPS' });
    await t.addGen(doc.id, { kind: 'filter-jql', jql: 'nonsense field = 3' });
    const f = await t.forest(doc.id);
    expect(f.rows.length).toBeGreaterThan(0);
    expect(f.warnings).toHaveLength(1);
    const bad = await t.call('POST', '/structures', { name: 'Bad', template: { kind: 'jql', jql: 'bogus ==' }, everyone: 'view' });
    expect(bad.status).toBe(400);
  });

  it('sorts by a formula', async () => {
    const t = setup();
    const doc = await t.create({ kind: 'jql', jql: 'project = OPS' });
    await t.addGen(doc.id, { kind: 'sort-formula', formula: 'LEN(summary)', descending: true });
    const f = await t.forest(doc.id);
    expect(f.warnings).toEqual([]);
    const lengths = f.rows.map((r) => summaryOf(f, issueKeyOf(r.item)!).length);
    expect(lengths).toEqual([...lengths].sort((a, b) => b - a));
  });

  it('answers a repeated request with 304 until something changes', async () => {
    const t = setup();
    const doc = await t.create({ kind: 'jql', jql: 'project = OPS' });
    const first = await t.app.server.inject({ method: 'GET', url: `/api/structures/${doc.id}/forest` });
    const etag = first.headers.etag as string;
    const again = await t.app.server.inject({ method: 'GET', url: `/api/structures/${doc.id}/forest`, headers: { 'if-none-match': etag } });
    expect(again.statusCode).toBe(304);
    await t.call('PATCH', '/jira/issues/OPS-1', { fields: { summary: 'Renamed' } });
    const changed = await t.app.server.inject({ method: 'GET', url: `/api/structures/${doc.id}/forest`, headers: { 'if-none-match': etag } });
    expect(changed.statusCode).toBe(200);
  });
});

describe('row operations', () => {
  it('writes the grouped field to Jira when a row is moved between groups', async () => {
    const t = setup();
    const doc = await t.create({ kind: 'jql', jql: 'project = OPS' });
    await t.addGen(doc.id, { kind: 'group-field', fieldId: 'assignee' });
    let f = await t.forest(doc.id);
    const groups = topRows(f);
    const ingrid = groups.find((g) => f.groups[g.item]!.label === 'Ingrid Solberg')!;
    const none = groups.find((g) => f.groups[g.item]!.label === 'No Assignee')!;
    const index = indexForest(f.rows);
    const unassigned = index.byId.get(index.children.get(none.id)![0]!)!;
    const key = issueKeyOf(unassigned.item)!;

    const res = await t.ops(doc.id, [{ op: 'move', rowIds: [unassigned.id], parentId: ingrid.id }]);
    expect(res.status).toBe(200);
    expect(res.body.messages[0]).toContain('Assignee → Ingrid Solberg');
    f = await t.forest(doc.id);
    expect((f.issues[key]!.fields.assignee as User).name).toBe('Ingrid Solberg');

    // And back to nobody.
    const f2 = await t.forest(doc.id);
    const noneNow = topRows(f2).find((g) => f2.groups[g.item]!.label === 'No Assignee');
    // The group vanished when its only issue left; moving to the top level is not a field change.
    expect(noneNow).toBeUndefined();
    const refused = await t.ops(doc.id, [{ op: 'move', rowIds: [rowOf(f2, key).id], parentId: null }]);
    expect(refused.status).toBe(400);
  });

  it('transitions an issue when it is moved between status groups', async () => {
    const t = setup();
    const doc = await t.create({ kind: 'jql', jql: 'project = OPS' });
    await t.addGen(doc.id, { kind: 'group-field', fieldId: 'status' });
    const f = await t.forest(doc.id);
    const done = topRows(f).find((g) => f.groups[g.item]!.label === 'Done')!;
    const todo = topRows(f).find((g) => f.groups[g.item]!.label === 'To Do')!;
    const index = indexForest(f.rows);
    const row = index.byId.get(index.children.get(todo.id)![0]!)!;
    const res = await t.ops(doc.id, [{ op: 'move', rowIds: [row.id], parentId: done.id }]);
    expect(res.status).toBe(200);
    const after = await t.forest(doc.id);
    const issue = after.issues[issueKeyOf(row.item)!]!;
    expect((issue.fields.status as { name: string }).name).toBe('Done');
    expect(issue.fields.resolution).not.toBeNull();
  });

  it('re-parents a story when it is dragged to another epic, and refuses a meaningless move', async () => {
    const t = setup();
    const doc = await t.create({ kind: 'agile', jql: 'project = PLAT', subtasks: true });
    let f = await t.forest(doc.id);
    const story = keyBySummary(f, 'Reconciliation report');
    const targetEpic = keyBySummary(f, 'Observability stack');
    const res = await t.ops(doc.id, [{ op: 'move', rowIds: [rowOf(f, story).id], parentId: rowOf(f, targetEpic).id }]);
    expect(res.status).toBe(200);
    f = await t.forest(doc.id);
    expect((f.issues[story]!.fields.parent as { key: string }).key).toBe(targetEpic);
    const index = indexForest(f.rows);
    expect(index.parent.get(rowOf(f, story).id)).toBe(rowOf(f, targetEpic).id);

    // A story cannot become the child of another story.
    const other = keyBySummary(f, 'Service dashboards');
    const refused = await t.ops(doc.id, [{ op: 'move', rowIds: [rowOf(f, story).id], parentId: rowOf(f, other).id }]);
    expect(refused.status).toBe(400);
    // Reordering generated rows is refused with an explanation.
    const reorder = await t.ops(doc.id, [{ op: 'move', rowIds: [rowOf(f, story).id], parentId: rowOf(f, targetEpic).id, afterId: null }]);
    expect(reorder.status).toBe(400);
    expect((reorder.body as unknown as { error: string }).error).toMatch(/order/i);
  });

  it('moves and removes link-generated rows by changing the links', async () => {
    const t = setup();
    const doc = await t.create({ kind: 'jql', jql: 'project = PLAT AND issuetype != Epic' });
    await t.addGen(doc.id, { kind: 'extend-links', linkTypeId: '10000', direction: 'outward', levels: { from: 1, to: 1 } });
    let f = await t.forest(doc.id);
    let index = indexForest(f.rows);
    const a = keyBySummary(f, 'Evaluate identity providers');
    const b = keyBySummary(f, 'SAML service provider endpoints');
    const c = keyBySummary(f, 'Threat model review');
    const aRow = topRows(f).find((r) => r.item === `issue/${a}`)!;
    const child = index.byId.get(index.children.get(aRow.id)!.find((id) => index.byId.get(id)!.item === `issue/${b}`)!)!;
    const cRow = topRows(f).find((r) => r.item === `issue/${c}`)!;

    await t.ops(doc.id, [{ op: 'move', rowIds: [child.id], parentId: cRow.id }]);
    f = await t.forest(doc.id);
    const links = f.issues[b]!.fields.issuelinks as { typeId: string; direction: string; key: string }[];
    expect(links.some((l) => l.key === c && l.direction === 'inward')).toBe(true);
    expect(links.some((l) => l.key === a)).toBe(false);

    index = indexForest(f.rows);
    const cRow2 = topRows(f).find((r) => r.item === `issue/${c}`)!;
    const moved = index.children.get(cRow2.id)!.find((id) => index.byId.get(id)!.item === `issue/${b}`)!;
    const removed = await t.ops(doc.id, [{ op: 'remove', rowIds: [moved] }]);
    expect(removed.status).toBe(200);
    f = await t.forest(doc.id);
    expect((f.issues[b]!.fields.issuelinks as { key: string }[]).some((l) => l.key === c)).toBe(false);

    // Rows placed by the insert rule cannot be removed on their own.
    const refused = await t.ops(doc.id, [{ op: 'remove', rowIds: [topRows(f)[0]!.id] }]);
    expect(refused.status).toBe(400);
  });

  it('supports building by hand: folders, issues, moves, copies, removal, undo and redo', async () => {
    const t = setup();
    const doc = await t.create({ kind: 'empty' });
    const folder = await t.ops(doc.id, [{ op: 'addFolder', name: 'Plan', parentId: null }]);
    const folderId = folder.body.createdRowIds[0]!;
    const added = await t.ops(doc.id, [{ op: 'add', items: ['issue/OPS-1', 'issue/OPS-2', 'issue/OPS-3'], parentId: folderId }]);
    const [r1, r2, r3] = added.body.createdRowIds as [string, string, string];
    let f = await t.forest(doc.id);
    expect(f.rows.map((r) => [r.item, r.depth])).toEqual([
      [f.rows[0]!.item, 0], ['issue/OPS-1', 1], ['issue/OPS-2', 1], ['issue/OPS-3', 1],
    ]);

    // Indent OPS-3 under OPS-2, then move OPS-2 (with its child) to the top, first.
    await t.ops(doc.id, [{ op: 'move', rowIds: [r3], parentId: r2 }]);
    await t.ops(doc.id, [{ op: 'move', rowIds: [r2], parentId: null, afterId: null }]);
    f = await t.forest(doc.id);
    expect(f.rows.map((r) => [r.item, r.depth])).toEqual([
      ['issue/OPS-2', 0], ['issue/OPS-3', 1], [`folder/${Object.keys(f.structure.items)[0]}`, 0], ['issue/OPS-1', 1],
    ]);

    // A row cannot be moved into its own subtree.
    expect((await t.ops(doc.id, [{ op: 'move', rowIds: [r2], parentId: r3 }])).status).toBe(400);

    // The same issue can appear twice.
    await t.ops(doc.id, [{ op: 'copy', rowIds: [r1], parentId: null }]);
    f = await t.forest(doc.id);
    expect(f.rows.filter((r) => r.item === 'issue/OPS-1')).toHaveLength(2);

    await t.ops(doc.id, [{ op: 'remove', rowIds: [r2] }]);
    f = await t.forest(doc.id);
    expect(f.rows.some((r) => r.item === 'issue/OPS-2' || r.item === 'issue/OPS-3')).toBe(false);
    // Removing a row never deletes the issue.
    expect((await t.call('GET', '/jira/issues/OPS-2')).status).toBe(200);

    await t.call('POST', `/structures/${doc.id}/undo`);
    f = await t.forest(doc.id);
    expect(f.rows.some((r) => r.item === 'issue/OPS-3' && r.depth === 1)).toBe(true);
    await t.call('POST', `/structures/${doc.id}/redo`);
    f = await t.forest(doc.id);
    expect(f.rows.some((r) => r.item === 'issue/OPS-2')).toBe(false);
    const history = (await t.call<{ entries: { summary: string }[]; canUndo: boolean }>('GET', `/structures/${doc.id}/history`)).body;
    expect(history.canUndo).toBe(true);
    expect(history.entries[0]!.summary).toBe('Removed 1 row');
  });

  it('creates an issue in place, taking its field values from the groups it is created in', async () => {
    const t = setup();
    const doc = await t.create({ kind: 'jql', jql: 'project = OPS' });
    await t.addGen(doc.id, { kind: 'group-field', fieldId: 'assignee' });
    let f = await t.forest(doc.id);
    const samir = topRows(f).find((g) => f.groups[g.item]!.label === 'Samir Haddad')!;
    const res = await t.ops(doc.id, [
      { op: 'createIssue', projectKey: 'OPS', issueTypeId: '10002', fields: { summary: 'Brand new task' }, parentId: samir.id },
    ]);
    expect(res.status).toBe(200);
    const key = res.body.createdIssueKeys[0]!;
    f = await t.forest(doc.id);
    expect((f.issues[key]!.fields.assignee as User).name).toBe('Samir Haddad');
    const index = indexForest(f.rows);
    expect(index.parent.get(rowOf(f, key).id)).toBe(topRows(f).find((g) => f.groups[g.item]!.label === 'Samir Haddad')!.id);

    // Under an epic, the new story gets that epic as its parent.
    const agile = await t.create({ kind: 'agile', jql: 'project = PLAT', subtasks: true });
    const af = await t.forest(agile.id);
    const epic = keyBySummary(af, 'API rate limiting');
    const made = await t.ops(agile.id, [
      { op: 'createIssue', projectKey: 'PLAT', issueTypeId: '10001', fields: { summary: 'Burst allowance' }, parentId: rowOf(af, epic).id },
    ]);
    const after = await t.forest(agile.id);
    const newKey = made.body.createdIssueKeys[0]!;
    expect((after.issues[newKey]!.fields.parent as { key: string }).key).toBe(epic);
    expect(indexForest(after.rows).parent.get(rowOf(after, newKey).id)).toBe(rowOf(after, epic).id);
  });

  it('keeps local tasks and converts one to a Jira issue', async () => {
    const t = setup();
    const doc = await t.create({ kind: 'empty' });
    const res = await t.ops(doc.id, [
      { op: 'addTask', fields: { summary: 'Draft the plan', duedate: '2027-01-15', [CF.startDate]: '2027-01-11' }, parentId: null },
    ]);
    let f = await t.forest(doc.id);
    const item = f.rows[0]!.item;
    expect(itemType(item)).toBe('task');
    await t.ops(doc.id, [{ op: 'setNote', item, text: 'Needs sign-off' }]);
    await t.call('PATCH', `/structures/${doc.id}/gantt`, { tasks: { [item]: { color: 'purple' } } });
    const converted = await t.ops(doc.id, [{ op: 'convertTask', item, projectKey: 'OPS', issueTypeId: '10002' }]);
    const key = converted.body.createdIssueKeys[0]!;
    f = await t.forest(doc.id);
    expect(f.rows[0]).toMatchObject({ id: res.body.createdRowIds[0], item: `issue/${key}` });
    expect(f.issues[key]!.fields).toMatchObject({ summary: 'Draft the plan', duedate: '2027-01-15', [CF.startDate]: '2027-01-11' });
    expect(f.structure.notes[`issue/${key}`]).toBe('Needs sign-off');
    expect(f.structure.gantt.tasks[`issue/${key}`]).toEqual({ color: 'purple' });
    expect(Object.keys(f.structure.items)).toHaveLength(0);
  });
});

describe('access control', () => {
  it('hides private structures and enforces access levels', async () => {
    const t = setup();
    const priv = await t.create({ kind: 'empty' }, 'none');
    expect((await t.call('GET', `/structures/${priv.id}/forest`, undefined, 'u2')).status).toBe(404);
    expect((await t.call<StructureSummary[]>('GET', '/structures', undefined, 'u2')).body).toHaveLength(0);

    const viewOnly = await t.create({ kind: 'empty' }, 'view');
    expect((await t.call('GET', `/structures/${viewOnly.id}/forest`, undefined, 'u2')).status).toBe(200);
    expect((await t.ops(viewOnly.id, [{ op: 'addFolder', name: 'X', parentId: null }], 'u2')).status).toBe(403);

    const editable = await t.create({ kind: 'empty' }, 'edit');
    expect((await t.ops(editable.id, [{ op: 'addFolder', name: 'X', parentId: null }], 'u2')).status).toBe(200);
    // Edit access does not include changing automation or settings.
    expect((await t.ops(editable.id, [{ op: 'addGenerator', spec: { kind: 'insert-jql', jql: '' }, parentId: null }], 'u2')).status).toBe(403);
    expect((await t.call('PATCH', `/structures/${editable.id}`, { name: 'Mine now' }, 'u2')).status).toBe(403);

    // Later rules override earlier ones; group rules use the user's groups.
    await t.call('PATCH', `/structures/${editable.id}`, {
      permissions: [
        { subject: { type: 'anyone' }, level: 'view' },
        { subject: { type: 'group', name: 'mobile-team' }, level: 'automate' },
      ],
    });
    expect((await t.ops(editable.id, [{ op: 'addFolder', name: 'Y', parentId: null }], 'u2')).status).toBe(403);
    expect((await t.ops(editable.id, [{ op: 'addGenerator', spec: { kind: 'insert-jql', jql: '' }, parentId: null }], 'u5')).status).toBe(200);
  });

  it('makes archived structures read-only', async () => {
    const t = setup();
    const doc = await t.create({ kind: 'empty' });
    await t.call('PATCH', `/structures/${doc.id}`, { archived: true });
    expect((await t.ops(doc.id, [{ op: 'addFolder', name: 'X', parentId: null }])).status).toBe(400);
    expect((await t.call('GET', `/structures/${doc.id}/forest`)).status).toBe(200);
  });
});

describe('demo data', () => {
  it('seeds structures that all generate without warnings', async () => {
    const t = setup();
    const ctx = { user: t.jira.listUsers()[0]! };
    await seedDemoStructures(t.app.structures, t.jira, ctx, await t.jira.getMeta(ctx));
    const list = (await t.call<StructureSummary[]>('GET', '/structures')).body;
    expect(list.length).toBe(6);
    for (const s of list) {
      const f = await t.forest(s.id);
      expect(f.warnings, s.name).toEqual([]);
      expect(f.rows.length, s.name).toBeGreaterThan(3);
    }
  });
});
