/**
 * Sample Jira REST responses for tests, shaped like the examples in Atlassian's
 * API documentation. Values are invented; shapes are what matters.
 *
 * Cloud: https://developer.atlassian.com/cloud/jira/platform/rest/v3/
 * Data Center: https://docs.atlassian.com/software/jira/docs/api/REST/latest/
 * Jira Software fields: https://developer.atlassian.com/cloud/jira/software/rest/intro/#jira-software-field-input-formats
 */

const SELF = 'https://example.atlassian.net/rest/api/3';

// -- GET /rest/api/3/field ----------------------------------------------------

export const CLOUD_FIELDS = [
  { id: 'summary', key: 'summary', name: 'Summary', custom: false, orderable: true, navigable: true, searchable: true, clauseNames: ['summary'], schema: { type: 'string', system: 'summary' } },
  { id: 'description', key: 'description', name: 'Description', custom: false, clauseNames: ['description'], schema: { type: 'string', system: 'description' } },
  { id: 'issuetype', key: 'issuetype', name: 'Issue Type', custom: false, clauseNames: ['issuetype', 'type'], schema: { type: 'issuetype', system: 'issuetype' } },
  { id: 'status', key: 'status', name: 'Status', custom: false, clauseNames: ['status'], schema: { type: 'status', system: 'status' } },
  { id: 'priority', key: 'priority', name: 'Priority', custom: false, clauseNames: ['priority'], schema: { type: 'priority', system: 'priority' } },
  { id: 'assignee', key: 'assignee', name: 'Assignee', custom: false, clauseNames: ['assignee'], schema: { type: 'user', system: 'assignee' } },
  { id: 'reporter', key: 'reporter', name: 'Reporter', custom: false, clauseNames: ['reporter'], schema: { type: 'user', system: 'reporter' } },
  { id: 'project', key: 'project', name: 'Project', custom: false, clauseNames: ['project'], schema: { type: 'project', system: 'project' } },
  { id: 'labels', key: 'labels', name: 'Labels', custom: false, clauseNames: ['labels'], schema: { type: 'array', items: 'string', system: 'labels' } },
  { id: 'components', key: 'components', name: 'Components', custom: false, clauseNames: ['component'], schema: { type: 'array', items: 'component', system: 'components' } },
  { id: 'fixVersions', key: 'fixVersions', name: 'Fix versions', custom: false, clauseNames: ['fixVersion'], schema: { type: 'array', items: 'version', system: 'fixVersions' } },
  { id: 'versions', key: 'versions', name: 'Affects versions', custom: false, clauseNames: ['affectedVersion'], schema: { type: 'array', items: 'version', system: 'versions' } },
  { id: 'created', key: 'created', name: 'Created', custom: false, clauseNames: ['created', 'createdDate'], schema: { type: 'datetime', system: 'created' } },
  { id: 'updated', key: 'updated', name: 'Updated', custom: false, clauseNames: ['updated', 'updatedDate'], schema: { type: 'datetime', system: 'updated' } },
  { id: 'duedate', key: 'duedate', name: 'Due date', custom: false, clauseNames: ['due', 'duedate'], schema: { type: 'date', system: 'duedate' } },
  { id: 'resolution', key: 'resolution', name: 'Resolution', custom: false, clauseNames: ['resolution'], schema: { type: 'resolution', system: 'resolution' } },
  { id: 'resolutiondate', key: 'resolutiondate', name: 'Resolved', custom: false, clauseNames: ['resolutiondate', 'resolved'], schema: { type: 'datetime', system: 'resolutiondate' } },
  { id: 'timeoriginalestimate', key: 'timeoriginalestimate', name: 'Original estimate', custom: false, clauseNames: ['originalEstimate', 'timeoriginalestimate'], schema: { type: 'number', system: 'timeoriginalestimate' } },
  { id: 'timeestimate', key: 'timeestimate', name: 'Remaining Estimate', custom: false, clauseNames: ['remainingEstimate', 'timeestimate'], schema: { type: 'number', system: 'timeestimate' } },
  { id: 'timespent', key: 'timespent', name: 'Time Spent', custom: false, clauseNames: ['timespent'], schema: { type: 'number', system: 'timespent' } },
  { id: 'parent', key: 'parent', name: 'Parent', custom: false, clauseNames: ['parent'] },
  { id: 'issuelinks', key: 'issuelinks', name: 'Linked Issues', custom: false, clauseNames: [], schema: { type: 'array', items: 'issuelinks', system: 'issuelinks' } },
  { id: 'attachment', key: 'attachment', name: 'Attachment', custom: false, clauseNames: ['attachments'], schema: { type: 'array', items: 'attachment', system: 'attachment' } },
  { id: 'customfield_10011', key: 'customfield_10011', name: 'Epic Name', custom: true, clauseNames: ['cf[10011]', 'Epic Name'], schema: { type: 'string', custom: 'com.pyxis.greenhopper.jira:gh-epic-label', customId: 10011 } },
  { id: 'customfield_10014', key: 'customfield_10014', name: 'Epic Link', custom: true, clauseNames: ['cf[10014]', 'Epic Link'], schema: { type: 'any', custom: 'com.pyxis.greenhopper.jira:gh-epic-link', customId: 10014 } },
  { id: 'customfield_10100', key: 'customfield_10100', name: 'Parent Link', custom: true, clauseNames: ['cf[10100]', 'Parent Link'], schema: { type: 'any', custom: 'com.atlassian.jpo:jpo-custom-field-parent', customId: 10100 } },
  { id: 'customfield_10015', key: 'customfield_10015', name: 'Start date', custom: true, clauseNames: ['cf[10015]', 'Start date'], schema: { type: 'date', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:datepicker', customId: 10015 } },
  { id: 'customfield_10016', key: 'customfield_10016', name: 'Story point estimate', custom: true, clauseNames: ['cf[10016]', 'Story point estimate'], schema: { type: 'number', custom: 'com.pyxis.greenhopper.jira:jsw-story-points', customId: 10016 } },
  { id: 'customfield_10019', key: 'customfield_10019', name: 'Rank', custom: true, clauseNames: ['cf[10019]', 'Rank'], schema: { type: 'any', custom: 'com.pyxis.greenhopper.jira:gh-lexo-rank', customId: 10019 } },
  { id: 'customfield_10020', key: 'customfield_10020', name: 'Sprint', custom: true, clauseNames: ['cf[10020]', 'Sprint'], schema: { type: 'array', items: 'json', custom: 'com.pyxis.greenhopper.jira:gh-sprint', customId: 10020 } },
  { id: 'customfield_10026', key: 'customfield_10026', name: 'Story Points', custom: true, clauseNames: ['cf[10026]', 'Story Points'], schema: { type: 'number', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:float', customId: 10026 } },
  { id: 'customfield_10050', key: 'customfield_10050', name: 'Team', custom: true, clauseNames: ['cf[10050]', 'Team'], schema: { type: 'option', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:select', customId: 10050 } },
  { id: 'customfield_10051', key: 'customfield_10051', name: 'Notes', custom: true, clauseNames: ['cf[10051]', 'Notes'], schema: { type: 'string', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:textarea', customId: 10051 } },
  { id: 'customfield_10052', key: 'customfield_10052', name: 'Platforms', custom: true, clauseNames: ['cf[10052]', 'Platforms'], schema: { type: 'array', items: 'option', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:multicheckboxes', customId: 10052 } },
  { id: 'customfield_10053', key: 'customfield_10053', name: 'Reviewers', custom: true, clauseNames: ['cf[10053]', 'Reviewers'], schema: { type: 'array', items: 'user', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:multiuserpicker', customId: 10053 } },
  { id: 'customfield_10054', key: 'customfield_10054', name: 'Region', custom: true, clauseNames: ['cf[10054]', 'Region'], schema: { type: 'option-with-child', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:cascadingselect', customId: 10054 } },
  { id: 'customfield_10060', key: 'customfield_10060', name: 'Development', custom: true, clauseNames: ['cf[10060]', 'development'], schema: { type: 'any', custom: 'com.atlassian.jira.plugins.jira-development-integration-plugin:devsummarycf', customId: 10060 } },
];

/** Data Center lists the same fields without `key`; its Sprint schema says items are strings. */
export const DC_FIELDS = CLOUD_FIELDS.filter((f) => f.id !== 'parent' && f.id !== 'customfield_10016').map((f) =>
  f.id === 'customfield_10020' ? { ...f, schema: { ...f.schema, items: 'string' } } : f,
);

// -- users ----------------------------------------------------------------------

export const CLOUD_USER = {
  self: `${SELF}/user?accountId=5b10a2844c20165700ede21g`,
  accountId: '5b10a2844c20165700ede21g',
  accountType: 'atlassian',
  emailAddress: 'mia@example.com',
  avatarUrls: {
    '48x48': 'https://avatar.example.com/mia-48.png',
    '24x24': 'https://avatar.example.com/mia-24.png',
    '16x16': 'https://avatar.example.com/mia-16.png',
    '32x32': 'https://avatar.example.com/mia-32.png',
  },
  displayName: 'Mia Krystof',
  active: true,
  timeZone: 'Australia/Sydney',
  groups: { size: 2, items: [{ name: 'jira-software-users' }, { name: 'platform-team' }] },
};

export const DC_USER = {
  self: 'https://jira.example.com/rest/api/2/user?username=fred',
  key: 'JIRAUSER10100',
  name: 'fred',
  emailAddress: 'fred@example.com',
  avatarUrls: { '48x48': 'https://jira.example.com/secure/useravatar?size=large&ownerId=fred' },
  displayName: 'Fred F. User',
  active: true,
  timeZone: 'Europe/Berlin',
};

// -- issues ---------------------------------------------------------------------

const STATUS_IN_PROGRESS = {
  self: `${SELF}/status/10001`,
  description: 'Work has started.',
  iconUrl: 'https://example.atlassian.net/images/icons/statuses/inprogress.png',
  name: 'In Progress',
  id: '10001',
  statusCategory: { self: `${SELF}/statuscategory/4`, id: 4, key: 'indeterminate', colorName: 'yellow', name: 'In Progress' },
};

/** One issue as returned by search or GET /rest/api/3/issue/{key} on Cloud. */
export const CLOUD_ISSUE = {
  expand: 'operations,versionedRepresentations,editmeta,changelog,renderedFields',
  id: '10042',
  self: `${SELF}/issue/10042`,
  key: 'PLAT-42',
  fields: {
    summary: 'OIDC login flow',
    description: {
      type: 'doc',
      version: 1,
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'Support ' }, { type: 'text', text: 'authorization code', marks: [{ type: 'strong' }] }, { type: 'text', text: ' flow.' }] },
        {
          type: 'bulletList',
          content: [
            { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'PKCE' }] }] },
            { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Refresh tokens' }] }] },
          ],
        },
        { type: 'paragraph', content: [{ type: 'text', text: 'Ask ' }, { type: 'mention', attrs: { id: 'abc', text: '@Mia Krystof' } }, { type: 'hardBreak' }, { type: 'text', text: 'before changing scopes.' }] },
      ],
    },
    issuetype: { self: `${SELF}/issuetype/10001`, id: '10001', description: 'A user story.', iconUrl: 'https://example.atlassian.net/story.svg', name: 'Story', subtask: false, avatarId: 10315, hierarchyLevel: 0 },
    status: STATUS_IN_PROGRESS,
    priority: { self: `${SELF}/priority/2`, iconUrl: 'https://example.atlassian.net/images/icons/priorities/high.svg', name: 'High', id: '2' },
    assignee: CLOUD_USER,
    reporter: { ...CLOUD_USER, accountId: '5b10ac8d82e05b22cc7d4ef5', displayName: 'Emma Richards', emailAddress: undefined },
    project: { self: `${SELF}/project/10000`, id: '10000', key: 'PLAT', name: 'Platform', projectTypeKey: 'software', simplified: false },
    labels: ['security', 'sso'],
    components: [{ self: `${SELF}/component/10010`, id: '10010', name: 'Auth' }],
    fixVersions: [{ self: `${SELF}/version/10001`, id: '10001', description: '', name: '2027.1', archived: false, released: false, releaseDate: '2027-01-25' }],
    versions: [],
    created: '2026-10-01T09:15:22.345+0200',
    updated: '2026-12-03T16:02:11.000+0100',
    duedate: '2026-12-18',
    resolution: null,
    resolutiondate: null,
    timeoriginalestimate: 57600,
    timeestimate: 28800,
    timespent: 14400,
    parent: {
      id: '10007',
      key: 'PLAT-7',
      self: `${SELF}/issue/10007`,
      fields: { summary: 'Single sign-on rollout', status: STATUS_IN_PROGRESS, issuetype: { id: '10000', name: 'Epic', subtask: false, hierarchyLevel: 1 } },
    },
    issuelinks: [
      {
        id: '20001',
        self: `${SELF}/issueLink/20001`,
        type: { id: '10000', name: 'Blocks', inward: 'is blocked by', outward: 'blocks', self: `${SELF}/issueLinkType/10000` },
        outwardIssue: { id: '10043', key: 'PLAT-43', self: `${SELF}/issue/10043`, fields: { summary: 'Just-in-time user provisioning' } },
      },
      {
        id: '20002',
        self: `${SELF}/issueLink/20002`,
        type: { id: '10000', name: 'Blocks', inward: 'is blocked by', outward: 'blocks', self: `${SELF}/issueLinkType/10000` },
        inwardIssue: { id: '10041', key: 'PLAT-41', self: `${SELF}/issue/10041`, fields: { summary: 'SAML service provider endpoints' } },
      },
    ],
    customfield_10011: null,
    customfield_10014: null,
    customfield_10015: '2026-12-01',
    customfield_10016: null,
    customfield_10019: '0|i000ab:',
    customfield_10020: [
      { id: 37, name: 'PLAT Sprint 6', state: 'closed', boardId: 3, goal: '', startDate: '2026-11-16T09:00:00.000Z', endDate: '2026-11-30T09:00:00.000Z', completeDate: '2026-11-30T10:11:00.000Z' },
      { id: 38, name: 'PLAT Sprint 7', state: 'active', boardId: 3, goal: 'SSO', startDate: '2026-11-30T09:00:00.000Z', endDate: '2026-12-14T09:00:00.000Z' },
    ],
    customfield_10026: 5,
    customfield_10050: { self: `${SELF}/customFieldOption/10100`, value: 'Identity', id: '10100' },
    customfield_10051: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Pair with security.' }] }] },
    customfield_10052: [
      { self: `${SELF}/customFieldOption/10200`, value: 'Web', id: '10200' },
      { self: `${SELF}/customFieldOption/10201`, value: 'iOS', id: '10201' },
    ],
    customfield_10053: [CLOUD_USER],
    customfield_10054: { self: `${SELF}/customFieldOption/10300`, value: 'Europe', id: '10300', child: { self: `${SELF}/customFieldOption/10301`, value: 'Italy', id: '10301' } },
  },
};

/** The same story on Data Center: epic through Epic Link, usernames, wiki text, legacy sprint strings. */
export const DC_ISSUE = {
  expand: 'operations,versionedRepresentations,editmeta,changelog,renderedFields',
  id: '10042',
  self: 'https://jira.example.com/rest/api/2/issue/10042',
  key: 'PLAT-42',
  fields: {
    summary: 'OIDC login flow',
    description: 'Support *authorization code* flow.\n\n* PKCE\n* Refresh tokens',
    issuetype: { self: 'https://jira.example.com/rest/api/2/issuetype/10001', id: '10001', description: 'A user story.', iconUrl: 'https://jira.example.com/story.svg', name: 'Story', subtask: false, avatarId: 10315 },
    status: { ...STATUS_IN_PROGRESS, self: 'https://jira.example.com/rest/api/2/status/10001' },
    priority: { self: 'https://jira.example.com/rest/api/2/priority/2', iconUrl: 'https://jira.example.com/images/icons/priorities/high.svg', name: 'High', id: '2' },
    assignee: DC_USER,
    reporter: { ...DC_USER, name: 'emma', key: 'emma', displayName: 'Emma Richards' },
    project: { self: 'https://jira.example.com/rest/api/2/project/10000', id: '10000', key: 'PLAT', name: 'Platform', projectTypeKey: 'software' },
    labels: ['security', 'sso'],
    components: [{ self: 'https://jira.example.com/rest/api/2/component/10010', id: '10010', name: 'Auth' }],
    fixVersions: [{ self: 'https://jira.example.com/rest/api/2/version/10001', id: '10001', name: '2027.1', archived: false, released: false, releaseDate: '2027-01-25' }],
    versions: [],
    created: '2026-10-01T09:15:22.345+0200',
    updated: '2026-12-03T16:02:11.000+0100',
    duedate: '2026-12-18',
    resolution: null,
    resolutiondate: null,
    timeoriginalestimate: 57600,
    timeestimate: 28800,
    timespent: 14400,
    issuelinks: CLOUD_ISSUE.fields.issuelinks,
    customfield_10011: null,
    customfield_10014: 'PLAT-7',
    customfield_10015: '2026-12-01',
    customfield_10019: '0|i000ab:',
    customfield_10020: [
      'com.atlassian.greenhopper.service.sprint.Sprint@1bf75fd[id=37,rapidViewId=3,state=CLOSED,name=PLAT Sprint 6,startDate=2026-11-16T09:00:00.000+01:00,endDate=2026-11-30T09:00:00.000+01:00,completeDate=2026-11-30T10:11:00.000+01:00,sequence=37]',
      'com.atlassian.greenhopper.service.sprint.Sprint@1689feb[id=38,rapidViewId=3,state=ACTIVE,name=PLAT Sprint 7, hardening,startDate=2026-11-30T09:00:00.000+01:00,endDate=2026-12-14T09:00:00.000+01:00,completeDate=<null>,activatedDate=2026-11-30T09:00:00.000+01:00,sequence=38,goal=<null>,autoStartStop=false]',
    ],
    customfield_10026: 5,
    customfield_10050: { self: 'https://jira.example.com/rest/api/2/customFieldOption/10100', value: 'Identity', id: '10100' },
    customfield_10051: 'Pair with security.',
    customfield_10052: [
      { self: 'https://jira.example.com/rest/api/2/customFieldOption/10200', value: 'Web', id: '10200' },
      { self: 'https://jira.example.com/rest/api/2/customFieldOption/10201', value: 'iOS', id: '10201' },
    ],
    customfield_10053: [DC_USER],
    customfield_10054: null,
  },
};

/** A Data Center sub-task: its parent comes in the `parent` field, as on Cloud. */
export const DC_SUBTASK = {
  id: '10090',
  key: 'PLAT-90',
  fields: {
    summary: 'Write token refresh tests',
    issuetype: { id: '10004', name: 'Sub-task', subtask: true },
    project: { id: '10000', key: 'PLAT', name: 'Platform' },
    parent: { id: '10042', key: 'PLAT-42', fields: { summary: 'OIDC login flow' } },
    customfield_10014: null,
  },
};

// -- other resources ------------------------------------------------------------

/** GET /rest/api/3/issueLinkType */
export const LINK_TYPES = {
  issueLinkTypes: [
    { id: '10000', inward: 'is blocked by', name: 'Blocks', outward: 'blocks', self: `${SELF}/issueLinkType/10000` },
    { id: '10001', inward: 'is duplicated by', name: 'Duplicate', outward: 'duplicates', self: `${SELF}/issueLinkType/10001` },
  ],
};

/** GET /rest/api/3/priority */
export const PRIORITIES = [
  { self: `${SELF}/priority/1`, statusColor: '#d04437', description: '', iconUrl: 'https://example.atlassian.net/highest.svg', name: 'Highest', id: '1' },
  { self: `${SELF}/priority/2`, statusColor: '#f15C75', description: '', iconUrl: 'https://example.atlassian.net/high.svg', name: 'High', id: '2' },
  { self: `${SELF}/priority/3`, statusColor: '#f79232', description: '', iconUrl: 'https://example.atlassian.net/medium.svg', name: 'Medium', id: '3' },
];

/** GET /rest/api/3/status */
export const STATUSES = [
  { id: '10000', name: 'To Do', statusCategory: { id: 2, key: 'new', colorName: 'blue-gray', name: 'To Do' } },
  STATUS_IN_PROGRESS,
  { id: '10002', name: 'Done', statusCategory: { id: 3, key: 'done', colorName: 'green', name: 'Done' } },
  { id: '1', name: 'Odd', statusCategory: { id: 1, key: 'undefined', colorName: 'medium-gray', name: 'No Category' } },
];

/** GET /rest/api/3/issuetype */
export const CLOUD_ISSUE_TYPES = [
  { id: '10000', name: 'Epic', subtask: false, hierarchyLevel: 1, iconUrl: 'https://example.atlassian.net/epic.svg' },
  { id: '10001', name: 'Story', subtask: false, hierarchyLevel: 0 },
  { id: '10002', name: 'Task', subtask: false, hierarchyLevel: 0 },
  { id: '10004', name: 'Sub-task', subtask: true, hierarchyLevel: -1 },
  { id: '10005', name: 'Initiative', subtask: false, hierarchyLevel: 2 },
];

export const DC_ISSUE_TYPES = CLOUD_ISSUE_TYPES.filter((t) => t.id !== '10005').map(({ hierarchyLevel: _level, ...rest }) => rest);

/** GET /rest/api/3/issue/{key}/transitions */
export const TRANSITIONS = {
  expand: 'transitions',
  transitions: [
    { id: '21', name: 'Start review', to: { id: '10003', name: 'In Review', statusCategory: { id: 4, key: 'indeterminate', name: 'In Progress' } }, hasScreen: false, isGlobal: true },
    { id: '31', name: 'Done', to: { id: '10002', name: 'Done', statusCategory: { id: 3, key: 'done', name: 'Done' } }, hasScreen: false, isGlobal: true },
  ],
};

/** One comment from GET /rest/api/3/issue/{key}/comment (Cloud: ADF body). */
export const CLOUD_COMMENT = {
  self: `${SELF}/issue/10042/comment/30001`,
  id: '30001',
  author: CLOUD_USER,
  body: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Looks good to me.' }] }] },
  updateAuthor: CLOUD_USER,
  created: '2026-12-02T10:30:00.000+0000',
  updated: '2026-12-02T10:30:00.000+0000',
  jsdPublic: true,
};

export const DC_COMMENT = { ...CLOUD_COMMENT, author: DC_USER, updateAuthor: DC_USER, body: 'Looks good to me.' };

/** One sprint from GET /rest/agile/1.0/board/{id}/sprint */
export const AGILE_SPRINT = {
  id: 38,
  self: 'https://example.atlassian.net/rest/agile/1.0/sprint/38',
  state: 'active',
  name: 'PLAT Sprint 7',
  startDate: '2026-11-30T09:00:00.000Z',
  endDate: '2026-12-14T09:00:00.000Z',
  originBoardId: 3,
  goal: 'SSO',
};

/** One version from GET /rest/api/3/project/{key}/versions */
export const VERSION = {
  self: `${SELF}/version/10001`,
  id: '10001',
  description: 'First release of the year',
  name: '2027.1',
  archived: false,
  released: false,
  startDate: '2026-11-25',
  releaseDate: '2027-01-25',
  overdue: false,
  userStartDate: '25/Nov/26',
  userReleaseDate: '25/Jan/27',
  projectId: 10000,
};

/** Error bodies as Jira sends them. */
export const ERROR_BAD_JQL = {
  errorMessages: ["Field 'universe' does not exist or you do not have permission to view it."],
  warningMessages: [],
};

export const ERROR_FIELD = {
  errorMessages: [],
  errors: { customfield_10026: "Field 'customfield_10026' cannot be set. It is not on the appropriate screen, or unknown." },
};
