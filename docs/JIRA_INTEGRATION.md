# Connecting the app to a real Jira

This guide takes the app from its built-in demo data to a company Jira. It is written for whoever does that work, human or AI agent, and assumes no knowledge of how the app was built.

**Read this first.** The Jira adapter in `src/server/jira/rest/` was written from Atlassian's published REST documentation and is tested against recorded response shapes with a stubbed network. **It has never been run against a real Jira.** Expect to fix things in it. The phases below are ordered so that each mistake shows up early, in a read-only step, with a command that names it.

Everything that talks to Jira sits behind two interfaces:

| Seam | Where | What it does |
| --- | --- | --- |
| `JiraClient` | `src/server/jira/client.ts` | Every read and write of Jira data, in the app's own normalized shapes (`src/shared/types.ts`). Implemented by `MockJira` (demo) and `RestJira` (real). |
| `AuthProvider` | `src/server/auth.ts` | Turns an incoming HTTP request into "who is this, and which Jira credential acts for them". Implemented in `src/server/jira/rest/auth.ts`. |

Connecting a Jira should need changes only in `src/server/jira/rest/`, `src/server/config.ts` and `src/server/index.ts`. If a fix seems to need a change in `src/web/`, `src/shared/` or `src/server/services/`, the adapter is most likely returning a shape that breaks the contract; fix the adapter and add the case to `src/server/jira/contract.ts`.

## Contents

1. [Cloud or Data Center](#1-cloud-or-data-center)
2. [The phases](#2-the-phases)
3. [Choosing how people sign in](#3-choosing-how-people-sign-in)
4. [Deployment](#4-deployment)
5. [How Jira fields map to the app](#5-how-jira-fields-map-to-the-app)
6. [How edits are sent to Jira](#6-how-edits-are-sent-to-jira)
7. [JQL: the demo engine versus real Jira](#7-jql-the-demo-engine-versus-real-jira)
8. [Gantt dependencies and link types](#8-gantt-dependencies-and-link-types)
9. [Rate limits, caching and performance](#9-rate-limits-caching-and-performance)
10. [Security](#10-security)
11. [Troubleshooting](#11-troubleshooting)
12. [Atlassian references](#12-atlassian-references)
13. [Notes from the app side](#13-notes-from-the-app-side)
14. [Levels above epics: initiatives, themes](#14-levels-above-epics-initiatives-themes)

## 1. Cloud or Data Center

The two flavors differ in API version, search endpoint, user identity, text format and how epics are linked. The adapter handles both, chosen by `JIRA_FLAVOR`.

```
Does the address end in .atlassian.net?
├─ yes → JIRA_FLAVOR=cloud
└─ no  → ask Jira:  GET {JIRA_BASE_URL}/rest/api/2/serverInfo
         ├─ "deploymentType": "Cloud"            → JIRA_FLAVOR=cloud
         └─ "deploymentType": "Server" or
            "DataCenter" (or the key is absent)  → JIRA_FLAVOR=datacenter
```

`npm run jira:check` makes that call and warns when `JIRA_FLAVOR` disagrees with the answer. `serverInfo` also returns `version`; note it, because behavior on Data Center depends on it (personal access tokens need Jira 8.14 or later [D3]).

| | Cloud | Data Center / Server |
| --- | --- | --- |
| REST base | `/rest/api/3` | `/rest/api/2` |
| Search | `POST /rest/api/3/search/jql`, paged by `nextPageToken`, no total [C1] | `POST /rest/api/2/search`, paged by `startAt`, returns `total` [D1] |
| Fetch by key | `POST /rest/api/3/issue/bulkfetch` [C2] | search with `key in (...)` |
| Validate JQL | `POST /rest/api/3/jql/parse?validation=strict` [C4] | a search with `maxResults: 0`; errors arrive as HTTP 400 |
| User id | `accountId` | `name` (the username) |
| Rich text (description, comments) | Atlassian Document Format, JSON | plain text / wiki markup |
| Epic → issue | `parent` field on the child | "Epic Link" custom field holding the epic's key |
| Initiative → epic, and higher levels | `parent` field on the child | Advanced Roadmaps' "Parent Link" custom field (section 14) |
| Sprint value on an issue | array of objects [C7] | array of `com.atlassian.greenhopper...Sprint@...[id=..,name=..]` strings on older versions, objects on newer |
| Credential | `Basic base64(email:api_token)` [C8] | `Bearer <personal access token>` [D3], or Basic username:password |

## 2. The phases

Do them in order. Do not start a phase until the previous one's verification passes. Settings go in a `.env` file in the project root (copy `.env.example`; it documents every variable) or in real environment variables, which win.

### Phase 1: probe the connection (changes nothing)

Set `JIRA_BASE_URL`, `JIRA_FLAVOR`, `JIRA_TOKEN` (and `JIRA_EMAIL` on Cloud) for an account that can see at least one project you intend to use. Then:

```
npm run jira:check
```

It prints one line per check (`PASS`, `WARN` or `FAIL`): reach Jira, credential accepted, fields and reference data, the well-known fields it found, issue hierarchy, link types, a small search, parents and children, issue detail, key matching, JQL validation, boards and sprints, user search. Exit code 0 means connected; 1 means a check failed; 2 means settings are missing.

Act on the output before moving on:

- **Well-known fields.** If start date, story points or sprint is `NOT FOUND` or wrong, set `JIRA_FIELD_START_DATE` etc. to the field's id or exact name. The Gantt needs a start date field; many sites have none and must pick or create a date custom field (commonly "Start date" or "Target start").
- **Issue hierarchy.** If no epic type is found on Data Center, set `JIRA_EPIC_TYPES` to the names your epics use. The same line lists the issue types above epics; if your Jira has initiatives or themes and the line says "none found", see section 14.
- **Many custom fields.** If the check warns about the number of custom fields, list the ones you want as columns in `JIRA_CUSTOM_FIELDS`. Every listed field is requested with every issue.
- **Scope.** Set `JIRA_PROJECTS` to the projects the app should cover.

### Phase 2: read-only contract tests

`src/server/jira/contract.ts` is the executable definition of what the app expects from a `JiraClient`. The same suite runs against the demo adapter in the normal test run. Run it against your Jira, reading only:

```
npm run test:jira
```

With `LACE_JIRA_TEST_PROJECT` unset, the write tests are skipped. The suite reads from `LACE_JIRA_READ_PROJECT` (default: the first of `JIRA_PROJECTS`) and picks its examples from the 300 most recently updated issues there. Tests that need a situation the project does not contain (an issue under an epic, a sub-task, a linked issue) are skipped and say so; point `LACE_JIRA_READ_PROJECT` at a project that has them.

A failure here is a bug in `RestJira` or `normalize.ts`, or an instance difference they do not handle yet. To fix one: capture the raw JSON Jira returned (for example `curl -H "Authorization: Bearer $JIRA_TOKEN" "$JIRA_BASE_URL/rest/api/2/issue/KEY-1"`), strip anything private, add it as a fixture in `src/server/jira/rest/fixtures.ts`, write the failing case in `normalize.test.ts` or `restJira.test.ts`, then fix the code. Those tests need no network, so the fix stays covered.

### Phase 3: the app, read-only, against a real project

```
LACE_JIRA=rest
LACE_JIRA_READONLY=1
```

```
npm run dev
```

`LACE_JIRA_READONLY=1` makes the server refuse every change to Jira (HTTP 403 with an explanation), whatever the credential could do. Structures, views and Gantt settings are stored by the app and can still be created.

Check by hand, in a structure built from a real project:

- **New structure** on the home page lists the expected projects, and only those.
- A new structure made with the "Epics and their issues" starting point shows epics with their stories beneath, and sub-tasks beneath stories.
- If your Jira has levels above epics: with the project that holds them ticked as well, initiatives appear above their epics (section 14).
- Columns show sensible values for assignee, status, sprint, story points, dates, estimates and a custom field of each type you listed.
- A JQL filter and a text filter narrow the rows; an invalid JQL shows Jira's own error message.
- Grouping by status / assignee / sprint works; totals add up.
- The Gantt draws bars from your start and due date fields, and "Blocks" links as arrows in the right direction (the blocker's bar comes first).
- Editing a cell is refused with the read-only message, and nothing changed in Jira.

### Phase 4: writes, against a sandbox project

Ask for a project nobody works in. Then:

```
LACE_JIRA_TEST_PROJECT=SANDBOX
npm run test:jira
```

The write half creates about twenty issues per run, labelled `lace-contract-test`, edits them, links them, comments on them, transitions one, and leaves them all behind (delete them in Jira with the JQL `labels = lace-contract-test`). It checks every editable field kind, clearing values, parent changes, link direction and that a search finds what was just written.

Expect instance-specific failures here more than anywhere: required custom fields on the create screen, fields missing from the edit screen, workflow validators. The error text is Jira's own. Decide for each whether the sandbox project's configuration or the adapter should change.

When it passes, remove `LACE_JIRA_READONLY`, restart, and repeat the Phase 3 checklist with edits: change a cell, drag an issue under another epic, reschedule a bar, draw a dependency, transition an issue, add a comment. Confirm each in Jira itself.

### Phase 5: decide how people sign in

See [section 3](#3-choosing-how-people-sign-in). Verification: sign in as two people with different Jira permissions and confirm each sees and can change only what Jira allows them (per-user mode), or that the restrictions you configured hold (service mode).

### Phase 6: deploy

See [section 4](#4-deployment). Verification: `npm run build && npm start`, then open the app through the reverse proxy over HTTPS from another machine.

## 3. Choosing how people sign in

Set with `LACE_AUTH`. This is a decision for the team and whoever owns Jira security, not a technical default. Decide it explicitly.

### `LACE_AUTH=user`: everyone uses their own Jira token (recommended)

Each person opens the app, is sent to `/auth/login`, and pastes a token they created in Jira (Cloud: an API token plus their e-mail [C8]; Data Center: a personal access token [D3]). Every call to Jira is then made with that person's token.

- **Jira enforces everything.** People see and change exactly what they could in Jira itself: project permissions, issue security levels, workflow conditions. Changes appear in issue history under their own name.
- The server needs `LACE_SESSION_SECRET` (32+ random characters) and no Jira credential of its own.
- The token is stored on the server encrypted (AES-256-GCM) with a key derived from `LACE_SESSION_SECRET` and the session id, which exists only in the person's browser cookie. A copy of the `data/` folder alone, or of the secret alone, does not reveal tokens. Sessions end after 14 idle days, on sign-out, or when Jira stops accepting the token.
- Cost: every person creates a token once (and again when it expires). On Data Center this requires personal access tokens to be enabled.

### `LACE_AUTH=service`: one Jira account does everything

The server holds one credential (`JIRA_EMAIL` / `JIRA_TOKEN`) and uses it for every person.

**Jira cannot tell people apart in this mode.** Anyone who can reach the app sees everything that account can see and, unless restricted, can change everything it can change. Issue history shows the service account, not the person. Jira permissions no longer protect anything; only the settings below do.

A service account **is acceptable** when all of these hold:

- Everyone who can reach the app is allowed to see every issue in the projects listed in `JIRA_PROJECTS` (no issue security levels or per-team restrictions inside them).
- Either the app is read-only (`LACE_JIRA_READONLY=1`), or it is accepted that edits are recorded under the service account, and who may edit is limited with `LACE_JIRA_WRITE_GROUPS`.
- The account has the least permission that works: Browse Projects for reading; add Edit Issues, Schedule Issues, Link Issues, Transition Issues, Add Comments, Create Issues only if the app may write. Never a Jira administrator.
- Access to the app itself is controlled (network or single sign-on at the reverse proxy).

It **is not acceptable** when any project in scope has issues some of the audience must not see, when changes must be attributable to a person, or when company policy forbids shared credentials. Use `LACE_AUTH=user` then.

Settings that go with service mode:

| Setting | Effect |
| --- | --- |
| `JIRA_PROJECTS=A,B` | The adapter adds `project in (A, B)` to every search and refuses any issue key, project or link outside the list before calling Jira. Set this always. |
| `LACE_USER_HEADER=x-forwarded-user` | A reverse proxy that has already signed the person in passes their Jira username (Data Center) or accountId / e-mail (Cloud) in this header. The app looks the person up in Jira, so structure ownership, "assigned to me" and group-based sharing work per person. Without it, everyone is the service account. **The proxy must remove this header from incoming requests** and the app must be reachable only through the proxy, or anyone can claim to be anyone. |
| `LACE_JIRA_WRITE_GROUPS=g1,g2` | Only members of these Jira groups may change Jira. Requires `LACE_USER_HEADER`. |
| `LACE_JIRA_READONLY=1` | Nobody may change Jira. |

The server prints a warning at startup for each of these protections that is missing.

One known limit: in JQL, `currentUser()` means the service account, whoever is looking.

## 4. Deployment

The app is one Node process that serves both the API and the built web pages.

```
npm ci
npm run build        # web → dist/web, server → dist/server/index.mjs
npm start            # node dist/server/index.mjs
```

- **Node** 22 or later is recommended (the code uses built-in `fetch`, `process.loadEnvFile` and, for `LACE_JIRA_CA_FILE`, `tls.setDefaultCACertificates`).
- **Dependencies at run time.** The server bundle keeps its packages external, so `node_modules` must be present next to `dist/` (`npm ci --omit=dev` is enough to run; `npm run jira:check` and the tests need the dev dependencies).
- **Settings** come from the environment or from `.env` in the working directory. Keep `.env` out of version control (it is in `.gitignore`) and readable only by the service user. Secrets are read from the environment only and are never written to logs.
- **Data.** Everything the app owns (structures, views, Gantt settings, history, sign-in sessions) is JSON under `LACE_DATA_DIR` (default `./data`). Put it on persistent storage and back it up; restoring is copying the folder back while the server is stopped. Run **one** instance per data folder: there is no locking between processes. `npm run reset-data` lists and deletes its contents (stop the server first).
- **Listening address.** By default `127.0.0.1:4400`. Keep it on localhost and put a reverse proxy in front.
- **Reverse proxy and HTTPS.** Terminate TLS at the proxy (nginx, IIS with ARR, Apache, Caddy) and forward to `http://127.0.0.1:4400`. The session cookie is marked `Secure`, so per-user sign-in works only over HTTPS (`LACE_COOKIE_SECURE=0` exists for local testing only). No WebSockets are used. Allow request bodies of a few megabytes and a read timeout of at least 120 seconds, since generating a large structure waits on Jira.
- **Company certificate authority.** If Jira's certificate is signed by an internal CA, set `LACE_JIRA_CA_FILE` to a PEM file with that CA, or start Node with `NODE_EXTRA_CA_CERTS=/path/ca.pem`. Certificate checking is never disabled, and nothing in the code offers a way to.
- **Outbound proxy.** Node's `fetch` does not use `HTTPS_PROXY` by default. If Jira is reachable only through a forward proxy, start Node with `NODE_USE_ENV_PROXY=1` (recent Node 22 and 24 releases; check `node --help` for `--use-env-proxy`) together with `HTTPS_PROXY`, or run the app on a host with a direct route.
- **Process supervision.** Use whatever the environment provides (systemd, a Windows service wrapper, a container). The server stops cleanly on SIGINT / SIGTERM, flushing data first.
- **Admins.** `LACE_ADMINS` lists user ids (Cloud accountId, Data Center username) with control over every structure.

Minimal nginx location, for orientation:

```
location / {
    proxy_pass http://127.0.0.1:4400;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto https;
    proxy_set_header X-Forwarded-User "";      # never trust this header from outside
    proxy_read_timeout 120s;
    client_max_body_size 8m;
}
```

## 5. How Jira fields map to the app

The app's field list is built from `GET /rest/api/{2|3}/field` by `buildFieldModel` in `normalize.ts`. System fields are fixed; custom fields are included by type.

| App field id | Kind | Read from Jira | Notes |
| --- | --- | --- | --- |
| `summary` | string | `fields.summary` | |
| `description`, `environment` | text | Cloud: ADF document flattened to plain text. DC: the string as is | Formatting is lost on Cloud when the app rewrites a description (see section 6). |
| `issuetype` | issuetype | `fields.issuetype` | `level`: -1 for sub-tasks; the level given in `JIRA_HIERARCHY_TYPES` for a type named there; else Jira's `hierarchyLevel` where given (Cloud); otherwise 1 for types named in `JIRA_EPIC_TYPES` and 0 for the rest. `subtask` from Jira. |
| `status` | status | `fields.status` with `statusCategory.key` (`new` / `indeterminate` / `done`) | Changed only through transitions. |
| `priority` | priority | `fields.priority` | Rank order from `GET /priority`. |
| `assignee`, `reporter`, `creator` | user | Cloud `accountId` / DC `name` as the id | |
| `project` | project | `fields.project` | |
| `labels` | label[] | `fields.labels` | |
| `components` | component[] | `fields.components` | |
| `fixVersions`, `versions` | version[] | as named | |
| `created`, `updated`, `resolutiondate` | datetime | converted to ISO 8601 UTC | |
| `duedate` | date | `fields.duedate` | Default Gantt end date. |
| `resolution` | resolution | `fields.resolution` | Read-only. |
| `timeoriginalestimate`, `timeestimate`, `timespent`, `aggregate*` | duration (seconds) | as named | Estimates are written through `timetracking` (section 6). Needs time tracking enabled. |
| `parent` | parent | Cloud: `fields.parent`. DC: `fields.parent` for sub-tasks, the Epic Link field for issues in epics, the Parent Link field for epics and higher (section 14) | One normalized field for every relation. On DC the parent's key is used as the parent id. The Epic Link and Parent Link fields themselves are hidden from the field list. |
| `issuelinks` | links | `fields.issuelinks` | Each entry: link id, type id, `direction` (`outward` = this issue is the source), and the other issue's key. |
| *start date* | date | custom field found by name ("Start date", "Target start", "Planned start") or `JIRA_FIELD_START_DATE` | Reported as `wellKnown.startDate`. |
| *story points* | number | custom number field named "Story Points" or "Story point estimate", or `JIRA_FIELD_STORY_POINTS` | |
| *sprint* | sprint[] | custom type `com.pyxis.greenhopper.jira:gh-sprint` | Objects, or legacy strings parsed by `parseLegacySprint`. |
| *rank* | string | custom type `...:gh-lexo-rank` | Read-only; used for ordering. |
| *epic name* | string | custom type `...:gh-epic-label` (DC) | Filled from the summary when the app creates an epic on DC. |

Other custom fields, by Jira schema type:

| Jira custom field type | App kind | Editable |
| --- | --- | --- |
| Text (single line), URL | string | yes |
| Text (multi-line) | text | yes |
| Number | number | yes |
| Date picker | date | yes |
| Date time picker | datetime | no |
| Select list, radio buttons | option | yes |
| Checkboxes, multi-select | option[] | yes |
| Cascading select | option, shown as "Parent - Child" | no |
| User picker (single / multi) | user / user[] | yes |
| Version picker (single / multi) | version / version[] | yes |
| Labels | label[] | yes |
| Anything else (Team, Tempo, Assets objects, ...) | not included | |

Choices for select fields are not available from one global endpoint, so the adapter reads `GET /issue/{key}/editmeta` for a few recent issues in up to five projects and collects the allowed values. A select field that appears on no sampled edit screen shows values but offers no choices when editing. If that matters, extend `loadOptions` in `restJira.ts` (Cloud has field-context option endpoints; they require administrator permission, which is why they are not used).

## 6. How edits are sent to Jira

The web app sends edits in one flat form: field id → value, where values are ids, never display names. `toJiraFields` in `normalize.ts` converts that into what Jira's edit and create calls expect (`PUT /issue/{key}`, `POST /issue`) [C2] [D1].

| Field kind | The app sends | Jira receives (Cloud) | Jira receives (Data Center) | To clear |
| --- | --- | --- | --- | --- |
| string | `"text"` | `"text"` | same | `null` |
| text | `"plain text"` | ADF document built by `textToAdf` (paragraphs and line breaks only) | the string | `null` |
| number | `5` | `5` | same | `null` |
| date | `"2026-03-01"` | `"2026-03-01"` | same | `null` |
| duration (estimates) | seconds | `timetracking: { originalEstimate: "90m" }` / `{ remainingEstimate: "90m" }` | same | `"0m"` (Jira has no "no estimate" on edit) |
| user | user id | `{ accountId }` | `{ name }` | `null` |
| user[] | ids | array of the above | same | `[]` |
| option, priority | option id | `{ id }` | same | `null` |
| option[] | ids | `[{ id }, ...]` | same | `[]` |
| version[], component[] | ids | `[{ id }, ...]` | same | `[]` |
| label[] | strings | `["a", "b"]` | same | `[]` |
| sprint | sprint ids (the last one is used) | the numeric sprint id [C6] | same | `null` |
| parent | parent's key | `parent: { key }`, at every level | sub-task on create: `parent: { key }`. Issue in an epic: Epic Link field = the epic's key. Epic or higher: Parent Link field = the parent's key | `null` (not for sub-tasks) |
| status | not a field edit | `POST /issue/{key}/transitions` with a transition id from the issue's own list | same | |
| links | not a field edit | `POST /issueLink`, `DELETE /issueLink/{id}` [C5] | same | |
| comment | text | ADF | string | |

Things to know:

- **Whole-list writes.** Array fields are sent complete. Two people editing labels on the same issue at the same moment: the last write wins.
- **Cloud rich text.** Reading flattens ADF to text; writing produces plain paragraphs. Editing a description from the app removes its formatting, mentions and attachments-in-text. If that is unacceptable, make `description` read-only: set `editable: false` for it in `SYSTEM_FIELDS` (`normalize.ts`).
- **Sprints.** Jira accepts one sprint id and decides the rest; an issue cannot be put into a closed sprint.
- **Sub-tasks on Data Center** cannot be moved to another parent through the REST API. The adapter refuses with an explanation instead of failing obscurely.
- **Hierarchy above epics** is mapped: section 14. On Data Center it goes through Advanced Roadmaps' Parent Link field, whose REST behaviour Atlassian does not document, so treat it as the least certain write in the adapter.
- **Screens.** Jira rejects a write to a field that is not on the issue's edit (or create) screen, with an error such as *"Field 'customfield_10015' cannot be set. It is not on the appropriate screen, or unknown."* The app shows that message. The fix is in Jira (add the field to the screen), not in code.
- **Read after write.** After each write the adapter fetches the issue again and returns Jira's version, so the app shows what Jira actually stored.

## 7. JQL: the demo engine versus real Jira

In demo mode JQL is evaluated by a small engine inside the app (`src/server/jira/mock/jql/`). With a real Jira, JQL is passed to Jira untouched, so everything Jira supports works, and the demo engine is not involved at all. The differences matter only when a query was written and tried in demo mode first.

| Topic | Demo engine | Real Jira |
| --- | --- | --- |
| Functions | `now()`, `currentUser()`, `membersOf()`, `openSprints()`, `closedSprints()`, `futureSprints()`, `releasedVersions()`, `unreleasedVersions()`, `latestReleasedVersion()`, `earliestUnreleasedVersion()`, `linkedIssues()`, `subTaskIssueTypes()`, `standardIssueTypes()` | All of Jira's, including `startOfDay()`, `endOfWeek()`, `issueHistory()`, `updatedBy()` and app-provided ones. |
| History operators | `WAS`, `CHANGED` are rejected | Supported. |
| Text search `~` | Simple case-insensitive containment | Jira's text index: word stemming, no leading wildcards, different phrase rules. |
| Custom fields | By name or `cf[id]` | Same, but a name shared by two fields is ambiguous; prefer `cf[12345]`. |
| Field availability | Every field is searchable | A field not used in the project, or hidden from the user, gives an error. |
| Unknown values | A status or user that does not exist matches nothing | An error (HTTP 400), e.g. *"The value 'Dnoe' does not exist for the field 'status'."* |
| `parent` | Works for epics and sub-tasks | Cloud: works for both. Data Center: `parent` is for sub-tasks only; children of an epic are `"Epic Link" = KEY`, and children of an initiative are `"Parent Link" = KEY`. |
| Result limits | None | Cloud pages of 100; the Data Center page size is capped by the administrator (`jira.search.views.default.max`, default 1000). |
| Freshness | Immediate | Cloud search is eventually consistent: an issue changed a moment ago can be missing from a search for a few seconds. |

JQL the app itself builds, all of which is standard: `project = "KEY"`, `issuetype not in subTaskIssueTypes()`, `parent in (...)`, `cf[NNN] in (...)` (Epic Link and Parent Link, Data Center), `issuetype in ("Epic", "Initiative")` with your type names (roadmaps that stop at a level), `key in (...)`, and `(<your JQL>) AND ...` wrappers that keep `ORDER BY` at the end. "Issues from a board" uses the board's saved filter query as Jira returns it.

Structure filters ask "which of these rows match this JQL?" (`matchKeys`). The adapter answers by running `(<JQL>) AND key in (<up to 200 keys>)` per chunk. Jira rejects `key in (...)` when one of the keys no longer exists; the adapter then drops the missing keys and retries.

S-JQL, the structure query language (`child of`, `descendant of`, `root`, ...), is evaluated by the app on the structure itself and behaves identically in both modes.

## 8. Gantt dependencies and link types

A dependency in the Gantt is stored as a Jira issue link when a link type is mapped to its kind, and in the app's own data otherwise.

- **Default mapping.** Only finish-to-start is mapped, to the link type named "Blocks" if the instance has one (`src/shared/defaults.ts`): *A blocks B* means B starts after A finishes. A is the link's source.
- **Direction.** Jira's `POST /issueLink` names the two ends `inwardIssue` and `outwardIssue` [C5]. The adapter sends the source as `inwardIssue`, so that reading the source afterwards lists the target under `outwardIssue` ("A blocks B" on A's page). The contract suite's link tests verify this on your instance. If arrows come out reversed, swap the two properties in `createLink` in `restJira.ts`; it is one line.
- **Start-to-start, finish-to-finish, start-to-finish.** Jira has no built-in link types for these.
  - *If a Jira administrator can add link types:* create three (for example "Gantt Start-to-Start" with outward "starts together with" / inward "starts together with", and likewise for finish-to-finish and start-to-finish). They then appear in the app's link type list (`GET /issueLinkType`), and each structure's Gantt settings can map SS, FF and SF to them (`gantt.linkTypes`). Dependencies of those kinds are then visible in Jira and shared with other tools.
  - *If not:* do nothing. Unmapped kinds are saved with the structure in the app's data. They work fully in the Gantt but are not visible in Jira and exist only in that structure.
- **Lag and "as soon as possible"** cannot be held by a Jira link, so they are always stored by the app, keyed to the link.
- **Other link types** ("relates to", "duplicates") can be drawn as informational, non-scheduling arrows per structure (`gantt.softLinkTypes`).
- **If issue linking is switched off** in Jira, `GET /issueLinkType` returns nothing, and every dependency is stored by the app.
- **Permission.** Creating and deleting links needs the Link Issues permission in both issues' projects.

## 9. Rate limits, caching and performance

**What Jira does.** Cloud answers `429 Too Many Requests` with a `Retry-After` header when a per-second burst limit or an hourly quota is exceeded [C9]. Data Center has optional per-user rate limiting configured by its administrators, also answering 429 with `retry-after` [D4].

**What the adapter does** (`request` in `restJira.ts`):

- At most `JIRA_MAX_CONCURRENT` requests at once (default 6).
- On 429: waits at least as long as `Retry-After` says, doubling from one second on each repeat, up to three retries. If Jira asks for more than 30 seconds (an exhausted hourly quota), it stops and reports that instead of retrying.
- 502, 503 and 504 are retried for reads only. A write that failed on Jira's side is never repeated automatically, since it may have been applied.
- A request that gets no answer within `JIRA_TIMEOUT_MS` (default 30 s) fails with a readable error.

**Caches.**

| What | Lifetime | Setting |
| --- | --- | --- |
| A generated structure (the result of all its queries), per structure and person | 15 s with a real Jira, 0 in demo mode | `LACE_FOREST_CACHE_MS` |
| Fields, issue types, statuses, priorities, link types, projects, boards, sprints, select options | 10 min, per credential | `metaTtlMs` option of `RestJira` (not an environment variable) |

Any change made through the app discards the cached structures immediately. Changes made in Jira itself appear after the cache lifetime. The web page polls the open structure, so `LACE_FOREST_CACHE_MS` is, in effect, how often an open structure re-queries Jira. Raise it (30000 to 60000) for big structures or strict rate limits; lower it if people need to see each other's Jira edits sooner. New custom fields or statuses appear after ten minutes or a restart.

**Keeping it fast.**

- Set `JIRA_CUSTOM_FIELDS`. Without it every supported custom field is requested with every issue; on instances with hundreds of fields this dominates response time.
- Set `JIRA_PROJECTS`. It also limits how many boards and sprints are loaded (each board costs two extra requests for its filter; at most 100 boards are read).
- Keep structure queries bounded. An insert query returns at most 1000 issues by default. A structure of 5000 issues costs 50 search pages on Cloud each time it regenerates.
- Extending by children costs one search per 100 parents per level; extending by links costs one fetch per 100 linked issues.
- In service mode with `LACE_USER_HEADER`, structures are cached per person even though everyone sees the same data. If load matters, that cache key could be made shared for service mode (in `src/server/services/structures.ts`).
- Cloud search does not return a total. "More exist" is reported from the page token, and counts in the app are of loaded issues.

## 10. Security

**Two permission systems, with different jobs.**

- *The app's own permissions* decide who may view, edit or control each **structure** (its rows, generators, views, Gantt settings): the owner, people and groups it is shared with, and `LACE_ADMINS`. Groups are Jira groups, read from the signed-in user.
- *Jira's permissions* decide who may see and change **issues**. The app does not reimplement them.

Sharing a structure never grants access to issues. A structure's rows are generated for each person with their own credential, so in per-user mode two people looking at the same structure can see different rows.

**The `/api/jira/*` endpoints.** The server exposes general-purpose endpoints the web app uses: search by any JQL, fetch any issue, create / edit / transition / comment / link (`src/server/app.ts`, "Jira passthrough"). They do not check structure permissions; they rely on the `JiraClient` to refuse what the caller may not do.

- In **per-user mode** that is sufficient: every call carries the caller's own token, and Jira refuses what they may not do.
- In **service-account mode** Jira checks only the service account, so the restriction must come from the app. Already built in, and to be switched on:
  1. `JIRA_PROJECTS`: enforced inside `RestJira` for every method (searches are AND-ed with `project in (...)`; out-of-scope keys, projects and links are refused with 404 before Jira is called).
  2. `LACE_JIRA_WRITE_GROUPS` or `LACE_JIRA_READONLY=1`: enforced by a wrapper around the client (`src/server/jira/rest/readOnly.ts`) that covers all six writing methods, so no route can bypass it.
  3. A trusted `LACE_USER_HEADER` from the proxy, so there is a person to check.
- If finer control is needed in service mode (for example per-project viewers), add it in the same place: a wrapper like `guardWrites` in `readOnly.ts` that also intercepts the reading methods and checks `ctx.user` against a rule (a group per project, or Jira's "find users with permissions" endpoint, listed under User search in the REST reference [C3]). Do not add checks route by route in `app.ts`; a wrapper around `JiraClient` cannot be bypassed by a new route.

**Other points.**

- Secrets (`JIRA_TOKEN`, `LACE_SESSION_SECRET`, people's tokens) are read from the environment or the sign-in form only, are never logged, and are never sent to the browser. `npm run jira:check` prints no credential.
- The session cookie is `HttpOnly`, `SameSite=Lax`, `Secure`. State-changing API calls are JSON requests, which browsers do not send cross-site with cookies under `SameSite=Lax`. If the app is put behind single sign-on that uses its own cookies, also have the proxy reject cross-origin `POST`/`PATCH`/`PUT`/`DELETE` (check the `Origin` header).
- `JIRA_BASE_URL` must be `https://`; plain `http://` is accepted for localhost only.
- A redirect from Jira is treated as a rejected credential and is never followed, so a credential is not forwarded to a sign-in host.
- The `data/` folder contains structure definitions (names, JQL, manually added rows) and encrypted session tokens. It contains no issue content apart from the demo data set. Protect it like any internal document.
- The demo user switcher exists only with `LACE_JIRA=mock`. Never expose a demo-mode server beyond localhost.

## 11. Troubleshooting

Run `npm run jira:check` first; most of these appear there with a specific message.

| Symptom | Likely cause | What to do |
| --- | --- | --- |
| **401** from every call | Wrong or expired token. Cloud: `JIRA_EMAIL` is not the token owner's address, or an account password was used instead of an API token [C8]. Data Center: personal access tokens are disabled, or the instance is older than 8.14 [D3] | Create a new token. On Data Center without tokens, use basic auth (`JIRA_EMAIL` = username, `JIRA_TOKEN` = password) if policy allows. |
| "Jira answered with a redirect" | Single sign-on or a web application firewall intercepts REST calls and sends them to a sign-in page | Ask for the REST API path (`/rest/`) to be exempted for token authentication, or for the address that bypasses SSO. |
| **403** on reads, or a CAPTCHA message (Data Center) | Too many failed sign-ins locked the account behind a CAPTCHA; or the account lacks application access | Sign in once through the browser to clear the CAPTCHA; check the account's Jira application access. |
| **403** on a write | Missing project permission (Edit Issues, Schedule Issues for due date, Assign Issues, Link Issues, Transition Issues), or `LACE_JIRA_READONLY` / `LACE_JIRA_WRITE_GROUPS` refusing it (the message says which) | Grant the permission, or it is working as intended. |
| **404** for an issue that exists | Jira answers 404, not 403, for issues the caller may not see, so hidden and missing look the same. Or the issue is outside `JIRA_PROJECTS` | Check Browse Projects permission and issue security level for that account; check `JIRA_PROJECTS`. |
| A structure shows fewer issues for one person | Same cause: they cannot see those issues in Jira | Expected in per-user mode. |
| **400** on a JQL filter | Real Jira validates field names and values; see section 7. Common: a field name shared by two custom fields, a status name that does not exist, `parent =` used for epic children on Data Center | The app shows Jira's message. Use `cf[id]` for custom fields. |
| **400** "Field ... cannot be set. It is not on the appropriate screen, or unknown." | The field is not on the edit (or create) screen for that project and issue type | Add the field to the screen in Jira. |
| **400** on create: "... is required" | The project's create screen has required fields the app does not send | Give them defaults in Jira, or extend `createIssue` in `restJira.ts` to send them. |
| Epics show no children (Data Center) | The Epic Link field was not detected, or epics use another type name | Check the "Issue hierarchy" and field lines of `jira:check`; set `JIRA_FIELD_EPIC_LINK` and `JIRA_EPIC_TYPES`. |
| Initiatives show no epics | Data Center: `JIRA_HIERARCHY_TYPES` is not set, or the Parent Link field was not found. Cloud: the type's level is reported wrongly. Either: the levels are joined by issue links, not by Jira's hierarchy | Section 14. |
| Epics show no children (Cloud) | Team-managed and company-managed projects both use `parent`, so this is unusual; old data may still rely on the legacy Epic Link field | Verify with JQL `parent = EPIC-1` in Jira itself. |
| Sprint column empty, or shows text like `com.atlassian.greenhopper...` | The sprint field was not detected, or uses a string format `parseLegacySprint` does not cover | Set `JIRA_FIELD_SPRINT`. Capture one raw value, add it to `normalize.test.ts`, fix the parser. |
| Setting a sprint fails | The sprint is closed, or the account lacks Schedule Issues / Manage Sprints | Jira's message says which. |
| No boards or sprints | Jira Software is not installed or licensed for the account, so `/rest/agile/1.0/board` answers 403 or 404 (the server log says so), or the account cannot read the boards' saved filters | Expected without Jira Software; the board insert and sprint pickers stay empty and everything else works. |
| Gantt has no bars | No start date field is mapped | Set `JIRA_FIELD_START_DATE`, or choose the start and end fields in the structure's Gantt settings. |
| Dependency arrows point the wrong way | Link direction is reversed for this instance | Section 8, "Direction". |
| Edits appear, then revert a few seconds later | Jira stored something different from what was sent (a workflow post-function or automation changed it back) | Look at the issue's history in Jira. |
| An issue edited in Jira is stale in the app | Structure cache | Wait `LACE_FOREST_CACHE_MS`, or lower it. |
| "Jira cannot be reached (UNABLE_TO_VERIFY_LEAF_SIGNATURE)", "(SELF_SIGNED_CERT_IN_CHAIN)" or similar | Jira's certificate is signed by a company CA that Node does not know | `LACE_JIRA_CA_FILE` or `NODE_EXTRA_CA_CERTS` with the CA's PEM file. Do not disable verification. |
| "Jira cannot be reached (ENOTFOUND)" / "(ECONNREFUSED)" / "did not answer within 30 seconds" | DNS, firewall, VPN, or a required outbound proxy | Section 4, "Outbound proxy". Test with `curl -v "$JIRA_BASE_URL/rest/api/2/serverInfo"` from the same host. |
| Frequent "Jira is limiting requests" | Rate limits | Raise `LACE_FOREST_CACHE_MS`, lower `JIRA_MAX_CONCURRENT`, set `JIRA_CUSTOM_FIELDS`, bound the structure's queries; on Data Center ask for an allowance for the account [D4]. |
| HTTP 410 or 404 from the search endpoint on Cloud | Atlassian replaced `/rest/api/3/search` with `/rest/api/3/search/jql` [C1]; the adapter uses the new one. A further change would show up here | Check the Cloud changelog and update `runSearch` in `restJira.ts`. |
| The sign-in page loops (per-user mode) | The cookie is `Secure` but the app is served over plain HTTP, or the proxy strips `Set-Cookie` | Serve over HTTPS. |

## 12. Atlassian references

Jira Cloud:

- [C1] Issue search (`POST /rest/api/3/search/jql`, paging by `nextPageToken`): https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-search/
- [C2] Issues (get, create, edit, transitions, `bulkfetch`, `editmeta`): https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/
- [C3] User search and "find users with permissions": https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-user-search/ ; current user: https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-myself/
- [C4] JQL parsing and validation: https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-jql/
- [C5] Issue links: https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-links/
- [C6] Jira Software REST (boards, sprints; input formats for the sprint and epic fields): https://developer.atlassian.com/cloud/jira/software/rest/intro/ and https://developer.atlassian.com/cloud/jira/software/rest/api-group-board/
- [C7] Sprint field format change (strings to objects): https://developer.atlassian.com/cloud/jira/platform/deprecation-notice-tostring-representation-of-sprints-in-get-issue-response/
- [C8] Basic auth with e-mail and API token: https://developer.atlassian.com/cloud/jira/platform/basic-auth-for-rest-apis/
- [C9] Rate limiting: https://developer.atlassian.com/cloud/jira/platform/rate-limiting/ and https://developer.atlassian.com/cloud/jira/platform/build-an-app-that-respects-rate-limits/

Jira Data Center / Server:

- [D1] REST API reference (9.13; replace the version with yours, or use `latest`): https://docs.atlassian.com/software/jira/docs/api/REST/9.13.0/
- [D2] REST API reference, newer format: https://developer.atlassian.com/server/jira/platform/rest/v11003/
- [D3] Personal access tokens (Jira 8.14+; `Authorization: Bearer <token>`): https://confluence.atlassian.com/enterprise/using-personal-access-tokens-1026032365.html
- [D4] Rate limiting on Data Center (429, `retry-after`, `X-RateLimit-*`): https://confluence.atlassian.com/adminjiraserver/adjusting-your-code-for-rate-limiting-987143384.html

When the code and these pages disagree, the pages are right for the version they describe. Check the page for your own Jira version before changing the adapter.

## 13. Notes from the app side

What the rest of the app assumes, for whoever connects Jira.

**Where things are in the UI.** Menu names used in this guide:

| Thing | Where |
| --- | --- |
| Create a structure from projects | Home page, **New structure**: pick *Gantt chart* or *Epics and their issues*, tick the projects |
| Gantt settings (date fields, link-type mapping, working days) | Open a structure, **Chart** on, then the gear beside the zoom controls, **Gantt settings**. Needs Full control of the structure |
| Mapping SS / FF / SF to Jira link types (`gantt.linkTypes`), and link types drawn for information only (`gantt.softLinkTypes`) | Gantt settings, under "Dependencies and Jira links" |
| Automation rules | **Automation** in the toolbar shows them as rows; double-click one to edit, or **Add**, **Automation rule** |
| Sharing | The "..." menu at the right of the toolbar, **Structure settings and sharing** |
| Sign out (per-user sign-in only) | The name in the top right corner |

**Sessions.** With `LACE_AUTH=user` the server reports the sign-in page in `GET /api/session` (`signInPath`). The web app then shows **Sign out** under the person's name, and when any API call answers 401 it sends the browser to the sign-in page and returns to the same structure afterwards. With a shared service account or the sample data there is nothing to sign out of and the menu is not shown.

**No sample-data assumptions.** The web app does not refer to the sample users, projects or field ids. It takes people from `searchUsers`, projects, fields, link types and statuses from `getMeta`, and the two Gantt date fields from each structure's Gantt settings, which default to the well-known start date and due date fields `getMeta` reports. The "Sample data" label and the user switcher appear only when the server says `session.mock`.

**What the app calls.** Every `JiraClient` method the services and routes use is exercised by `src/server/jira/contract.ts`. If you add a method or rely on a new ordering or limit, add the case there first.

**Things the app does that depend on the adapter being right:**

- *Dropping an issue onto another issue* where a child-issues rule is active (an epic onto an initiative, a loose story onto an epic) calls `updateIssue` with the parent, as moving between parents does. *Dragging it out to the top level* clears the parent, after `matchKeys` has confirmed that an insert rule keeps the issue in the structure. *"New ... inside"* in the row menu creates an issue with the parent set.
- *Moving a row under a different epic or parent* calls `updateIssue` with the parent. *Moving a row into another group* writes the grouped field (assignee, status through a transition, sprint and so on). Both are refused with Jira's own message when Jira refuses them.
- *Dragging a bar* writes both date fields for every task that moved, in one `POST /api/jira/bulk-update` request, which the server turns into one `updateIssue` per issue. A long dependency chain can mean dozens of writes; watch for rate limiting there first.
- *Drawing a dependency* calls `createLink` with the mapped link type, the earlier task as the source. If arrows come out backwards on your instance, see section 8, "Direction".
- *Status cells* list `transitions` from `getIssueDetail` and call `transitionIssue`; a workflow that needs a screen (a required resolution or comment) will fail with Jira's message, because the app does not show transition screens.
- *The forest is cached per person* for `LACE_FOREST_CACHE_MS` and dropped after any write made through the app. The browser asks again every 8 seconds while the tab is visible.

**Features and gaps.** `docs/FEATURE_PARITY.md` lists what is built and what is not, so that a missing behaviour is not mistaken for an adapter fault. `docs/ARCHITECTURE.md` shows where each part of the code lives.

**Notes for this instance.** *(Add here what differed on your Jira: field ids, link types, anything changed in the adapter and why.)*

## 14. Levels above epics: initiatives, themes

The app shows any number of levels above epics, and treats them like every other level: they nest, roll up, appear on the Gantt chart, and can be rearranged by dragging. The sample data has two (Initiative, Theme) in a project of their own, which is how to see the intended behaviour before connecting anything.

What needs doing depends on how your Jira stores those levels. **Find out first**; do not guess from the issue type names.

| How your Jira does it | How to tell | What to do |
| --- | --- | --- |
| Jira Cloud's own hierarchy (levels above epic need the Premium or Enterprise plan [H2]) | The epic's **Parent** field holds the initiative | Nothing. Cloud uses `parent` at every level [H1] and reports each type's level. If `jira:check` still says "above epics: none found", set `JIRA_HIERARCHY_TYPES` |
| Data Center with Advanced Roadmaps (bundled with Jira Software Data Center) | The epic has a **Parent Link** field holding the initiative | Set `JIRA_HIERARCHY_TYPES`, for example `Initiative=2,Theme=3`, to match the hierarchy configured in Advanced Roadmaps. Data Center does not report levels through its REST API |
| Initiatives are ordinary issues joined to epics by an issue link ("is parent of", "implements", ...) | The epic's page shows the initiative under **Issue links** | No settings, and leave `JIRA_HIERARCHY_TYPES` unset. In each structure add **Add**, **Automation rule**, **Linked issues** with that link type and direction. Dragging an epic to another initiative then moves the link |
| No issues above epics at all | | Nothing to connect. Use folders in a structure, or a **Group by a field** rule on whatever field marks the theme (a select field, a component, a label) |

### Settings

```
JIRA_HIERARCHY_TYPES=Initiative=2,Theme=3     # issue type name = level; an epic is 1
JIRA_FIELD_PARENT_LINK=customfield_10100      # Data Center, only if the field is not found by itself
```

`npm run jira:check` prints the result on its "Issue hierarchy" line: `above epics: Initiative (level 2), Theme (level 3)`.

On Data Center the Parent Link field is read, searched and written **only when `JIRA_HIERARCHY_TYPES` names at least one type**. Without it the adapter asks Jira exactly what it asked before this feature existed.

### What the adapter does

| | Cloud | Data Center |
| --- | --- | --- |
| Read an epic's parent | `fields.parent` | the Parent Link field: a key as text, or an object holding one |
| Children of an initiative | `parent in (KEY, ...)` | `cf[<Parent Link id>] in (KEY, ...)`, in the same query as Epic Link and `parent` |
| Put an epic under an initiative | `parent: { key }` | Parent Link field = the initiative's key |
| Take it out | `parent: null` | Parent Link field = `null` |
| Which field to write | always `parent` | by the level of the issue being moved: sub-task `parent`, level 0 Epic Link, level 1 and up Parent Link |

The code is in `normalizeParent`, `toJiraFields` (`normalize.ts`) and `getChildren`, `updateIssue` (`restJira.ts`), with tests under "levels above epics" in `restJira.test.ts`.

### What is not verified

Like the rest of the adapter this has never run against a real Jira, and this part rests on weaker ground than the rest:

- **Data Center has no official REST documentation for the Parent Link field.** The mapping follows community reports. Old bug reports describe HTTP 500 when *changing or clearing* a Parent Link through REST on some versions [H3] [H4]; setting one on an issue that had none was reported to work. If your version does this, the app shows Jira's error and nothing is lost; the move can be made in Jira.
- **The shape of the Parent Link value when read** is handled three ways (plain key, `{ key }`, `{ data: { key } }`). Capture a real one from `GET /rest/api/2/issue/<an epic with a parent>`, add it to `normalize.test.ts`, and adjust `normalizeParent` if it differs.
- **`cf[id] in (KEY, ...)`** is assumed to work for the Parent Link as it does for the Epic Link. If Jira rejects it, the whole children query fails, epics included: check this first if hierarchies come back empty after setting `JIRA_HIERARCHY_TYPES`.
- **Cloud's reported level** for types above epics was wrong (0) in developer reports from 2022 and 2023 [H5]. `JIRA_HIERARCHY_TYPES` overrides whatever Jira reports.
- **Jira allows a parent exactly one level up.** The app relies on Jira to refuse anything else and shows its message.

### Checking it

1. `npm run jira:check`: the "Issue hierarchy" line lists your levels.
2. `npm run test:jira` with a sandbox project: *"places an epic under an issue one level above it, and takes it out again"* runs when a level-2 type exists and the sandbox project allows it, and is skipped otherwise. A skip here is not a pass.
3. In the app: **New structure**, tick the project that holds the initiatives together with a delivery project, **Show down to** Epic. Initiatives should sit above their epics. Then, in the sandbox only, drag an epic to another initiative and confirm the change in Jira.

### References

- [H1] The `parent` field replaces Epic Link and Parent Link in Jira Cloud's REST API: https://community.developer.atlassian.com/t/deprecation-of-the-epic-link-parent-link-and-other-related-fields-in-rest-apis-and-webhooks/54048
- [H2] The Parent field for types above epic needs Premium or Enterprise: https://support.atlassian.com/jira/kb/parent-field-is-not-showing-on-a-few-issue-types/
- [H3] "500 Error setting Parent Link using JIRA REST API issue endpoint": https://jira.atlassian.com/browse/JPOSERVER-2441
- [H4] "Updating Parent Link via REST API fails": https://jira.atlassian.com/browse/JRASERVER-65921
- [H5] "hierarchyLevel still does not yet reflect hierarchies above Epic": https://community.developer.atlassian.com/t/hierarchylevel-still-does-not-yet-reflect-hierarchies-above-epic/67568
