/**
 * Demonstration structures created on first start against the mock Jira, so a
 * fresh install has something to explore. Never run against a real Jira.
 */
import { addDays, todayIso } from '../shared/dates';
import type { JiraMeta, StructureDoc } from '../shared/types';
import type { JiraClient, RequestContext } from './jira/client';
import { CF } from './jira/mock/dataset';
import type { StructureService } from './services/structures';
import { addGenerator } from './services/structures';

export async function seedDemoStructures(
  structures: StructureService,
  jira: JiraClient,
  ctx: RequestContext,
  meta: JiraMeta,
): Promise<void> {
  const ownerId = ctx.user.id;
  const today = todayIso();
  const hierarchy = (doc: StructureDoc, jql: string) => {
    addGenerator(doc, { kind: 'insert-jql', jql });
    addGenerator(doc, { kind: 'extend-children', mode: 'epic' });
    addGenerator(doc, { kind: 'extend-children', mode: 'subtasks' });
    addGenerator(doc, { kind: 'filter-duplicates' });
  };

  await structures.seed(
    ownerId,
    'Platform roadmap',
    'Every Platform epic with its stories and sub-tasks, planned on a Gantt chart.',
    meta,
    (doc) => {
      hierarchy(doc, 'project = PLAT ORDER BY "Start date" ASC');
      doc.gantt.enabled = true;
      doc.gantt.markers.push({ id: 'm1', date: addDays(today, 38), name: '2027.1 code freeze', color: 'red' });
      doc.quickTransforms = [
        { id: 'q1', name: 'Unresolved', transforms: [{ kind: 'filter-jql', jql: 'resolution is EMPTY' }] },
        { id: 'q2', name: 'Assigned to me', transforms: [{ kind: 'filter-jql', jql: 'assignee = currentUser()' }] },
        { id: 'q3', name: 'By assignee', transforms: [{ kind: 'group-field', fieldId: 'assignee' }] },
        { id: 'q4', name: 'By status', transforms: [{ kind: 'group-field', fieldId: 'status' }] },
      ];
    },
  );

  await structures.seed(
    ownerId,
    'Delivery plan: Platform and Mobile',
    'Both product teams in one plan, grouped by project.',
    meta,
    (doc) => {
      hierarchy(doc, 'project in (PLAT, MOB)');
      addGenerator(doc, { kind: 'group-field', fieldId: 'project' });
      addGenerator(doc, { kind: 'sort-field', fieldId: CF.startDate });
      doc.gantt.enabled = true;
      doc.quickTransforms = [
        { id: 'q1', name: 'Unresolved', transforms: [{ kind: 'filter-jql', jql: 'resolution is EMPTY' }] },
        { id: 'q2', name: 'Due in 30 days', transforms: [{ kind: 'filter-jql', jql: 'due <= 30d AND resolution is EMPTY' }] },
      ];
    },
  );

  await structures.seed(
    ownerId,
    'Open work by assignee',
    'Unfinished stories, tasks and bugs across all projects, grouped by who has them.',
    meta,
    (doc) => {
      addGenerator(doc, {
        kind: 'insert-jql',
        jql: 'statusCategory != Done AND issuetype in (Story, Task, Bug)',
      });
      addGenerator(doc, { kind: 'group-field', fieldId: 'assignee' });
      addGenerator(doc, { kind: 'sort-field', fieldId: 'duedate' });
      doc.quickTransforms = [
        { id: 'q1', name: 'High priority', transforms: [{ kind: 'filter-jql', jql: 'priority in (Highest, High)' }] },
        { id: 'q2', name: 'Overdue', transforms: [{ kind: 'filter-jql', jql: 'due < now()' }] },
        { id: 'q3', name: 'By project', transforms: [{ kind: 'group-field', fieldId: 'project' }] },
      ];
    },
  );

  await structures.seed(
    ownerId,
    'Company roadmap',
    'Themes, the initiatives under them and their epics across every team, on a timeline. Stories are left out.',
    meta,
    (doc) => {
      addGenerator(doc, { kind: 'insert-jql', jql: 'issuetype in (Theme, Initiative, Epic) ORDER BY "Start date" ASC' });
      addGenerator(doc, { kind: 'extend-children', mode: 'epic', minLevel: 1 });
      addGenerator(doc, { kind: 'filter-duplicates' });
      doc.gantt.enabled = true;
      doc.quickTransforms = [
        { id: 'q1', name: 'Unresolved', transforms: [{ kind: 'filter-jql', jql: 'resolution is EMPTY' }] },
        { id: 'q2', name: 'By project', transforms: [{ kind: 'group-field', fieldId: 'project' }] },
      ];
    },
  );

  // A hand-built structure, to show manual placement, folders, notes and a local task.
  const epicKey = async (name: string) => (await jira.search(ctx, `issuetype = Epic AND summary ~ "\\"${name}\\""`, 1)).issues[0]?.key;
  const billing = await epicKey('Billing service migration');
  const observability = await epicKey('Observability stack');
  const rateLimiting = await epicKey('API rate limiting');
  const billingStories = billing ? (await jira.getChildren(ctx, [billing])).slice(0, 4) : [];
  await structures.seed(
    ownerId,
    'Release 2027.1 scope',
    'A hand-built structure: folders for commitment level, issues placed manually, and a task that is not in Jira yet.',
    meta,
    (doc) => {
      const row = (depth: number, item: string) => doc.rows.push({ id: `s${doc.nextId++}`, depth, item });
      const folder = (name: string) => {
        const id = `f${doc.nextId++}`;
        doc.items[id] = { type: 'folder', id, name };
        return `folder/${id}`;
      };
      row(0, folder('Committed'));
      if (billing) {
        row(1, `issue/${billing}`);
        for (const story of billingStories) row(2, `issue/${story.key}`);
        doc.notes[`issue/${billing}`] = 'Customer commitment: must land before the 2027.1 code freeze.';
      }
      if (observability) row(1, `issue/${observability}`);
      row(0, folder('Stretch'));
      if (rateLimiting) row(1, `issue/${rateLimiting}`);
      row(0, folder('Release management'));
      const taskId = `t${doc.nextId++}`;
      doc.items[taskId] = {
        type: 'task',
        id: taskId,
        fields: {
          summary: 'Release readiness review',
          status: meta.statuses[0] ?? null,
          [CF.startDate]: addDays(today, 36),
          duedate: addDays(today, 37),
        },
      };
      row(1, `task/${taskId}`);
    },
  );

  const blocks = meta.linkTypes.find((t) => t.name === 'Blocks');
  if (blocks) {
    await structures.seed(
      ownerId,
      'Blockers',
      'Unresolved issues that block other work, with what they block shown beneath them.',
      meta,
      (doc) => {
        addGenerator(doc, { kind: 'insert-jql', jql: 'resolution is EMPTY AND issuetype != Epic ORDER BY priority DESC' });
        addGenerator(doc, { kind: 'extend-links', linkTypeId: blocks.id, direction: 'outward', levels: { from: 1, to: 3 } });
        // Keep only rows that are part of a blocking chain.
        addGenerator(doc, { kind: 'filter-sjql', sjql: 'child is not empty or parent is not empty', keepNonIssues: false });
      },
    );
  }
}
