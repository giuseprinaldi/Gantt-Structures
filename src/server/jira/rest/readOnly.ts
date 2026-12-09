/**
 * Wrappers that decide who may change Jira through this app, whatever route the
 * change takes (a cell edit, a drag in a structure, a Gantt reschedule): every
 * write ends in one of six JiraClient methods, and these wrap exactly those.
 *
 *  readOnly(client)            nobody may: for a first run against real data (LACE_JIRA_READONLY=1).
 *  guardWrites(client, allow)  only requests `allow` approves: for a shared service
 *                              credential, where Jira cannot tell people apart (LACE_JIRA_WRITE_GROUPS).
 */
import { JiraError } from '../client';
import type { JiraClient, RequestContext } from '../client';

const WRITES = ['createIssue', 'updateIssue', 'transitionIssue', 'createLink', 'deleteLink', 'addComment'] as const;

export function guardWrites<T extends JiraClient>(client: T, allow: (ctx: RequestContext) => boolean, refusal: string): T {
  return new Proxy(client, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver) as unknown;
      if (typeof value !== 'function') return value;
      if (!(WRITES as readonly string[]).includes(String(prop))) return value.bind(target);
      return async (ctx: RequestContext, ...rest: unknown[]) => {
        if (!allow(ctx)) throw new JiraError(refusal, 403);
        return (value as (...args: unknown[]) => unknown).call(target, ctx, ...rest);
      };
    },
  });
}

export function readOnly<T extends JiraClient>(client: T): T {
  return guardWrites(client, () => false, 'This server is connected to Jira in read-only mode, so nothing in Jira can be changed from here.');
}

/** Lets only members of the given Jira groups change Jira. */
export function writersOnly<T extends JiraClient>(client: T, groups: string[]): T {
  const wanted = new Set(groups.map((g) => g.toLowerCase()));
  return guardWrites(
    client,
    (ctx) => (ctx.user.groups ?? []).some((g) => wanted.has(g.toLowerCase())),
    'Your account may look at Jira data here but not change it. Ask an administrator of this app if you need to edit.',
  );
}
