/**
 * Runs the JiraClient contract against a real Jira. Skipped unless asked for:
 *
 *   LACE_JIRA_LIVE=1                 run this suite
 *   JIRA_BASE_URL, JIRA_FLAVOR,      the connection, exactly as for the server (see .env.example);
 *   JIRA_EMAIL, JIRA_TOKEN           the token's account is the user the suite acts as
 *   LACE_JIRA_READ_PROJECT=KEY       project to read from (default: the first of JIRA_PROJECTS, else the test project)
 *   LACE_JIRA_TEST_PROJECT=KEY       sandbox project the suite may create and edit issues in.
 *                                    Leave unset to run the read-only half only.
 *
 *   npm run test:jira                (loads .env if present)
 *
 * The write half creates about twenty issues per run, labelled `lace-contract-test`,
 * and leaves them behind. Never point LACE_JIRA_TEST_PROJECT at a project people work in.
 */
import { describe, it } from 'vitest';
import type { IssueLink, IssueType, ParentRef } from '../../../shared/types';
import { loadRestConfig } from '../../config';
import { describeJiraContract } from '../contract';
import type { ContractFixtures } from '../contract';
import { authorizationHeader } from './auth';
import { RestJira } from './restJira';

const env = process.env;

if (env.LACE_JIRA_LIVE !== '1') {
  describe.skip('JiraClient contract: live Jira', () => {
    it('runs only with LACE_JIRA_LIVE=1 (see the top of this file)', () => {});
  });
} else {
  describeJiraContract('live Jira', async () => {
    const config = loadRestConfig({ ...env, LACE_AUTH: 'service' });
    const client = new RestJira({
      baseUrl: config.baseUrl,
      flavor: config.flavor,
      authorization: authorizationHeader({ flavor: config.flavor, email: config.email, token: config.token ?? '' }),
      overrides: config.overrides,
      customFields: config.customFields,
      projects: config.projects,
      epicTypeNames: config.epicTypeNames,
      timeoutMs: config.timeoutMs,
      maxConcurrent: config.maxConcurrent,
      log: (message) => console.warn(`[jira] ${message}`),
    });
    const ctx = { user: await client.whoAmI() };
    const writeProjectKey = env.LACE_JIRA_TEST_PROJECT?.trim() || null;
    const projectKey = env.LACE_JIRA_READ_PROJECT?.trim() || config.projects?.[0] || writeProjectKey;
    if (!projectKey) throw new Error('Set LACE_JIRA_READ_PROJECT (or JIRA_PROJECTS) to a project the suite can read.');

    // Look through recent issues for the situations the suite wants to see.
    const { issues } = await client.search(ctx, `project = "${projectKey}" ORDER BY updated DESC`, 300);
    if (issues.length < 2) throw new Error(`Project ${projectKey} needs at least two issues for the read tests.`);
    const fixtures: ContractFixtures = { projectKey, issueKey: issues[0]!.key, writeProjectKey };
    for (const issue of issues) {
      const parent = issue.fields.parent as ParentRef | null;
      const type = issue.fields.issuetype as IssueType;
      if (parent && type.subtask) fixtures.subtaskParentKey ??= parent.key;
      if (parent && !type.subtask) fixtures.epicKey ??= parent.key;
      if ((issue.fields.issuelinks as IssueLink[]).some((l) => l.key.startsWith(`${projectKey}-`))) fixtures.linkedKey ??= issue.key;
    }
    console.log(`Contract fixtures: ${JSON.stringify(fixtures)} as ${ctx.user.name}`);
    return { client, ctx, fixtures };
  });
}
