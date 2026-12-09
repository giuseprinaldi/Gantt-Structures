# Working on this project

Instructions for an AI agent (or a person) picking this project up to connect it to a company Jira. The full guide is `docs/JIRA_INTEGRATION.md`; this file is the short version and the order of work.

## What this is

A web app that gives a team two things on top of their Jira data, without installing anything in Jira:

- **Structures**: issues arranged in a hierarchy of any depth (by epic, sub-task, link, grouping, or by hand), with columns, totals, filters and saved views.
- **A Gantt chart** over any structure: bars from start and due dates, dependencies, scheduling, baselines.

It talks to Jira only through Jira's REST API. Out of the box it runs on built-in demo data and needs no Jira at all. Your job is to connect it to the real one.

## Run and test

Node 22 or later.

```
npm install
npm run dev          # server on http://127.0.0.1:4400 plus the web dev server; demo data
npm test             # all unit tests; no network, no Jira
npm run typecheck
npm run build && npm start     # production build, one process
npm run reset-data   # delete locally stored structures and demo data (stop the server first)
```

Settings are environment variables, or a `.env` file in the project root. `.env.example` documents every one.

## The two seams

All Jira-specific code sits behind two interfaces. Learn these before changing anything.

| Seam | Interface | Demo implementation | Real implementation |
| --- | --- | --- | --- |
| Jira data | `JiraClient` in `src/server/jira/client.ts` | `src/server/jira/mock/mockJira.ts` | `src/server/jira/rest/restJira.ts` (+ `normalize.ts`) |
| Who is asking | `AuthProvider` in `src/server/auth.ts` | `MockAuthProvider` | `ServiceAccountAuth`, `PerUserTokenAuth` in `src/server/jira/rest/auth.ts` |

`src/server/index.ts` chooses between them from `LACE_JIRA` (`mock` or `rest`) and `LACE_AUTH` (`service` or `user`); `src/server/config.ts` reads the settings.

`src/server/jira/contract.ts` is a test suite that defines what any `JiraClient` must do. It runs against the demo adapter in `npm test`, and against a real Jira with `npm run test:jira`.

## The rule

**Connecting Jira should require changes only in `src/server/jira/rest/`, `src/server/config.ts` and `src/server/index.ts`.**

The rest of the app (`src/web/`, `src/shared/`, `src/server/services/`, `src/server/app.ts`) works on the app's own normalized data and does not know which Jira is behind it. If something there seems to need a change to make real Jira work, stop: the adapter is almost certainly returning a shape that differs from the contract. Fix the adapter, and add the case to the contract suite or to `normalize.test.ts`.

## State of the real adapter: untested against a live Jira

`RestJira` was written from Atlassian's public REST documentation and is covered by tests that use recorded response shapes and a stubbed network (`src/server/jira/rest/*.test.ts`). **It has never talked to a real Jira.** Treat it as a careful first draft. The checklist below exists to find its mistakes in a safe order.

## Checklist, in order

Do not skip ahead; each step's command must pass before the next. Details for every step are in `docs/JIRA_INTEGRATION.md`, section 2.

1. **Get it running on demo data.** `npm install && npm test && npm run dev`. All tests pass; the app opens with sample structures.
2. **Find out what you are connecting to.** Cloud or Data Center, and which version (`docs/JIRA_INTEGRATION.md`, section 1). Get a token for an account that can read one real project. Ask the user how people should sign in (step 8); you can proceed with a single token meanwhile.
3. **Create `.env`** from `.env.example`: `JIRA_BASE_URL`, `JIRA_FLAVOR`, `JIRA_TOKEN` (and `JIRA_EMAIL` on Cloud), `JIRA_PROJECTS`. Never commit it, never print the token.
4. **Probe.** `npm run jira:check`. Read-only. Fix every `FAIL`; act on every `WARN` (field overrides such as `JIRA_FIELD_START_DATE`, `JIRA_EPIC_TYPES`, `JIRA_CUSTOM_FIELDS`). If the team uses initiatives or other levels above epics, find out how their Jira stores them and follow section 14 of the guide (`JIRA_HIERARCHY_TYPES`).
5. **Read-only contract tests.** `npm run test:jira` with `LACE_JIRA_TEST_PROJECT` unset. For each failure: capture the raw Jira JSON, add a fixture and a failing unit test, fix `normalize.ts` or `restJira.ts`, rerun `npm test`, rerun `npm run test:jira`.
6. **The app, read-only, on real data.** `LACE_JIRA=rest` and `LACE_JIRA_READONLY=1`, then `npm run dev`. Walk through the manual checklist in the guide (Phase 3). Nothing in Jira can be changed in this mode.
7. **Writes, in a sandbox project only.** Ask the user for a project nobody works in. `LACE_JIRA_TEST_PROJECT=<key>` then `npm run test:jira`. It creates issues labelled `lace-contract-test` and leaves them. When it passes, remove `LACE_JIRA_READONLY` and try edits in the app against the sandbox.
8. **Decide sign-in with the user** (guide, section 3). Per-user tokens (`LACE_AUTH=user`) keep Jira's permissions and attribution. A shared service account (`LACE_AUTH=service`) is acceptable only under the conditions listed there, and needs `JIRA_PROJECTS` plus either `LACE_JIRA_READONLY=1` or `LACE_USER_HEADER` with `LACE_JIRA_WRITE_GROUPS`. This is the user's decision; present the trade-off, do not pick silently.
9. **Deploy** (guide, section 4): `npm run build && npm start` behind an HTTPS reverse proxy, with `LACE_DATA_DIR` on backed-up storage.
10. **Leave notes.** Record in `docs/JIRA_INTEGRATION.md` what differed on this instance (field ids, link types, anything you had to change in the adapter and why).

## Ground rules

- **Never write to a real project before step 7 has passed in a sandbox.** Keep `LACE_JIRA_READONLY=1` until then.
- **Never disable TLS verification.** For a company certificate authority use `LACE_JIRA_CA_FILE` or `NODE_EXTRA_CA_CERTS`.
- **Secrets stay in the environment.** Not in code, not in tests, not in fixtures, not in logs, not in commit messages. Scrub names, e-mails and issue text from any Jira response you save as a fixture.
- **Look things up.** Jira's REST API differs between Cloud and Data Center and between versions. The guide's section 12 lists the Atlassian reference pages; check the one for the actual version before changing the adapter.
- **No new dependencies are needed** for the Jira work: the adapter uses Node's built-in `fetch`.
- **Keep the demo working.** `npm test` and `LACE_JIRA=mock` must still pass after every change; they are how the rest of the app is tested.

## Where things are

```
src/shared/            types and logic shared by server and web (types.ts is the data model)
src/server/app.ts      HTTP routes
src/server/services/   structures, generation, views (Jira-agnostic)
src/server/store/      JSON file storage for app-owned data
src/server/jira/       client.ts (interface), contract.ts (suite), mock/, rest/
src/web/               the React app
scripts/               dev runner, jira-check, jira-test, reset-data
docs/JIRA_INTEGRATION.md   the full Jira guide
docs/FEATURE_PARITY.md     what the app does and does not do (check before calling something a bug)
docs/ARCHITECTURE.md       how the code is laid out
docs/PLAN.md               background: the products this is modelled on, what was built, what is left
```
