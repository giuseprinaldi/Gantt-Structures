/**
 * Seed data for the mock Jira: three projects of believable work, laid out
 * around a given "today" so a fresh install always shows past, current and future work.
 * Generation is deterministic for a given date.
 */
import { fromDay, toDay, weekday } from '../../../shared/dates';
import type {
  Board,
  Comment,
  Component,
  FieldDef,
  Issue,
  IssueType,
  LinkType,
  Named,
  Priority,
  Project,
  Sprint,
  Status,
  User,
  Version,
  WellKnownFields,
} from '../../../shared/types';

export interface StoredLink {
  id: string;
  typeId: string;
  /** "source <type.outward> target" */
  source: string;
  target: string;
}

export interface MockData {
  seededOn: string;
  users: User[];
  projects: Project[];
  issueTypes: IssueType[];
  statuses: Status[];
  priorities: Priority[];
  resolutions: Named[];
  linkTypes: LinkType[];
  versions: Version[];
  components: Component[];
  sprints: Sprint[];
  boards: Board[];
  /** Issues without `issuelinks`; links are kept in `links` and joined on read. */
  issues: Issue[];
  links: StoredLink[];
  comments: Record<string, Comment[]>;
  counters: { issueId: number; linkId: number; commentId: number; perProject: Record<string, number> };
}

export const CF = {
  epicName: 'customfield_10011',
  startDate: 'customfield_10015',
  storyPoints: 'customfield_10016',
  rank: 'customfield_10019',
  sprint: 'customfield_10020',
  team: 'customfield_10050',
  risk: 'customfield_10051',
  businessValue: 'customfield_10052',
} as const;

export const WELL_KNOWN: WellKnownFields = {
  startDate: CF.startDate,
  storyPoints: CF.storyPoints,
  sprint: CF.sprint,
  rank: CF.rank,
  epicName: CF.epicName,
};

const TEAM_OPTIONS: Named[] = ['Core', 'Payments', 'Identity', 'Mobile', 'SRE'].map((name, i) => ({
  id: String(10100 + i),
  name,
}));
const RISK_OPTIONS: Named[] = ['Low', 'Medium', 'High'].map((name, i) => ({ id: String(10200 + i), name }));

export const FIELD_DEFS: FieldDef[] = [
  { id: 'summary', name: 'Summary', kind: 'string', custom: false, editable: true, jqlNames: ['summary'] },
  { id: 'description', name: 'Description', kind: 'text', custom: false, editable: true, jqlNames: ['description'] },
  { id: 'issuetype', name: 'Issue Type', kind: 'issuetype', custom: false, editable: false, jqlNames: ['issuetype', 'type'] },
  { id: 'status', name: 'Status', kind: 'status', custom: false, editable: false, jqlNames: ['status'] },
  { id: 'priority', name: 'Priority', kind: 'priority', custom: false, editable: true, jqlNames: ['priority'] },
  { id: 'assignee', name: 'Assignee', kind: 'user', custom: false, editable: true, jqlNames: ['assignee'] },
  { id: 'reporter', name: 'Reporter', kind: 'user', custom: false, editable: false, jqlNames: ['reporter'] },
  { id: 'project', name: 'Project', kind: 'project', custom: false, editable: false, jqlNames: ['project'] },
  { id: 'labels', name: 'Labels', kind: 'label', array: true, custom: false, editable: true, jqlNames: ['labels'] },
  { id: 'components', name: 'Components', kind: 'component', array: true, custom: false, editable: true, jqlNames: ['component'] },
  { id: 'fixVersions', name: 'Fix Versions', kind: 'version', array: true, custom: false, editable: true, jqlNames: ['fixversion'] },
  { id: 'versions', name: 'Affects Versions', kind: 'version', array: true, custom: false, editable: true, jqlNames: ['affectedversion'] },
  { id: 'created', name: 'Created', kind: 'datetime', custom: false, editable: false, jqlNames: ['created', 'createddate'] },
  { id: 'updated', name: 'Updated', kind: 'datetime', custom: false, editable: false, jqlNames: ['updated', 'updateddate'] },
  { id: 'duedate', name: 'Due Date', kind: 'date', custom: false, editable: true, jqlNames: ['duedate', 'due'] },
  { id: 'resolution', name: 'Resolution', kind: 'resolution', custom: false, editable: false, jqlNames: ['resolution'] },
  { id: 'resolutiondate', name: 'Resolved', kind: 'datetime', custom: false, editable: false, jqlNames: ['resolved', 'resolutiondate'] },
  { id: 'timeoriginalestimate', name: 'Original Estimate', kind: 'duration', custom: false, editable: true, jqlNames: ['originalestimate', 'timeoriginalestimate'] },
  { id: 'timeestimate', name: 'Remaining Estimate', kind: 'duration', custom: false, editable: true, jqlNames: ['remainingestimate', 'timeestimate'] },
  { id: 'timespent', name: 'Time Spent', kind: 'duration', custom: false, editable: false, jqlNames: ['timespent'] },
  { id: 'parent', name: 'Parent', kind: 'parent', custom: false, editable: true, jqlNames: ['parent'] },
  { id: 'issuelinks', name: 'Linked Issues', kind: 'links', array: true, custom: false, editable: false, jqlNames: ['issuelinks'] },
  { id: CF.epicName, name: 'Epic Name', kind: 'string', custom: true, editable: true, jqlNames: ['epic name', 'cf[10011]'] },
  { id: CF.startDate, name: 'Start date', kind: 'date', custom: true, editable: true, jqlNames: ['start date', 'cf[10015]'] },
  { id: CF.storyPoints, name: 'Story Points', kind: 'number', custom: true, editable: true, jqlNames: ['story points', 'cf[10016]'] },
  { id: CF.rank, name: 'Rank', kind: 'string', custom: true, editable: false, jqlNames: ['rank', 'cf[10019]'] },
  { id: CF.sprint, name: 'Sprint', kind: 'sprint', array: true, custom: true, editable: true, jqlNames: ['sprint', 'cf[10020]'] },
  { id: CF.team, name: 'Team', kind: 'option', custom: true, editable: true, jqlNames: ['team', 'cf[10050]'], options: TEAM_OPTIONS },
  { id: CF.risk, name: 'Risk', kind: 'option', custom: true, editable: true, jqlNames: ['risk', 'cf[10051]'], options: RISK_OPTIONS },
  { id: CF.businessValue, name: 'Business Value', kind: 'number', custom: true, editable: true, jqlNames: ['business value', 'cf[10052]'] },
];

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface EpicSeed {
  name: string;
  /** Days relative to today. */
  from: number;
  to: number;
  team: string;
  components: string[];
  /** Stories; a leading "!" marks a bug, "~" a task. The first three are done strictly in sequence. */
  stories: string[];
}

const PLAT_EPICS: EpicSeed[] = [
  {
    name: 'Single sign-on rollout', from: -78, to: -8, team: 'Identity', components: ['Auth'],
    stories: ['Evaluate identity providers', 'SAML service provider endpoints', 'OIDC login flow', 'Just-in-time user provisioning', 'Admin UI for SSO configuration', 'SSO audit logging', '!Session not invalidated on IdP logout'],
  },
  {
    name: 'Billing service migration', from: -46, to: 27, team: 'Payments', components: ['Billing', 'API'],
    stories: ['Map legacy invoice schema', 'Dual-write invoices to new service', 'Backfill historical invoices', 'Reconciliation report', 'Cut over read traffic', '~Decommission legacy billing jobs', '!Rounding differences on multi-currency invoices'],
  },
  {
    name: 'Observability stack', from: -21, to: 41, team: 'SRE', components: ['Infrastructure'],
    stories: ['Adopt OpenTelemetry SDK in services', 'Central trace collector', 'Service dashboards', 'Alert routing and on-call rotation', '~Log retention tiers', 'SLO definitions for tier-1 services'],
  },
  {
    name: 'API rate limiting', from: 4, to: 52, team: 'Core', components: ['API'],
    stories: ['Token bucket limiter library', 'Per-tenant quota configuration', 'Gateway integration', '429 responses and Retry-After headers', 'Usage dashboard for customers', '~Load test at 5x peak'],
  },
  {
    name: 'Tenant isolation hardening', from: 21, to: 83, team: 'Core', components: ['Infrastructure', 'Auth'],
    stories: ['Threat model review', 'Row-level security policies', 'Per-tenant encryption keys', 'Cross-tenant access tests', '~Penetration test remediation'],
  },
  {
    name: 'Developer portal v2', from: 46, to: 122, team: 'Core', components: ['Docs', 'API'],
    stories: ['Information architecture', 'API reference generator', 'Interactive API console', 'Getting-started guides', 'Self-service API keys', 'Portal search'],
  },
];

const MOB_EPICS: EpicSeed[] = [
  {
    name: 'Offline mode', from: -32, to: 36, team: 'Mobile', components: ['Shared'],
    stories: ['Local database schema', 'Sync engine', 'Conflict resolution rules', 'Offline indicators in UI', 'Background sync on reconnect', '!Duplicate records after interrupted sync'],
  },
  {
    name: 'Push notifications revamp', from: -11, to: 31, team: 'Mobile', components: ['iOS', 'Android'],
    stories: ['Notification preferences screen', 'Rich notification templates', 'Deep links from notifications', 'Quiet hours'],
  },
  {
    name: 'Onboarding redesign', from: 14, to: 72, team: 'Mobile', components: ['Shared'],
    stories: ['User research synthesis', 'New welcome flow', 'Permission priming screens', '~Onboarding analytics events', 'A/B test rollout'],
  },
  {
    name: 'Accessibility audit fixes', from: 32, to: 92, team: 'Mobile', components: ['iOS', 'Android'],
    stories: ['Screen reader labels', 'Dynamic type support', '!Colour contrast failures on dark theme', 'Focus order on forms'],
  },
];

/**
 * Levels above epics, kept in their own project as most companies do. One epic and
 * one initiative are left without a parent, so that loose ends show up in the demo.
 */
const PORTFOLIO: { theme: string | null; initiatives: { name: string; epics: string[] }[] }[] = [
  {
    theme: 'Enterprise readiness',
    initiatives: [
      { name: 'Identity and access for enterprise customers', epics: ['Single sign-on rollout', 'Tenant isolation hardening'] },
      { name: 'Billing platform renewal', epics: ['Billing service migration'] },
    ],
  },
  {
    theme: 'Reliability at scale',
    initiatives: [{ name: 'Run at five times peak load', epics: ['Observability stack', 'API rate limiting'] }],
  },
  {
    theme: 'Mobile growth',
    initiatives: [
      { name: 'Mobile engagement', epics: ['Offline mode', 'Push notifications revamp'] },
      { name: 'First-run experience', epics: ['Onboarding redesign'] },
    ],
  },
  { theme: null, initiatives: [{ name: 'Developer ecosystem', epics: ['Developer portal v2'] }] },
];

const OPS_TASKS: { name: string; from: number; days: number }[] = [
  { name: 'Rotate TLS certificates', from: -24, days: 4 },
  { name: 'Upgrade Postgres to 17', from: -12, days: 15 },
  { name: 'Patch base images', from: -6, days: 5 },
  { name: 'Disaster recovery drill', from: 6, days: 4 },
  { name: 'Renew domain registrations', from: -40, days: 2 },
  { name: 'Review firewall rules', from: 10, days: 8 },
  { name: 'Capacity plan for next half', from: 18, days: 12 },
  { name: 'Migrate CI runners', from: -3, days: 20 },
  { name: 'Audit service accounts', from: 25, days: 7 },
  { name: 'Update runbooks for billing cutover', from: 2, days: 6 },
  { name: 'Tune autoscaling thresholds', from: 33, days: 6 },
  { name: 'Archive stale storage buckets', from: 40, days: 5 },
];

const SUBTASK_TEMPLATES = ['Design', 'Implementation', 'Automated tests', 'Documentation'];
const LABELS = ['security', 'tech-debt', 'customer-request', 'compliance', 'performance', 'ux'];

/** Builds the full seed dataset relative to `today` ('YYYY-MM-DD'). */
export function seedData(today: string): MockData {
  const rand = mulberry32(20261208);
  const pick = <T>(list: readonly T[]): T => list[Math.floor(rand() * list.length)]!;
  const t0 = toDay(today);

  const users: User[] = [
    { id: 'u1', name: 'Amara Okafor', email: 'amara.okafor@example.com', groups: ['platform-team', 'leads'] },
    { id: 'u2', name: 'Daniel Reyes', email: 'daniel.reyes@example.com', groups: ['platform-team'] },
    { id: 'u3', name: 'Priya Nair', email: 'priya.nair@example.com', groups: ['platform-team'] },
    { id: 'u4', name: 'Tomasz Kowalski', email: 'tomasz.kowalski@example.com', groups: ['platform-team'] },
    { id: 'u5', name: 'Mei Tanaka', email: 'mei.tanaka@example.com', groups: ['mobile-team', 'leads'] },
    { id: 'u6', name: 'Lucas Ferreira', email: 'lucas.ferreira@example.com', groups: ['mobile-team'] },
    { id: 'u7', name: 'Ingrid Solberg', email: 'ingrid.solberg@example.com', groups: ['ops-team'] },
    { id: 'u8', name: 'Samir Haddad', email: 'samir.haddad@example.com', groups: ['ops-team', 'leads'] },
  ].map((u) => ({ ...u, active: true }));
  const byGroup = (g: string) => users.filter((u) => u.groups?.includes(g));

  const projects: Project[] = [
    { id: '10000', key: 'PLAT', name: 'Platform', leadId: 'u1' },
    { id: '10001', key: 'MOB', name: 'Mobile App', leadId: 'u5' },
    { id: '10002', key: 'OPS', name: 'Operations', leadId: 'u8' },
    { id: '10003', key: 'ROAD', name: 'Company Roadmap', leadId: 'u1' },
  ];
  const issueTypes: IssueType[] = [
    { id: '10000', name: 'Epic', subtask: false, level: 1 },
    { id: '10001', name: 'Story', subtask: false, level: 0 },
    { id: '10002', name: 'Task', subtask: false, level: 0 },
    { id: '10003', name: 'Bug', subtask: false, level: 0 },
    { id: '10004', name: 'Sub-task', subtask: true, level: -1 },
    { id: '10005', name: 'Initiative', subtask: false, level: 2 },
    { id: '10006', name: 'Theme', subtask: false, level: 3 },
  ];
  const [EPIC, STORY, TASK, BUG, SUBTASK, INITIATIVE, THEME] = issueTypes as [IssueType, IssueType, IssueType, IssueType, IssueType, IssueType, IssueType];
  const statuses: Status[] = [
    { id: '10000', name: 'To Do', category: 'new' },
    { id: '10001', name: 'In Progress', category: 'indeterminate' },
    { id: '10002', name: 'In Review', category: 'indeterminate' },
    { id: '10003', name: 'Done', category: 'done' },
  ];
  const [TODO, IN_PROGRESS, IN_REVIEW, DONE] = statuses as [Status, Status, Status, Status];
  const priorities: Priority[] = ['Highest', 'High', 'Medium', 'Low', 'Lowest'].map((name, rank) => ({
    id: String(rank + 1),
    name,
    rank,
  }));
  const resolutions: Named[] = [
    { id: '10000', name: 'Done' },
    { id: '10001', name: "Won't Do" },
    { id: '10002', name: 'Duplicate' },
  ];
  const linkTypes: LinkType[] = [
    { id: '10000', name: 'Blocks', outward: 'blocks', inward: 'is blocked by' },
    { id: '10001', name: 'Relates', outward: 'relates to', inward: 'relates to' },
    { id: '10002', name: 'Duplicate', outward: 'duplicates', inward: 'is duplicated by' },
    { id: '10003', name: 'Cloners', outward: 'clones', inward: 'is cloned by' },
  ];
  const versions: Version[] = [
    { id: '10000', name: '2026.4', projectKey: 'PLAT', released: true, startDate: fromDay(t0 - 100), releaseDate: fromDay(t0 - 14) },
    { id: '10001', name: '2027.1', projectKey: 'PLAT', released: false, startDate: fromDay(t0 - 13), releaseDate: fromDay(t0 + 48) },
    { id: '10002', name: '2027.2', projectKey: 'PLAT', released: false, startDate: fromDay(t0 + 49), releaseDate: fromDay(t0 + 125) },
    { id: '10003', name: '5.1', projectKey: 'MOB', released: true, startDate: fromDay(t0 - 90), releaseDate: fromDay(t0 - 38) },
    { id: '10004', name: '5.2', projectKey: 'MOB', released: false, startDate: fromDay(t0 - 37), releaseDate: fromDay(t0 + 38) },
    { id: '10005', name: '5.3', projectKey: 'MOB', released: false, startDate: fromDay(t0 + 39), releaseDate: fromDay(t0 + 95) },
  ];
  const componentNames: Record<string, string[]> = {
    PLAT: ['API', 'Auth', 'Billing', 'Infrastructure', 'Docs'],
    MOB: ['iOS', 'Android', 'Shared'],
    OPS: ['Infra', 'Security'],
  };
  const components: Component[] = [];
  for (const [projectKey, names] of Object.entries(componentNames)) {
    for (const name of names) components.push({ id: String(10000 + components.length), name, projectKey });
  }

  const boards: Board[] = [
    { id: '1', name: 'Platform board', type: 'scrum', jql: 'project = PLAT ORDER BY Rank ASC' },
    { id: '2', name: 'Mobile board', type: 'scrum', jql: 'project = MOB ORDER BY Rank ASC' },
    { id: '3', name: 'Ops kanban', type: 'kanban', jql: 'project = OPS ORDER BY Rank ASC' },
  ];

  // Two-week sprints, Monday to Friday of the following week.
  const sprints: Sprint[] = [];
  const mondayOf = (day: number) => day - (weekday(day) - 1);
  for (const board of boards.slice(0, 2)) {
    const prefix = board.id === '1' ? 'PLAT' : 'MOB';
    let start = mondayOf(t0) - 14 * 6;
    for (let n = 1; n <= 13; n++, start += 14) {
      const end = start + 11;
      sprints.push({
        id: String(100 + sprints.length),
        name: `${prefix} Sprint ${n}`,
        state: end < t0 ? 'closed' : start <= t0 ? 'active' : 'future',
        startDate: fromDay(start),
        endDate: fromDay(end),
        boardId: board.id,
      });
    }
  }

  const data: MockData = {
    seededOn: today,
    users, projects, issueTypes, statuses, priorities, resolutions, linkTypes, versions, components, sprints, boards,
    issues: [],
    links: [],
    comments: {},
    counters: { issueId: 20000, linkId: 30000, commentId: 40000, perProject: { PLAT: 0, MOB: 0, OPS: 0, ROAD: 0 } },
  };

  const workday = (day: number) => {
    const wd = weekday(day);
    return wd === 6 ? day + 2 : wd === 7 ? day + 1 : day;
  };
  const workdayBack = (day: number) => {
    const wd = weekday(day);
    return wd === 6 ? day - 1 : wd === 7 ? day - 2 : day;
  };
  const stamp = (day: number, hour = 10) => `${fromDay(day)}T${String(hour).padStart(2, '0')}:00:00.000Z`;

  interface NewIssue {
    project: Project;
    type: IssueType;
    summary: string;
    start: number | null;
    end: number | null;
    parent?: Issue;
    assignee?: User | null;
    points?: number | null;
    team?: string;
    componentNames?: string[];
    /** Forces "still open" even though the end date has passed, to seed some overdue work. */
    overdue?: boolean;
  }

  function addIssue(n: NewIssue): Issue {
    const num = ++data.counters.perProject[n.project.key]!;
    const key = `${n.project.key}-${num}`;
    const id = String(++data.counters.issueId);
    let status: Status = TODO;
    if (n.end !== null && n.start !== null) {
      if (n.end < t0 - 1 && !n.overdue) status = DONE;
      else if (n.start <= t0) status = rand() < 0.25 ? IN_REVIEW : IN_PROGRESS;
    }
    const done = status.category === 'done';
    const isEpic = n.type.level === 1;
    /** Epics and everything above them: planned by their children, so no points and no sprint. */
    const isParent = n.type.level >= 1;
    const points = isParent ? null : n.points ?? null;
    const original = points ? points * 6 * 3600 : n.type.subtask ? pick([4, 6, 8, 12]) * 3600 : null;
    let spent: number | null = null;
    let remaining: number | null = original;
    if (original) {
      if (done) {
        spent = Math.round((original * (0.8 + rand() * 0.5)) / 900) * 900;
        remaining = 0;
      } else if (status !== TODO) {
        spent = Math.round((original * (0.2 + rand() * 0.5)) / 900) * 900;
        remaining = Math.max(0, original - spent);
      }
    }
    const created = (n.start ?? t0) - 6 - Math.floor(rand() * 14);
    const sprint =
      !isParent && !n.type.subtask && n.end !== null
        ? sprints.find(
            (s) =>
              s.boardId === (n.project.key === 'PLAT' ? '1' : n.project.key === 'MOB' ? '2' : 'none') &&
              toDay(s.startDate!) <= n.end! &&
              n.end! <= toDay(s.endDate!) + 2,
          )
        : undefined;
    const version =
      !n.type.subtask && n.end !== null
        ? versions.find(
            (v) => v.projectKey === n.project.key && toDay(v.startDate!) <= n.end! && n.end! <= toDay(v.releaseDate!),
          )
        : undefined;
    const labels: string[] = [];
    if (!n.type.subtask && rand() < 0.45) labels.push(pick(LABELS));
    if (!n.type.subtask && rand() < 0.12) {
      const extra = pick(LABELS);
      if (!labels.includes(extra)) labels.push(extra);
    }
    const issue: Issue = {
      id,
      key,
      fields: {
        summary: n.summary,
        description: '',
        issuetype: n.type,
        status,
        priority: n.type === BUG ? pick(priorities.slice(0, 3)) : pick([priorities[1]!, priorities[2]!, priorities[2]!, priorities[3]!]),
        assignee: n.assignee ?? null,
        reporter: users.find((u) => u.id === n.project.leadId) ?? null,
        project: n.project,
        labels,
        components: (n.componentNames ?? [])
          .map((name) => components.find((c) => c.projectKey === n.project.key && c.name === name))
          .filter((c): c is Component => Boolean(c)),
        fixVersions: version ? [version] : [],
        versions: [],
        created: stamp(created, 9),
        updated: stamp(Math.min(t0, Math.max(created, (done ? n.end : n.start) ?? created)), 15),
        duedate: n.end === null ? null : fromDay(n.end),
        resolution: done ? resolutions[0]! : null,
        resolutiondate: done && n.end !== null ? stamp(n.end, 16) : null,
        timeoriginalestimate: original,
        timeestimate: remaining,
        timespent: spent,
        parent: n.parent ? { id: n.parent.id, key: n.parent.key } : null,
        [CF.epicName]: isEpic ? n.summary : null,
        [CF.startDate]: n.start === null ? null : fromDay(n.start),
        [CF.storyPoints]: points,
        [CF.rank]: `0|i${String(data.issues.length).padStart(5, '0')}:`,
        [CF.sprint]: sprint ? [sprint] : [],
        [CF.team]: n.team ? TEAM_OPTIONS.find((o) => o.name === n.team) ?? null : null,
        [CF.risk]: isParent ? pick(RISK_OPTIONS) : null,
        [CF.businessValue]: isParent ? pick([20, 40, 60, 80, 100]) : null,
      },
    };
    data.issues.push(issue);
    return issue;
  }

  function link(typeName: string, source: Issue, target: Issue): void {
    const type = linkTypes.find((t) => t.name === typeName)!;
    data.links.push({ id: String(++data.counters.linkId), typeId: type.id, source: source.key, target: target.key });
  }

  const storyByName = new Map<string, Issue>();
  const epicByName = new Map<string, Issue>();

  function addEpics(project: Project, seeds: EpicSeed[], team: User[]): void {
    for (const seed of seeds) {
      const from = t0 + seed.from;
      const to = t0 + seed.to;
      const epic = addIssue({
        project, type: EPIC, summary: seed.name, start: workday(from), end: workday(to),
        assignee: team[0], team: seed.team, componentNames: seed.components,
      });
      epicByName.set(seed.name, epic);
      const span = to - from;
      // The first three stories run strictly one after another (and block each other);
      // the rest run in parallel over the back half of the epic.
      const chainLen = Math.min(3, seed.stories.length);
      const chainSpan = Math.floor(span * 0.62);
      const slot = Math.floor(chainSpan / chainLen);
      let prev: Issue | null = null;
      let chainEnd = -Infinity;
      const epicStories: Issue[] = [];
      seed.stories.forEach((raw, i) => {
        const type = raw.startsWith('!') ? BUG : raw.startsWith('~') ? TASK : STORY;
        const summary = raw.replace(/^[!~]/, '');
        let start: number;
        let end: number;
        if (i < chainLen) {
          // Each story in the chain starts on the working day after the one before it ends,
          // so the Blocks links between them hold as finish-to-start dependencies.
          start = workday(Math.max(from + i * slot, chainEnd + 1));
          end = Math.max(start, workdayBack(from + (i + 1) * slot - 1));
          chainEnd = end;
        } else {
          const rest = seed.stories.length - chainLen;
          const offset = Math.floor(span * 0.4) + Math.floor(((i - chainLen) / Math.max(1, rest)) * span * 0.35);
          start = workday(from + offset);
          end = workday(Math.min(to, start + 6 + Math.floor(rand() * Math.max(4, span * 0.22))));
        }
        if (i >= chainLen && end <= start) end = workday(start + 2);
        const story = addIssue({
          project, type, summary, start, end, parent: epic,
          assignee: rand() < 0.08 ? null : pick(team),
          points: pick([1, 2, 3, 3, 5, 5, 8]),
          team: seed.team,
          componentNames: [pick(seed.components)],
          // A little overdue work in the epics that are under way.
          overdue: i === chainLen && seed.from < -15 && seed.to > 0,
        });
        storyByName.set(summary, story);
        epicStories.push(story);
        if (i < chainLen && prev) link('Blocks', prev, story);
        if (i < chainLen) prev = story;

        if (type === STORY && rand() < 0.42) {
          const count = 2 + Math.floor(rand() * 2);
          const len = Math.max(1, Math.floor((end - start + 1) / count));
          for (let s = 0; s < count; s++) {
            const sStart = workday(start + s * len);
            const sEnd = workday(Math.max(sStart, s === count - 1 ? end : start + (s + 1) * len - 1));
            addIssue({
              project, type: SUBTASK, summary: `${SUBTASK_TEMPLATES[s]!}: ${summary}`,
              start: sStart, end: sEnd, parent: story, assignee: pick(team), team: seed.team,
            });
          }
        }
      });
      // Make the epic span exactly cover its children, as a bottom-up parent would.
      const starts = epicStories.map((s) => toDay(s.fields[CF.startDate] as string));
      const ends = epicStories.map((s) => toDay(s.fields.duedate as string));
      epic.fields[CF.startDate] = fromDay(Math.min(...starts));
      epic.fields.duedate = fromDay(Math.max(...ends));
      const allDone = epicStories.every((s) => (s.fields.status as Status).category === 'done');
      const anyStarted = epicStories.some((s) => (s.fields.status as Status).category !== 'new');
      epic.fields.status = allDone ? DONE : anyStarted ? IN_PROGRESS : TODO;
      epic.fields.resolution = allDone ? resolutions[0]! : null;
      epic.fields.resolutiondate = allDone ? stamp(Math.max(...ends), 17) : null;
    }
  }

  addEpics(projects[0]!, PLAT_EPICS, byGroup('platform-team'));
  addEpics(projects[1]!, MOB_EPICS, byGroup('mobile-team'));

  const opsTeam = byGroup('ops-team');
  for (const task of OPS_TASKS) {
    const start = workday(t0 + task.from);
    const issue = addIssue({
      project: projects[2]!, type: TASK, summary: task.name, start, end: workday(start + task.days - 1),
      assignee: pick(opsTeam), points: pick([1, 2, 3, 5]), team: 'SRE', componentNames: [pick(['Infra', 'Security'])],
    });
    storyByName.set(task.name, issue);
  }
  // Two unscheduled backlog items, to show rows without bars.
  addIssue({ project: projects[2]!, type: TASK, summary: 'Evaluate secrets manager alternatives', start: null, end: null, assignee: null, points: 3, team: 'SRE' });
  addIssue({ project: projects[0]!, type: STORY, summary: 'Webhook delivery retries', start: null, end: null, assignee: null, points: 5, team: 'Core' });

  // Cross-project relationships.
  const rel = (type: string, a: string, b: string) => {
    const s = storyByName.get(a);
    const t = storyByName.get(b);
    if (s && t) link(type, s, t);
  };
  rel('Relates', 'Update runbooks for billing cutover', 'Cut over read traffic');
  rel('Blocks', 'Upgrade Postgres to 17', 'Row-level security policies');
  rel('Blocks', 'OIDC login flow', 'Self-service API keys');
  rel('Relates', 'Deep links from notifications', 'OIDC login flow');
  rel('Blocks', 'Central trace collector', 'Load test at 5x peak');
  rel('Relates', 'Usage dashboard for customers', 'Service dashboards');
  rel('Duplicate', 'Duplicate records after interrupted sync', 'Conflict resolution rules');

  const comment = (name: string, author: User, daysAgo: number, body: string) => {
    const issue = storyByName.get(name);
    if (!issue) return;
    (data.comments[issue.key] ??= []).push({
      id: String(++data.counters.commentId), author, body, created: stamp(t0 - daysAgo, 11),
    });
  };
  comment('Dual-write invoices to new service', users[1]!, 9, 'Dual-write is live behind a flag for 5% of tenants. No drift in the first 48 hours.');
  comment('Dual-write invoices to new service', users[0]!, 8, 'Good. Ramp to 50% once the reconciliation report is in place.');
  comment('Backfill historical invoices', users[2]!, 3, 'Backfill of 2024 data is running; 2023 and older still to schedule.');
  comment('Sync engine', users[5]!, 4, 'Delta sync works end to end on Android. iOS background task limits need another look.');
  comment('Upgrade Postgres to 17', users[6]!, 2, 'Staging upgraded. Replication lag stayed under two seconds during the switchover.');

  // Descriptions for a few issues so the detail panel has something to show.
  const describe = (name: string, text: string) => {
    const issue = storyByName.get(name);
    if (issue) issue.fields.description = text;
  };
  describe('Dual-write invoices to new service', 'Write every new invoice to both the legacy database and the billing service, compare the results asynchronously, and alert on any difference.');
  describe('Sync engine', 'Bidirectional delta sync between the on-device store and the API, resumable after interruption.');
  describe('Token bucket limiter library', 'Shared library implementing a distributed token bucket with per-key limits, usable from the gateway and from individual services.');

  // Initiatives and themes. Added last so that the keys and random details of everything above stay as they were.
  const roadmap = projects[3]!;
  const leads = users.filter((u) => u.groups?.includes('leads'));
  /** Gives a parent the dates and status its children imply. */
  const coverChildren = (parent: Issue, children: Issue[]) => {
    const dated = children.filter((c) => c.fields[CF.startDate] && c.fields.duedate);
    if (!dated.length) return;
    const last = Math.max(...dated.map((c) => toDay(c.fields.duedate as string)));
    parent.fields[CF.startDate] = fromDay(Math.min(...dated.map((c) => toDay(c.fields[CF.startDate] as string))));
    parent.fields.duedate = fromDay(last);
    const allDone = children.every((c) => (c.fields.status as Status).category === 'done');
    const anyStarted = children.some((c) => (c.fields.status as Status).category !== 'new');
    parent.fields.status = allDone ? DONE : anyStarted ? IN_PROGRESS : TODO;
    parent.fields.resolution = allDone ? resolutions[0]! : null;
    parent.fields.resolutiondate = allDone ? stamp(last, 17) : null;
  };
  PORTFOLIO.forEach((seed, t) => {
    const theme = seed.theme ? addIssue({ project: roadmap, type: THEME, summary: seed.theme, start: null, end: null, assignee: leads[0] }) : undefined;
    const initiatives = seed.initiatives.map((ini, i) => {
      const initiative = addIssue({
        project: roadmap, type: INITIATIVE, summary: ini.name, start: null, end: null, parent: theme,
        assignee: leads[(t + i) % leads.length],
      });
      const epics = ini.epics.map((name) => epicByName.get(name)).filter((e): e is Issue => Boolean(e));
      for (const epic of epics) epic.fields.parent = { id: initiative.id, key: initiative.key };
      coverChildren(initiative, epics);
      return initiative;
    });
    if (theme) coverChildren(theme, initiatives);
  });

  return data;
}
