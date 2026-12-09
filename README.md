# Lace

A web app that gives a team two things on top of its Jira data, without installing anything in Jira:

- **Structures**: issues arranged in a hierarchy of any depth, by initiative, epic, sub-task, link or grouping, or by hand, with editable columns, roll-up totals, formulas, filters and saved views.
- **Gantt charts**: any structure on a timeline, with dependencies, scheduling, baselines, critical path and workload. Dragging a bar writes the dates to Jira.

It is modelled on the Jira marketplace apps Structure and BigGantt, for teams that cannot install them. It talks to Jira only through Jira's REST API.

**Out of the box it runs on built-in sample data and needs no Jira.** Connecting a real Jira is a separate step: see [Connecting Jira](#connecting-jira).

## Run it

Needs Node 22 or later.

```
npm install
npm run dev
```

Open http://localhost:5173. Six sample structures are there to try, among them a company roadmap of themes, initiatives and epics; the name in the top right corner switches between sample users, which is how to try sharing and permissions.

| Command | What it does |
| --- | --- |
| `npm run dev` | Server on port 4400 and the web app on port 5173, both restarting on change |
| `npm test` | All tests; no network needed |
| `npm run typecheck` | TypeScript check |
| `npm run build` then `npm start` | Production build, served by one process on port 4400 |
| `npm run reset-data` | Deletes the locally stored structures and sample data (stop the server first) |
| `npm run jira:check` | Read-only check of a Jira connection |
| `npm run test:jira` | Runs the adapter's contract tests against a real Jira |

Settings are environment variables or a `.env` file; `.env.example` lists them all. The app keeps its own data (structures, views, Gantt settings) as JSON files in `data/`.

## Finding your way around the app

- **Add** puts issues, folders, tasks and automation rules into a structure. **Automation** shows the rules as rows; double-click one to change it.
- **Double-click a cell** to edit it. **Drag rows** to rearrange them; right-click for the rest. `Alt`+arrow keys move and indent.
- **Levels above epics** (initiatives, themes) nest like everything else. In **New structure**, tick the project that holds them and choose how far down to show; "Epic" gives a roadmap. Drag an epic onto another initiative to move it, or right-click an initiative for **New Epic inside**.
- The **view** button chooses the columns; **+** adds a column, including formula columns.
- The filter bar searches by text, JQL or position, and holds quick filters, grouping and sorting that affect only what you see.
- **Chart** shows the timeline. Drag a bar to move it, its ends to resize it, and from the dot at a bar's end to another bar to connect them. The gear beside the zoom controls has baselines, critical path, workload, markers and the Gantt settings.
- **Export** makes Excel, CSV and Microsoft Project files, or a printable page.

## Connecting Jira

The Jira adapter is written and unit-tested but **has not yet been run against a real Jira**. The work of connecting one, in a safe order (read-only first, writes only in a sandbox project), is described in:

- [`GEMINI.md`](GEMINI.md): the short version and the checklist, written for an AI agent or a person picking the project up.
- [`docs/JIRA_INTEGRATION.md`](docs/JIRA_INTEGRATION.md): the full guide.

## More

- [`docs/PLAN.md`](docs/PLAN.md): what the two products do, how this app reproduces them, what is done and what is left.
- [`docs/FEATURE_PARITY.md`](docs/FEATURE_PARITY.md): feature by feature, what is built and what is not.
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md): how the code is laid out.
