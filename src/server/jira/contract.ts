/**
 * The JiraClient contract as an executable test suite.
 *
 * Any implementation of JiraClient must pass this: the mock does (mock/contract.test.ts),
 * and the REST adapter is run through it against a real Jira (rest/contract.live.test.ts).
 * When the app misbehaves against a real Jira, the first question is which of these fails.
 *
 * The suite reads from whatever it is pointed at and never deletes anything. With a
 * write project it creates a handful of issues per run (labelled `lace-contract-test`),
 * which stay behind because the contract has no delete; use a sandbox project.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { toWriteForm } from '../../shared/defaults';
import type { FieldDef, Issue, IssueLink, IssueType, JiraMeta, Named, ParentRef } from '../../shared/types';
import { JiraError } from './client';
import type { JiraClient, RequestContext } from './client';

export interface ContractFixtures {
  /** A project the context user can browse, holding at least two issues. */
  projectKey: string;
  /** An issue in that project. */
  issueKey: string;
  /** An epic with at least one issue in it. Tests of epic children are skipped without one. */
  epicKey?: string;
  /** An issue with at least one sub-task. Skipped without one. */
  subtaskParentKey?: string;
  /** An issue with at least one link to an issue the user can see. Skipped without one. */
  linkedKey?: string;
  /** A project the suite may create and edit issues in, or null to run the read-only half only. */
  writeProjectKey: string | null;
}

export interface ContractSetup {
  client: JiraClient;
  ctx: RequestContext;
  fixtures: ContractFixtures;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const TEST_LABEL = 'lace-contract-test';

const isNamed = (v: unknown): v is Named =>
  typeof v === 'object' && v !== null && typeof (v as Named).id === 'string' && typeof (v as Named).name === 'string';

/** Checks one normalized value against the shape documented on `Issue` in shared/types.ts. */
function checkValue(def: FieldDef, value: unknown, where: string): void {
  const one = (v: unknown): void => {
    const label = `${where} ${def.id} (${def.kind}) = ${JSON.stringify(v)}`;
    switch (def.kind) {
      case 'string':
      case 'text':
      case 'label':
        expect(typeof v, label).toBe('string');
        break;
      case 'number':
      case 'duration':
        expect(typeof v, label).toBe('number');
        expect(Number.isFinite(v), label).toBe(true);
        break;
      case 'date':
        expect(v, label).toMatch(ISO_DATE);
        break;
      case 'datetime':
        expect(v, label).toMatch(ISO_DATETIME);
        break;
      case 'user':
      case 'option':
      case 'resolution':
        expect(isNamed(v), label).toBe(true);
        break;
      case 'status':
        expect(isNamed(v), label).toBe(true);
        expect(['new', 'indeterminate', 'done'], label).toContain((v as { category: string }).category);
        break;
      case 'issuetype':
        expect(isNamed(v), label).toBe(true);
        expect(typeof (v as IssueType).subtask, label).toBe('boolean');
        expect(typeof (v as IssueType).level, label).toBe('number');
        break;
      case 'priority':
        expect(isNamed(v), label).toBe(true);
        expect(typeof (v as { rank: unknown }).rank, label).toBe('number');
        break;
      case 'project':
        expect(isNamed(v), label).toBe(true);
        expect(typeof (v as { key: unknown }).key, label).toBe('string');
        break;
      case 'version':
        expect(isNamed(v), label).toBe(true);
        expect(typeof (v as { projectKey: unknown }).projectKey, label).toBe('string');
        expect(typeof (v as { released: unknown }).released, label).toBe('boolean');
        break;
      case 'component':
        expect(isNamed(v), label).toBe(true);
        expect(typeof (v as { projectKey: unknown }).projectKey, label).toBe('string');
        break;
      case 'sprint':
        expect(isNamed(v), label).toBe(true);
        expect(['future', 'active', 'closed'], label).toContain((v as { state: string }).state);
        break;
      case 'parent':
        expect(typeof (v as ParentRef).key, label).toBe('string');
        expect(typeof (v as ParentRef).id, label).toBe('string');
        break;
      case 'links': {
        const link = v as IssueLink;
        expect(typeof link.id, label).toBe('string');
        expect(typeof link.typeId, label).toBe('string');
        expect(typeof link.key, label).toBe('string');
        expect(['outward', 'inward'], label).toContain(link.direction);
        break;
      }
    }
  };
  if (def.array) {
    expect(Array.isArray(value), `${where} ${def.id} must be an array, got ${JSON.stringify(value)}`).toBe(true);
    for (const v of value as unknown[]) one(v);
  } else if (def.kind === 'string' || def.kind === 'text') {
    // Empty text may be '' or null.
    if (value !== null) one(value);
  } else if (value !== null) {
    expect(value, `${where} ${def.id} must be null when empty, not undefined`).not.toBeUndefined();
    one(value);
  }
}

function checkIssue(issue: Issue, meta: JiraMeta): void {
  expect(typeof issue.id).toBe('string');
  expect(issue.key).toMatch(/^[A-Z][A-Z0-9_]*-\d+$/);
  for (const def of meta.fields) {
    expect(issue.fields, `${issue.key} is missing field ${def.id}; absent values must be null or []`).toHaveProperty([def.id]);
    checkValue(def, issue.fields[def.id], issue.key);
  }
  // The fields the app cannot work without.
  for (const id of ['summary', 'status', 'issuetype', 'project']) {
    expect(issue.fields[id], `${issue.key}.${id}`).toBeTruthy();
  }
}

async function failure(work: Promise<unknown>): Promise<JiraError> {
  try {
    await work;
  } catch (err) {
    expect(err, `expected a JiraError, got ${String(err)}`).toBeInstanceOf(JiraError);
    return err as JiraError;
  }
  throw new Error('Expected the call to fail with a JiraError, but it succeeded.');
}

export function describeJiraContract(name: string, setup: () => Promise<ContractSetup>): void {
  describe(`JiraClient contract: ${name}`, () => {
    let client: JiraClient;
    let ctx: RequestContext;
    let fx: ContractFixtures;
    let meta: JiraMeta;
    const field = (id: string): FieldDef | undefined => meta.fields.find((f) => f.id === id);
    const stamp = Date.now().toString(36);

    beforeAll(async () => {
      ({ client, ctx, fixtures: fx } = await setup());
      meta = await client.getMeta(ctx);
    }, 120_000);

    // -----------------------------------------------------------------------
    describe('reference data', () => {
      it('describes the fields the app relies on', () => {
        const expected: Record<string, Partial<FieldDef>> = {
          summary: { kind: 'string' },
          description: { kind: 'text' },
          issuetype: { kind: 'issuetype' },
          status: { kind: 'status' },
          priority: { kind: 'priority' },
          assignee: { kind: 'user' },
          project: { kind: 'project' },
          labels: { kind: 'label', array: true },
          created: { kind: 'datetime' },
          updated: { kind: 'datetime' },
          duedate: { kind: 'date' },
          resolution: { kind: 'resolution' },
          parent: { kind: 'parent' },
          issuelinks: { kind: 'links', array: true },
        };
        for (const [id, shape] of Object.entries(expected)) {
          expect(field(id), `field ${id}`).toMatchObject(shape);
        }
        // Status changes go through transitions and links through their own calls, never through updateIssue.
        expect(field('status')!.editable).toBe(false);
        expect(field('issuelinks')!.editable).toBe(false);
        expect(field('summary')!.editable).toBe(true);
      });

      it('gives every field a unique id, a name and lower-case JQL names', () => {
        const ids = meta.fields.map((f) => f.id);
        expect(new Set(ids).size).toBe(ids.length);
        for (const f of meta.fields) {
          expect(f.name, f.id).toBeTruthy();
          expect(f.jqlNames.length, `${f.id} needs a JQL name`).toBeGreaterThan(0);
          for (const n of f.jqlNames) expect(n).toBe(n.toLowerCase());
          expect(f.custom).toBe(f.id.startsWith('customfield_'));
          if (f.options) for (const o of f.options) expect(isNamed(o), `${f.id} option`).toBe(true);
        }
      });

      it('points well-known fields at real fields of the right kind', () => {
        const kinds: Record<string, Partial<FieldDef>> = {
          startDate: { kind: 'date' },
          storyPoints: { kind: 'number' },
          sprint: { kind: 'sprint', array: true },
          rank: {},
          epicName: { kind: 'string' },
        };
        for (const [role, id] of Object.entries(meta.wellKnown)) {
          if (!id) continue;
          expect(field(id), `wellKnown.${role} = ${id}`).toMatchObject(kinds[role] ?? {});
        }
      });

      it('lists statuses, issue types, priorities, link types and projects', () => {
        expect(meta.statuses.length).toBeGreaterThan(0);
        for (const s of meta.statuses) expect(['new', 'indeterminate', 'done']).toContain(s.category);
        expect(meta.issueTypes.length).toBeGreaterThan(0);
        for (const t of meta.issueTypes) {
          expect(isNamed(t)).toBe(true);
          if (t.subtask) expect(t.level, `${t.name} is a sub-task type`).toBe(-1);
          else expect(t.level, `${t.name} is not a sub-task type`).toBeGreaterThanOrEqual(0);
        }
        expect(meta.issueTypes.some((t) => t.level === 0)).toBe(true);
        expect(meta.priorities.map((p) => p.rank)).toEqual(meta.priorities.map((_, i) => i));
        for (const t of meta.linkTypes) {
          expect(isNamed(t)).toBe(true);
          expect(t.outward).toBeTruthy();
          expect(t.inward).toBeTruthy();
        }
        expect(meta.projects.map((p) => p.key)).toContain(fx.projectKey);
        expect(meta.browseUrl.endsWith('/')).toBe(false);
      });

      it('lists users, boards, sprints, versions and components', async () => {
        const users = await client.searchUsers(ctx, '');
        expect(Array.isArray(users)).toBe(true);
        for (const u of users) expect(isNamed(u)).toBe(true);
        const boards = await client.getBoards(ctx);
        for (const b of boards) {
          expect(isNamed(b)).toBe(true);
          expect(['scrum', 'kanban']).toContain(b.type);
          expect(typeof b.jql).toBe('string');
        }
        const sprints = await client.getSprints(ctx);
        for (const s of sprints) {
          expect(isNamed(s)).toBe(true);
          expect(['future', 'active', 'closed']).toContain(s.state);
          if (s.startDate) expect(s.startDate).toMatch(ISO_DATE);
          if (s.endDate) expect(s.endDate).toMatch(ISO_DATE);
        }
        for (const v of await client.getVersions(ctx, fx.projectKey)) {
          expect(isNamed(v)).toBe(true);
          expect(v.projectKey).toBe(fx.projectKey);
          expect(typeof v.released).toBe('boolean');
        }
        for (const c of await client.getComponents(ctx, fx.projectKey)) {
          expect(isNamed(c)).toBe(true);
          expect(c.projectKey).toBe(fx.projectKey);
        }
      });

      it('finds the current user by name', async () => {
        const fragment = ctx.user.name.split(/\s+/)[0]!;
        const found = await client.searchUsers(ctx, fragment);
        expect(found.map((u) => u.id)).toContain(ctx.user.id);
      });
    });

    // -----------------------------------------------------------------------
    describe('searching', () => {
      it('returns normalized issues', async () => {
        const result = await client.search(ctx, `project = "${fx.projectKey}" ORDER BY key ASC`, 25);
        expect(result.issues.length).toBeGreaterThan(0);
        expect(result.issues.length).toBeLessThanOrEqual(25);
        expect(typeof result.truncated).toBe('boolean');
        for (const issue of result.issues) {
          checkIssue(issue, meta);
          expect((issue.fields.project as { key: string }).key).toBe(fx.projectKey);
        }
      });

      it('honours ORDER BY', async () => {
        const { issues } = await client.search(ctx, `project = "${fx.projectKey}" ORDER BY created DESC`, 20);
        const created = issues.map((i) => Date.parse(i.fields.created as string));
        expect(created).toEqual([...created].sort((a, b) => b - a));
      });

      it('stops at the limit and says when there was more', async () => {
        const one = await client.search(ctx, `project = "${fx.projectKey}"`, 1);
        expect(one.issues).toHaveLength(1);
        expect(one.truncated).toBe(true);
        const exact = await client.search(ctx, `key = ${fx.issueKey}`, 5);
        expect(exact.issues.map((i) => i.key)).toEqual([fx.issueKey]);
        expect(exact.truncated).toBe(false);
      });

      it('rejects invalid JQL with a 400 and a message', async () => {
        const err = await failure(client.search(ctx, 'this is not jql ((('));
        expect(err.status).toBe(400);
        expect(err.message.length).toBeGreaterThan(5);
        expect((await failure(client.search(ctx, 'nosuchfield_zz = 1'))).status).toBe(400);
      });

      it('validateJql returns messages instead of throwing', async () => {
        expect(await client.validateJql(ctx, `project = "${fx.projectKey}" AND status is not empty ORDER BY created`)).toEqual([]);
        const errors = await client.validateJql(ctx, 'nosuchfield_zz = 1');
        expect(errors.length).toBeGreaterThan(0);
        for (const e of errors) expect(typeof e).toBe('string');
        expect((await client.validateJql(ctx, 'project = (((')).length).toBeGreaterThan(0);
      });
    });

    // -----------------------------------------------------------------------
    describe('fetching by key', () => {
      it('getIssues returns what exists and silently omits the rest', async () => {
        const issues = await client.getIssues(ctx, [fx.issueKey, `${fx.projectKey}-99999999`, fx.issueKey]);
        expect(issues.map((i) => i.key)).toEqual([fx.issueKey]);
        checkIssue(issues[0]!, meta);
        expect(await client.getIssues(ctx, [])).toEqual([]);
      });

      it('matchKeys returns the subset of keys matching the JQL', async () => {
        const some = (await client.search(ctx, `project = "${fx.projectKey}" ORDER BY key ASC`, 5)).issues.map((i) => i.key);
        expect(some.length).toBeGreaterThan(1);
        const target = some[1]!;
        expect(await client.matchKeys(ctx, `key = ${target}`, some)).toEqual([target]);
        expect((await client.matchKeys(ctx, `project = "${fx.projectKey}"`, some)).sort()).toEqual([...some].sort());
        expect(await client.matchKeys(ctx, `key = ${target}`, some.filter((k) => k !== target))).toEqual([]);
        expect(await client.matchKeys(ctx, `project = "${fx.projectKey}"`, [])).toEqual([]);
      });

      it('matchKeys tolerates ORDER BY in the JQL and keys that do not exist', async () => {
        const keys = [fx.issueKey, `${fx.projectKey}-99999999`];
        expect(await client.matchKeys(ctx, `project = "${fx.projectKey}" ORDER BY created DESC`, keys)).toEqual([fx.issueKey]);
      });

      it('matchKeys rejects invalid JQL with a 400', async () => {
        expect((await failure(client.matchKeys(ctx, 'nosuchfield_zz = 1', [fx.issueKey]))).status).toBe(400);
      });

      it('getIssueDetail adds comments and available transitions', async () => {
        const detail = await client.getIssueDetail(ctx, fx.issueKey);
        checkIssue(detail, meta);
        expect(Array.isArray(detail.comments)).toBe(true);
        for (const c of detail.comments) {
          expect(typeof c.id).toBe('string');
          expect(typeof c.body).toBe('string');
          expect(isNamed(c.author)).toBe(true);
          expect(c.created).toMatch(ISO_DATETIME);
        }
        expect(Array.isArray(detail.transitions)).toBe(true);
        for (const t of detail.transitions) {
          expect(typeof t.id).toBe('string');
          expect(t.name).toBeTruthy();
          expect(isNamed(t.to)).toBe(true);
          expect(['new', 'indeterminate', 'done']).toContain(t.to.category);
        }
      });

      it('getIssueDetail answers 404 for an issue that does not exist', async () => {
        expect((await failure(client.getIssueDetail(ctx, `${fx.projectKey}-99999999`))).status).toBe(404);
      });
    });

    // -----------------------------------------------------------------------
    describe('hierarchy', () => {
      it('getChildren of an epic returns the issues in it, each naming the epic as parent', async ({ skip }) => {
        if (!fx.epicKey) return skip();
        const children = await client.getChildren(ctx, [fx.epicKey]);
        expect(children.length).toBeGreaterThan(0);
        for (const child of children) {
          checkIssue(child, meta);
          expect((child.fields.parent as ParentRef).key).toBe(fx.epicKey);
          expect((child.fields.issuetype as IssueType).subtask).toBe(false);
        }
        expect(new Set(children.map((c) => c.key)).size).toBe(children.length);
      });

      it('getChildren of an issue returns its sub-tasks', async ({ skip }) => {
        if (!fx.subtaskParentKey) return skip();
        const children = await client.getChildren(ctx, [fx.subtaskParentKey]);
        expect(children.length).toBeGreaterThan(0);
        for (const child of children) {
          expect((child.fields.parent as ParentRef).key).toBe(fx.subtaskParentKey);
          expect((child.fields.issuetype as IssueType)).toMatchObject({ subtask: true, level: -1 });
        }
      });

      it('getChildren takes several parents at once and none at all', async ({ skip }) => {
        expect(await client.getChildren(ctx, [])).toEqual([]);
        if (!fx.epicKey || !fx.subtaskParentKey) return skip();
        const both = await client.getChildren(ctx, [fx.epicKey, fx.subtaskParentKey]);
        const parents = new Set(both.map((c) => (c.fields.parent as ParentRef).key));
        expect(parents).toEqual(new Set([fx.epicKey, fx.subtaskParentKey]));
      });

      it('an epic has a higher level than what it contains', async ({ skip }) => {
        if (!fx.epicKey) return skip();
        const [epic] = await client.getIssues(ctx, [fx.epicKey]);
        const [child] = await client.getChildren(ctx, [fx.epicKey]);
        expect((epic!.fields.issuetype as IssueType).level).toBeGreaterThan((child!.fields.issuetype as IssueType).level);
      });
    });

    // -----------------------------------------------------------------------
    describe('links', () => {
      it('both ends of a link report it, with opposite directions', async ({ skip }) => {
        if (!fx.linkedKey) return skip();
        const [holder] = await client.getIssues(ctx, [fx.linkedKey]);
        const links = holder!.fields.issuelinks as IssueLink[];
        expect(links.length).toBeGreaterThan(0);
        const others = await client.getIssues(ctx, links.map((l) => l.key));
        let checked = 0;
        for (const link of links) {
          expect(meta.linkTypes.map((t) => t.id), `link type ${link.typeId}`).toContain(link.typeId);
          const other = others.find((o) => o.key === link.key);
          if (!other) continue; // an issue the user cannot see
          const mirror = (other.fields.issuelinks as IssueLink[]).find((l) => l.id === link.id);
          expect(mirror, `${link.key} should hold link ${link.id} too`).toBeDefined();
          expect(mirror!.key).toBe(fx.linkedKey);
          expect(mirror!.direction).toBe(link.direction === 'outward' ? 'inward' : 'outward');
          checked++;
        }
        expect(checked).toBeGreaterThan(0);
      });
    });

    // -----------------------------------------------------------------------
    describe('writing', () => {
      const writable = (): string | null => fx.writeProjectKey;
      const standardType = (): IssueType => meta.issueTypes.find((t) => t.level === 0 && !t.subtask && /task|story/i.test(t.name)) ?? meta.issueTypes.find((t) => t.level === 0 && !t.subtask)!;
      const create = (summary: string, extra: Record<string, unknown> = {}, type: IssueType = standardType()): Promise<Issue> =>
        client.createIssue(ctx, {
          projectKey: fx.writeProjectKey!,
          issueTypeId: type.id,
          fields: { summary: `${summary} [${stamp}]`, labels: [TEST_LABEL], ...extra },
        });

      it('creates an issue and returns it normalized', async ({ skip }) => {
        if (!writable()) return skip();
        const issue = await create('Contract: create');
        checkIssue(issue, meta);
        expect(issue.fields.summary).toBe(`Contract: create [${stamp}]`);
        expect(issue.fields.labels).toEqual([TEST_LABEL]);
        expect((issue.fields.project as { key: string }).key).toBe(fx.writeProjectKey);
        expect((issue.fields.issuetype as IssueType).id).toBe(standardType().id);
        expect((issue.fields.status as { category: string }).category).not.toBe('done');
        const [again] = await client.getIssues(ctx, [issue.key]);
        expect(again!.fields.summary).toBe(issue.fields.summary);
      });

      it('refuses to create an issue without a summary, or in a project that does not exist', async ({ skip }) => {
        if (!writable()) return skip();
        const type = standardType();
        expect((await failure(client.createIssue(ctx, { projectKey: fx.writeProjectKey!, issueTypeId: type.id, fields: { summary: '  ' } }))).status).toBe(400);
        const err = await failure(client.createIssue(ctx, { projectKey: 'ZZNOPROJECT', issueTypeId: type.id, fields: { summary: 'x' } }));
        expect([400, 404]).toContain(err.status);
      });

      it('updates fields from write form and returns the issue as it is afterwards', async ({ skip }) => {
        if (!writable()) return skip();
        const issue = await create('Contract: update');
        const priority = meta.priorities.find((p) => p.id !== (issue.fields.priority as Named | null)?.id) ?? meta.priorities[0];
        const writes: Record<string, unknown> = {
          summary: `Contract: updated [${stamp}]`,
          duedate: '2031-03-14',
          labels: [TEST_LABEL, 'second-label'],
          assignee: ctx.user.id,
        };
        if (priority && field('priority')?.editable) writes.priority = toWriteForm(field('priority')!, priority);
        const start = meta.wellKnown.startDate;
        if (start && field(start)?.editable) writes[start] = '2031-03-01';
        const updated = await client.updateIssue(ctx, issue.key, writes);
        checkIssue(updated, meta);
        expect(updated.fields.summary).toBe(`Contract: updated [${stamp}]`);
        expect(updated.fields.duedate).toBe('2031-03-14');
        expect([...(updated.fields.labels as string[])].sort()).toEqual([TEST_LABEL, 'second-label'].sort());
        expect((updated.fields.assignee as Named).id).toBe(ctx.user.id);
        if (writes.priority) expect((updated.fields.priority as Named).id).toBe(priority!.id);
        if (writes[start ?? '']) expect(updated.fields[start!]).toBe('2031-03-01');
        expect(Date.parse(updated.fields.updated as string)).toBeGreaterThanOrEqual(Date.parse(issue.fields.updated as string));
      });

      it('clears fields with null and empty arrays', async ({ skip }) => {
        if (!writable()) return skip();
        const issue = await create('Contract: clear', { duedate: '2031-03-14', assignee: ctx.user.id });
        expect(issue.fields.duedate).toBe('2031-03-14');
        const cleared = await client.updateIssue(ctx, issue.key, { duedate: null, assignee: null, labels: [] });
        expect(cleared.fields.duedate).toBeNull();
        expect(cleared.fields.assignee).toBeNull();
        expect(cleared.fields.labels).toEqual([]);
      });

      it('round-trips whatever toWriteForm makes of a normalized issue', async ({ skip }) => {
        if (!writable()) return skip();
        // This is what the grid does on paste and what "create issue in a group" relies on.
        const source = await create('Contract: round trip', { duedate: '2031-05-05', assignee: ctx.user.id });
        const target = await create('Contract: round trip target');
        const writes: Record<string, unknown> = {};
        for (const id of ['duedate', 'assignee', 'labels', 'priority']) {
          const def = field(id);
          if (def?.editable) writes[id] = toWriteForm(def, source.fields[id]);
        }
        const copy = await client.updateIssue(ctx, target.key, writes);
        for (const id of Object.keys(writes)) {
          const a = copy.fields[id] as { id?: string } | null;
          const b = source.fields[id] as { id?: string } | null;
          expect(a && typeof a === 'object' && 'id' in a ? a.id : a, id).toEqual(b && typeof b === 'object' && 'id' in b ? b.id : b);
        }
      });

      it('writes numbers and estimates', async ({ skip }) => {
        if (!writable()) return skip();
        const issue = await create('Contract: numbers');
        const points = meta.wellKnown.storyPoints;
        const writes: Record<string, unknown> = {};
        if (points && field(points)?.editable) writes[points] = 5;
        if (field('timeoriginalestimate')?.editable) writes.timeoriginalestimate = 7200;
        if (!Object.keys(writes).length) return skip();
        let updated: Issue;
        try {
          updated = await client.updateIssue(ctx, issue.key, writes);
        } catch (err) {
          // Real projects often leave these fields off the edit screen, which Jira reports as a 400.
          expect((err as JiraError).status).toBe(400);
          return;
        }
        if (writes[points ?? '']) expect(updated.fields[points!]).toBe(5);
        if (writes.timeoriginalestimate) expect(updated.fields.timeoriginalestimate).toBe(7200);
      });

      it('rejects unknown fields, read-only fields and bad values with a 400', async ({ skip }) => {
        if (!writable()) return skip();
        const issue = await create('Contract: bad writes');
        expect((await failure(client.updateIssue(ctx, issue.key, { nosuchfield: 1 }))).status).toBe(400);
        expect((await failure(client.updateIssue(ctx, issue.key, { status: meta.statuses[0]!.id }))).status).toBe(400);
        expect((await failure(client.updateIssue(ctx, issue.key, { duedate: 'next tuesday' }))).status).toBe(400);
        expect((await failure(client.updateIssue(ctx, issue.key, { summary: '' }))).status).toBe(400);
        const [unchanged] = await client.getIssues(ctx, [issue.key]);
        expect(unchanged!.fields.summary).toBe(issue.fields.summary);
      });

      it('answers 404 when updating an issue that does not exist', async ({ skip }) => {
        if (!writable()) return skip();
        expect((await failure(client.updateIssue(ctx, `${fx.writeProjectKey}-99999999`, { summary: 'x' }))).status).toBe(404);
      });

      it('moves an issue through a transition', async ({ skip }) => {
        if (!writable()) return skip();
        const issue = await create('Contract: transition');
        const { transitions } = await client.getIssueDetail(ctx, issue.key);
        expect(transitions.length).toBeGreaterThan(0);
        const next = transitions.find((t) => t.to.id !== (issue.fields.status as Named).id) ?? transitions[0]!;
        const moved = await client.transitionIssue(ctx, issue.key, next.id);
        expect((moved.fields.status as Named).id).toBe(next.to.id);
        expect((await failure(client.transitionIssue(ctx, issue.key, 'no-such-transition'))).status).toBeGreaterThanOrEqual(400);
      });

      it('places an issue under an epic, and takes it out again', async ({ skip }) => {
        const epicType = meta.issueTypes.find((t) => t.level === 1);
        if (!writable() || !epicType) return skip();
        const epic = await create('Contract: epic', {}, epicType);
        const story = await create('Contract: story in epic');
        const inside = await client.updateIssue(ctx, story.key, { parent: epic.key });
        expect((inside.fields.parent as ParentRef).key).toBe(epic.key);
        expect((await client.getChildren(ctx, [epic.key])).map((c) => c.key)).toEqual([story.key]);
        const outside = await client.updateIssue(ctx, story.key, { parent: null });
        expect(outside.fields.parent).toBeNull();
        expect(await client.getChildren(ctx, [epic.key])).toEqual([]);
        // Creating directly under the epic works too.
        const born = await create('Contract: born in epic', { parent: epic.key });
        expect((born.fields.parent as ParentRef).key).toBe(epic.key);
      });

      it('places an epic under an issue one level above it, and takes it out again', async ({ skip }) => {
        // Only where Jira has a level above epics (an "Initiative", say) and the sandbox project allows that type.
        const epicType = meta.issueTypes.find((t) => t.level === 1);
        const aboveType = meta.issueTypes.find((t) => t.level === 2);
        if (!writable() || !epicType || !aboveType) return skip();
        let above: Issue;
        try {
          above = await create('Contract: above epic', {}, aboveType);
        } catch (err) {
          if (err instanceof JiraError && err.status === 400) return skip();
          throw err;
        }
        expect((above.fields.issuetype as IssueType).level).toBe(2);
        const epic = await create('Contract: epic under a higher level', {}, epicType);
        const inside = await client.updateIssue(ctx, epic.key, { parent: above.key });
        expect((inside.fields.parent as ParentRef).key).toBe(above.key);
        const children = await client.getChildren(ctx, [above.key]);
        expect(children.map((c) => c.key)).toEqual([epic.key]);
        expect((children[0]!.fields.parent as ParentRef).key).toBe(above.key);
        // The epic keeps its own children while it sits under a parent.
        const story = await create('Contract: story two levels down', { parent: epic.key });
        expect((await client.getChildren(ctx, [above.key, epic.key])).map((c) => c.key).sort()).toEqual([epic.key, story.key].sort());
        const outside = await client.updateIssue(ctx, epic.key, { parent: null });
        expect(outside.fields.parent).toBeNull();
        expect(await client.getChildren(ctx, [above.key])).toEqual([]);
        // A story cannot skip the epic level.
        const err = await failure(client.updateIssue(ctx, story.key, { parent: above.key }));
        expect(err.status).toBe(400);
      });

      it('creates a sub-task under its parent', async ({ skip }) => {
        const subType = meta.issueTypes.find((t) => t.subtask);
        if (!writable() || !subType) return skip();
        const parent = await create('Contract: sub-task parent');
        const sub = await create('Contract: sub-task', { parent: parent.key }, subType);
        expect((sub.fields.parent as ParentRef).key).toBe(parent.key);
        expect((sub.fields.issuetype as IssueType).subtask).toBe(true);
        expect((await client.getChildren(ctx, [parent.key])).map((c) => c.key)).toEqual([sub.key]);
        const err = await failure(client.createIssue(ctx, { projectKey: fx.writeProjectKey!, issueTypeId: subType.id, fields: { summary: 'orphan' } }));
        expect(err.status).toBe(400);
      });

      it('creates a link from source to target, and deletes it', async ({ skip }) => {
        const type = meta.linkTypes.find((t) => t.name.toLowerCase() === 'blocks') ?? meta.linkTypes[0];
        if (!writable() || !type) return skip();
        const a = await create('Contract: link source');
        const b = await create('Contract: link target');
        await client.createLink(ctx, type.id, a.key, b.key);
        const [source, target] = await Promise.all([client.getIssues(ctx, [a.key]), client.getIssues(ctx, [b.key])]);
        const out = (source[0]!.fields.issuelinks as IssueLink[]).filter((l) => l.typeId === type.id);
        const back = (target[0]!.fields.issuelinks as IssueLink[]).filter((l) => l.typeId === type.id);
        // "a <outward> b": a is the source, so it holds the outward end.
        expect(out).toEqual([{ id: out[0]!.id, typeId: type.id, direction: 'outward', key: b.key }]);
        expect(back).toEqual([{ id: out[0]!.id, typeId: type.id, direction: 'inward', key: a.key }]);
        // Asking again for a link that exists is not an error and does not double it.
        await client.createLink(ctx, type.id, a.key, b.key);
        expect(((await client.getIssues(ctx, [a.key]))[0]!.fields.issuelinks as IssueLink[]).length).toBe(1);
        await client.deleteLink(ctx, out[0]!.id);
        expect((await client.getIssues(ctx, [a.key]))[0]!.fields.issuelinks).toEqual([]);
        expect((await client.getIssues(ctx, [b.key]))[0]!.fields.issuelinks).toEqual([]);
        expect((await failure(client.createLink(ctx, type.id, a.key, a.key))).status).toBe(400);
      });

      it('adds a comment', async ({ skip }) => {
        if (!writable()) return skip();
        const issue = await create('Contract: comment');
        const comment = await client.addComment(ctx, issue.key, 'First line\nsecond line');
        expect(comment.body).toBe('First line\nsecond line');
        expect(comment.author.id).toBe(ctx.user.id);
        expect(comment.created).toMatch(ISO_DATETIME);
        const detail = await client.getIssueDetail(ctx, issue.key);
        expect(detail.comments.map((c) => c.id)).toContain(comment.id);
        expect((await failure(client.addComment(ctx, issue.key, '   '))).status).toBe(400);
      });

      it('shows new and changed issues to searches straight away', async ({ skip }) => {
        if (!writable()) return skip();
        // The forest is regenerated right after a write, so a search must not lag far behind it.
        const issue = await create('Contract: search after write');
        let found: string[] = [];
        for (let attempt = 0; attempt < 10 && !found.length; attempt++) {
          found = await client.matchKeys(ctx, `labels = ${TEST_LABEL}`, [issue.key]);
          if (!found.length) await new Promise((resolve) => setTimeout(resolve, 500));
        }
        expect(found).toEqual([issue.key]);
      });
    });
  });
}
