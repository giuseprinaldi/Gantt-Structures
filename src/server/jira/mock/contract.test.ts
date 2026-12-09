import type { IssueLink, ParentRef } from '../../../shared/types';
import { describeJiraContract } from '../contract';
import { MockJira } from './mockJira';

describeJiraContract('mock', async () => {
  const client = new MockJira({ today: '2026-12-08' });
  const ctx = { user: client.listUsers()[0]! };
  const all = (await client.search(ctx, 'project = PLAT ORDER BY key ASC', 2000)).issues;
  const epic = all.find((i) => (i.fields.issuetype as { level: number }).level === 1)!;
  const subtask = all.find((i) => (i.fields.issuetype as { subtask: boolean }).subtask)!;
  const linked = all.find((i) => (i.fields.issuelinks as IssueLink[]).length > 0)!;
  return {
    client,
    ctx,
    fixtures: {
      projectKey: 'PLAT',
      issueKey: all[0]!.key,
      epicKey: epic.key,
      subtaskParentKey: (subtask.fields.parent as ParentRef).key,
      linkedKey: linked.key,
      writeProjectKey: 'OPS',
    },
  };
});
