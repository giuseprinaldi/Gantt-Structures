/**
 * Read-only connection check for a real Jira: `npm run jira:check`.
 *
 * Uses the same settings and the same code as the server (see .env.example), makes
 * a handful of GET/search calls, changes nothing, and prints what it found. Run it
 * first when connecting a new Jira; every FAIL line names what to fix.
 */
import type { Issue, IssueType, JiraMeta, ParentRef } from '../../../shared/types';
import { ConfigError, loadRestConfig } from '../../config';
import type { JiraRestConfig } from '../../config';
import type { RequestContext } from '../client';
import { authorizationHeader } from './auth';
import { RestJira } from './restJira';

type Outcome = 'PASS' | 'WARN' | 'FAIL';
const rows: { step: string; outcome: Outcome; detail: string }[] = [];
const notes: string[] = [];

async function step(name: string, work: () => Promise<string | { warn: string }>): Promise<boolean> {
  try {
    const result = await work();
    if (typeof result === 'string') rows.push({ step: name, outcome: 'PASS', detail: result });
    else rows.push({ step: name, outcome: 'WARN', detail: result.warn });
    return true;
  } catch (err) {
    const status = (err as { status?: number }).status;
    const cause = (err as { cause?: { code?: string; message?: string } }).cause;
    const why = cause?.code ?? cause?.message;
    rows.push({ step: name, outcome: 'FAIL', detail: `${status ? `[${status}] ` : ''}${err instanceof Error ? err.message : String(err)}${why ? ` (${why})` : ''}` });
    return false;
  }
}

function printTable(): void {
  const width = Math.max(...rows.map((r) => r.step.length));
  console.log('');
  for (const r of rows) console.log(`${r.outcome}  ${r.step.padEnd(width)}  ${r.detail}`);
  console.log('');
}

async function main(): Promise<number> {
  let config: JiraRestConfig;
  try {
    // The check always uses the credential from the environment, whichever sign-in model the server will use.
    config = loadRestConfig({ ...process.env, LACE_AUTH: 'service' });
  } catch (err) {
    console.error(err instanceof ConfigError ? err.message : err);
    return 2;
  }
  const authorization = authorizationHeader({ flavor: config.flavor, email: config.email, token: config.token ?? '' });
  const jira = new RestJira({
    baseUrl: config.baseUrl,
    flavor: config.flavor,
    authorization,
    overrides: config.overrides,
    customFields: config.customFields,
    projects: config.projects,
    epicTypeNames: config.epicTypeNames,
    hierarchyLevels: config.hierarchyLevels,
    timeoutMs: config.timeoutMs,
    maxConcurrent: config.maxConcurrent,
    log: (message) => notes.push(message),
  });
  console.log(`Checking ${config.baseUrl} as a ${config.flavor === 'cloud' ? 'Jira Cloud' : 'Jira Data Center'} site. Nothing will be changed.`);

  let ctx: RequestContext | null = null;
  let meta: JiraMeta | null = null;
  let sample: Issue[] = [];

  const reachable = await step('Reach Jira', async () => {
    // serverInfo exists on both flavors and says which one this is.
    const res = await fetch(`${config.baseUrl}/rest/api/2/serverInfo`, {
      headers: { accept: 'application/json', authorization },
      redirect: 'manual',
      signal: AbortSignal.timeout(config.timeoutMs ?? 30_000),
    });
    if (res.status >= 300 && res.status < 400) throw new Error(`Redirected to ${res.headers.get('location') ?? 'another address'}: a sign-in page or proxy stands in front of the REST API.`);
    if (!res.ok) throw Object.assign(new Error(`serverInfo answered ${res.status}.`), { status: res.status });
    const info = (await res.json()) as { version?: string; deploymentType?: string; serverTitle?: string };
    const type = info.deploymentType ?? 'unknown';
    const isCloud = type.toLowerCase() === 'cloud';
    const summary = `${info.serverTitle ?? 'Jira'} ${info.version ?? ''}, deploymentType=${type}`;
    if (isCloud !== (config.flavor === 'cloud')) {
      return { warn: `${summary}. JIRA_FLAVOR is "${config.flavor}" but this looks like ${isCloud ? 'cloud' : 'datacenter'}; change JIRA_FLAVOR.` };
    }
    return summary;
  });
  if (!reachable) {
    notes.push('If the error mentions a certificate, set LACE_JIRA_CA_FILE (or NODE_EXTRA_CA_CERTS) to the company CA bundle. If it is a timeout, check HTTPS_PROXY / network access from this machine.');
  }

  const signedIn = await step('Credential accepted', async () => {
    const user = await jira.whoAmI();
    ctx = { user };
    return `${user.name} (${user.id}), ${user.groups?.length ?? 0} groups`;
  });

  if (signedIn && ctx) {
    const c: RequestContext = ctx;
    await step('Read fields and reference data', async () => {
      meta = await jira.getMeta(c);
      const custom = meta.fields.filter((f) => f.custom).length;
      const text = `${meta.fields.length} fields (${custom} custom), ${meta.issueTypes.length} issue types, ${meta.statuses.length} statuses, ${meta.projects.length} projects`;
      return custom > 80 ? { warn: `${text}. That is a lot of custom fields to fetch with every issue; list the ones you need in JIRA_CUSTOM_FIELDS.` } : text;
    });

    if (meta) {
      const m: JiraMeta = meta;
      const nameOf = (id: string | undefined) => (id ? `${id} "${m.fields.find((f) => f.id === id)?.name ?? '?'}"` : 'NOT FOUND');
      await step('Well-known fields', async () => {
        const wk = m.wellKnown;
        const text = `start date: ${nameOf(wk.startDate)}; story points: ${nameOf(wk.storyPoints)}; sprint: ${nameOf(wk.sprint)}; rank: ${nameOf(wk.rank)}; epic name: ${nameOf(wk.epicName)}`;
        const missing = [!wk.startDate && 'JIRA_FIELD_START_DATE', !wk.storyPoints && 'JIRA_FIELD_STORY_POINTS', !wk.sprint && 'JIRA_FIELD_SPRINT'].filter(Boolean);
        return missing.length ? { warn: `${text}. Set ${missing.join(', ')} to the right field if one exists (the Gantt needs a start date field).` } : text;
      });
      await step('Issue hierarchy', async () => {
        const epics = m.issueTypes.filter((t) => t.level === 1).map((t) => t.name);
        const subs = m.issueTypes.filter((t) => t.subtask).map((t) => t.name);
        const above = m.issueTypes.filter((t) => t.level >= 2).sort((a, b) => a.level - b.level).map((t) => `${t.name} (level ${t.level})`);
        const text = `epic types: ${[...new Set(epics)].join(', ') || 'none'}; sub-task types: ${[...new Set(subs)].join(', ') || 'none'}; above epics: ${[...new Set(above)].join(', ') || 'none found (name them in JIRA_HIERARCHY_TYPES if your Jira has them)'}`;
        return epics.length ? text : { warn: `${text}. No epic-level type found; set JIRA_EPIC_TYPES to the name your epics use.` };
      });
      await step('Link types', async () => {
        const names = m.linkTypes.map((t) => t.name);
        if (!names.length) return { warn: 'none: issue linking is off, so Gantt dependencies will be kept in the app only.' };
        const blocks = names.some((n) => n.toLowerCase() === 'blocks');
        return blocks ? names.join(', ') : { warn: `${names.join(', ')}. There is no "Blocks" type; choose the link type for finish-to-start dependencies in each Gantt's settings.` };
      });

      const project = config.projects?.[0] ?? m.projects[0]?.key;
      await step('Search', async () => {
        if (!project) throw new Error('No project is visible to this account.');
        const result = await jira.search(c, `project = "${project}" ORDER BY updated DESC`, 25);
        sample = result.issues;
        if (!sample.length) return { warn: `project ${project} has no issues this account can see.` };
        const first = sample[0]!;
        return `${sample.length} issues from ${project}${result.truncated ? ' (more exist)' : ''}; newest ${first.key} "${String(first.fields.summary).slice(0, 40)}"`;
      });

      if (sample.length) {
        const child = sample.find((i) => i.fields.parent);
        await step('Parents and children', async () => {
          if (!child) return { warn: 'none of the sampled issues has a parent, so epic and sub-task links could not be checked.' };
          const parent = child.fields.parent as ParentRef;
          const children = await jira.getChildren(c, [parent.key]);
          if (!children.some((x) => x.key === child.key)) throw new Error(`${child.key} names ${parent.key} as parent, but getChildren(${parent.key}) did not return it.`);
          const kind = (child.fields.issuetype as IssueType).subtask ? 'sub-task' : 'epic';
          return `${parent.key} has ${children.length} children (checked through a ${kind} relation)`;
        });
        await step('Issue detail', async () => {
          const detail = await jira.getIssueDetail(c, sample[0]!.key);
          return `${detail.key}: ${detail.transitions.length} transitions available, ${detail.comments.length} comments`;
        });
        await step('Match keys', async () => {
          const keys = sample.map((i) => i.key);
          const matched = await jira.matchKeys(c, `project = "${project}"`, keys);
          if (matched.length !== keys.length) throw new Error(`asked for ${keys.length} keys of ${project}, got ${matched.length} back.`);
          return `${matched.length} of ${keys.length}`;
        });
      }
      await step('JQL validation', async () => {
        const good = await jira.validateJql(c, 'assignee = currentUser() ORDER BY created');
        const bad = await jira.validateJql(c, 'nosuchfield_zz = 1');
        if (good.length) throw new Error(`a valid query was rejected: ${good.join(' ')}`);
        if (!bad.length) throw new Error('an invalid query was accepted.');
        return `invalid JQL is reported as: ${bad[0]}`;
      });
      await step('Boards and sprints', async () => {
        const boards = await jira.getBoards(c);
        const sprints = await jira.getSprints(c);
        return boards.length ? `${boards.length} boards, ${sprints.length} sprints` : { warn: 'no boards visible: the "issues from a board" rule and sprint pickers will be empty.' };
      });
      await step('Find users', async () => {
        const users = await jira.searchUsers(c, '');
        return users.length ? `${users.length} users listed` : { warn: 'the default user list is empty; assignee pickers will need a typed name.' };
      });
    }
  }

  printTable();
  for (const note of [...new Set(notes)]) console.log(`note: ${note}`);
  const failed = rows.filter((r) => r.outcome === 'FAIL').length;
  const warned = rows.filter((r) => r.outcome === 'WARN').length;
  console.log(failed ? `${failed} check(s) failed. See docs/JIRA_INTEGRATION.md, "Troubleshooting".` : warned ? `Connected, with ${warned} warning(s) to look at.` : 'All checks passed.');
  return failed ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err);
    process.exit(1);
  },
);
