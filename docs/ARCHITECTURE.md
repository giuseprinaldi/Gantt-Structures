# Architecture

How the code is laid out and how a change travels through it. For what the app does, see `docs/FEATURE_PARITY.md`; for connecting Jira, `docs/JIRA_INTEGRATION.md`.

## Three parts

```
src/shared/   data model and pure logic, used by both sides, no I/O
src/server/   HTTP API, structures, storage, the Jira adapters
src/web/      the React app
```

One Node process serves the API under `/api` and, in production, the built web app. In development Vite serves the web app and forwards `/api` to the server.

## The data model (`src/shared/types.ts`)

- **Issue**: a Jira issue in the app's own normalized shape: `key`, `fields` (by Jira field id), links. Both Jira adapters produce exactly this.
- **Issue type level**: every issue type carries a level: -1 sub-task, 0 story or task, 1 epic, 2 and up whatever sits above epics. An issue's `parent` field names the issue one level up, however Jira stores that relation. The app's hierarchy logic uses only these two things, so it works for any number of levels.
- **StructureDoc**: what the app stores for a structure: the hand-placed rows, the items they point to (folders, local tasks, automation rules), sharing rules, quick filters and the Gantt settings.
- **Forest**: the generated tree the browser shows: an ordered list of rows, each with a depth and an item id.
- **Item ids** say what a row is: `issue/PLAT-12`, `folder/f3`, `task/t7`, `generator/g2`, `group/<rule>/<value>`.
- **ViewDoc**: a named list of columns.

`src/shared/api.ts` holds the request and response shapes of the HTTP API.

## From a structure to the screen

1. **Server: generate** (`src/server/services/generate.ts`). Starts from the hand-placed rows and runs the automation rules in fixed order: insert, extend, filter, group, sort. Each rule works on the scope it sits in (the whole structure, or under one row). The result is a forest plus every issue it mentions.
2. **Browser: transform** (`src/web/derive.ts`, `forestStage`). Applies the person's own filters, grouping, sorting and search to the forest. Nothing is stored.
3. **Browser: compute** (`valueStage`). Builds the Gantt model, then the cell values of every visible column, then roll-ups and progress.
4. **Browser: draw**. `structure/Grid.tsx` and `gantt/Timeline.tsx` draw only the rows in view and share one vertical scroll position.

The browser polls the forest every few seconds; an unchanged forest costs one small request.

## Shared logic (`src/shared/`)

| Folder | What it does |
| --- | --- |
| `forest/` | Tree indexing and the operations on a forest: filter, group, sort, move |
| `sjql/` | Queries about position in the tree ("child of ...") |
| `expr/` | The formula language: parser, evaluator, functions |
| `columns/` | Turns a column definition into cell values, including roll-ups and progress |
| `gantt/` | Working calendar, the scheduler, critical path, and the model the chart is drawn from |
| `dates.ts`, `values.ts` | Dates as ISO strings and day numbers; formatting and comparing field values |

Everything here is a pure function with tests beside it.

### Scheduling

`gantt/model.ts` turns a forest into tasks and dependencies. `gantt/schedule.ts` takes that plus an edit ("move this task to the 14th") and returns every date that changes as a result: the task, tasks that depend on it, and parents that follow their children. It never writes anything. The browser shows the result as a preview while dragging and writes it when the mouse is released.

Dates are whole days. A task's end is its last working day, inclusive.

## Server (`src/server/`)

| File | What it does |
| --- | --- |
| `index.ts`, `config.ts` | Start-up: reads settings, picks the Jira adapter and sign-in method |
| `app.ts` | Every HTTP route |
| `services/structures.ts` | Structures: create, share, generate, history, undo |
| `services/ops.ts` | The operations on a structure (add, move, remove rows; edit rules). Moving a generated row is translated into a Jira change here |
| `services/views.ts` | Saved views |
| `store/store.ts` | Storage: JSON files in the data folder, or memory in tests |
| `jira/client.ts` | **`JiraClient`**, the interface every Jira adapter implements |
| `jira/contract.ts` | The test suite that defines what a `JiraClient` must do |
| `jira/mock/` | The sample Jira, including a JQL engine |
| `jira/rest/` | The real adapter for Jira Cloud and Data Center, sign-in, and the connection check |
| `auth.ts` | **`AuthProvider`**, the interface that says who is calling |

### What is stored where

| Data | Where |
| --- | --- |
| Issues, links, comments, statuses | Jira |
| Start and finish dates of issues | Jira (two fields chosen in Gantt settings) |
| Dependencies mapped to a link type | Jira, as issue links |
| Structure rows, folders, local tasks, rules, sharing | The app's data folder |
| Scheduling mode, milestone flag, baseline, bar colour, lag, markers, unmapped dependencies, notes | The app's data folder |
| Views | The app's data folder |
| Collapsed rows, column widths, zoom, theme | The browser |

### Permissions

A structure's sharing rules decide who may view it, edit it, change its automation, or control it. They are enforced on the server for every structure route. What someone may do to an *issue* is decided by Jira: with per-user sign-in each request to Jira is made with that person's own credential.

## Web app (`src/web/`)

| File | What it does |
| --- | --- |
| `api.ts` | Every call to the server |
| `store.ts` | State: the open structure, selection, view, filters, undo log |
| `derive.ts` | Steps 2 and 3 above |
| `pages/Home.tsx` | The list of structures |
| `pages/StructurePage.tsx` | Toolbar, filter bar, and the grid, chart and side panel |
| `structure/` | Grid, cell editors, row actions, dialogs, side panels |
| `gantt/` | Timeline, schedule actions, workload, Gantt dialogs |
| `export/` | Excel, CSV, Microsoft Project and print output, built in the browser |
| `ui.tsx`, `styles.css` | Shared controls, icons and the whole stylesheet |

There is no routing library (the address is `#/` or `#/s/<id>`), no component library and no CSS framework.

## Tests

`npm test` runs everything in `src/**/*.test.ts` with no network. The server tests start the real HTTP app on the sample Jira. The web app has no component tests; its logic lives in `src/shared` and `src/web/export`, which do.
