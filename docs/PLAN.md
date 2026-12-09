# Plan

Lace is a web app that gives a team the working parts of two Jira marketplace apps, **Structure** and **BigGantt**, without installing anything in Jira. It reads and writes Jira through Jira's REST API.

This file records what the two products do, how Lace reproduces them, what has been built and checked, and what is left. The last part, connecting a real Jira, is written up separately for whoever does it: start at `GEMINI.md`.

## Where things stand

| Stage | State |
| --- | --- |
| 1. Research the two products | Done |
| 2. Design: one hierarchy engine, two views | Done |
| 3. Build against a built-in sample Jira | Done; 490 automated tests pass, and the screens were exercised by hand in a browser |
| 4. Jira adapter and hand-off kit | Written and unit-tested; **never run against a real Jira** |
| 5. Connect the company Jira | Not started. This is the work described in `GEMINI.md` |
| 6. Features deliberately left out | Listed at the end, in rough order of value |

## 1. What the two products do

### Structure

Structure lets a team arrange Jira issues into a hierarchy of its own choosing, of any depth, and look at it as a spreadsheet.

- **A structure is a tree of rows.** A row is usually a Jira issue; it can also be a folder or a note that exists only in the structure. The same issue may appear in several places.
- **Automation** fills and arranges the tree and keeps it current. Rules come in five kinds and always run in this order:
  1. *Insert* issues (from JQL, from an agile board).
  2. *Extend* rows with their children (stories under epics, sub-tasks, linked issues).
  3. *Filter* rows out.
  4. *Group* rows under a value (assignee, status, sprint and so on).
  5. *Sort* siblings.
- **Manual arrangement.** Rows can also be placed by hand: drag and drop, indent and outdent, cut and paste. Where a rule put a row, moving it changes Jira instead (a new epic, a new assignee).
- **Columns.** Jira fields, edited in place; totals rolled up the tree (sum of story points, earliest date); a progress bar; **formula columns** in a spreadsheet-like language with aggregate functions over sub-rows; notes kept in the structure.
- **Views** are saved column sets. **Transformations** are filter, group and sort applied by one person on top of the stored structure without changing it; saved ones are *quick transformations*.
- **Search** by text, JQL or position in the tree (S-JQL: "children of issues in an open sprint").
- **Sharing** with four levels (view, edit, automate, control), history with undo, export to Excel, printing.

### BigGantt

BigGantt draws Jira issues as a Gantt chart and writes scheduling changes back to Jira.

- **Bars** come from two date fields on each issue. Dragging or resizing a bar writes the dates.
- **A work breakdown structure** beside the chart: a hierarchy with editable columns.
- **Dependencies** between tasks (finish-to-start, start-to-start, finish-to-finish, start-to-finish) with lag, drawn as arrows and stored as Jira issue links.
- **Scheduling modes** per task: *auto* (dependencies move it), *manual* (it stays where it is put, conflicts are flagged), *locked*. Parents either follow their children's dates or hold their own.
- **Milestones, markers** (dated vertical lines such as a code freeze), **baselines** (a snapshot of the plan to compare against), **critical path**.
- **A working calendar** (working days, holidays), a time scale from days to years, and a **resource panel** showing each person's load over time.
- **Export** to Microsoft Project and to images.

### What they share

Both are a hierarchy of issues with columns on the left. BigGantt adds a time axis on the right. That observation drives the design.

## 2. Design

**One hierarchy engine, two views.** A Gantt chart in Lace is a structure with the chart turned on. Everything Structure does (automation, grouping, formulas, views, sharing) is therefore available to a Gantt plan, and any structure can be planned on a timeline.

```
 Browser                         Server                              Jira
 ┌────────────────────────┐      ┌──────────────────────────────┐    ┌───────────────┐
 │ Grid   │ Gantt chart   │ HTTP │ Structures: rows, automation,│    │ REST API      │
 │ columns, formulas,     │◄────►│ permissions, history, views  │◄──►│ (Cloud or     │
 │ scheduling, exports    │ JSON │                              │    │  Data Center) │
 └────────────────────────┘      │ JiraClient ── MockJira       │    └───────────────┘
                                 │            └─ RestJira ──────┼──────────▲
                                 │ AuthProvider                 │
                                 │ JSON files (app's own data)  │
                                 └──────────────────────────────┘
```

Decisions that matter to whoever continues the work:

- **Jira stays the source of truth for issues.** Lace stores only what Jira has no place for: the structure's rows and rules, views, Gantt settings (modes, baselines, markers, lag) and notes. Dates, links, assignees and statuses are written to Jira.
- **Two seams.** All Jira access goes through `JiraClient`; identifying the caller goes through `AuthProvider`. The sample data set implements both, so the whole app runs and is tested with no Jira. Connecting a real one means working behind those two interfaces only.
- **Automation runs on the server**; a person's own filters, grouping and sorting run in the browser on the result. Formulas, roll-ups and scheduling are plain functions in `src/shared`, used by both sides and tested without a browser.
- **Few dependencies**, because the app has to pass workplace software controls: Fastify, React, Zustand and fflate at run time; Vite, TypeScript, Vitest, esbuild and tsx to build. No CDN, no web fonts, no database server; app data is JSON files in one folder.
- **Dependencies are Jira links** where a link type is mapped (by default "Blocks" is finish-to-start), so they are visible in Jira and survive without Lace. Unmapped types are kept in the structure.

`docs/ARCHITECTURE.md` describes the code layout.

## 3. What was built

`docs/FEATURE_PARITY.md` goes through both products feature by feature. In short:

**From Structure**
- Structures with issues, folders and local tasks; unlimited depth; the same issue in several places.
- Levels above epics (initiatives, themes, as many as Jira has): they nest, roll up and appear on the chart like any other level, and a roadmap can stop at epics or higher.
- Automation: insert by JQL or board; extend by epic, sub-task, any parent/child, or link type; filter by JQL, S-JQL, text or duplicates; group by any field; sort by field or formula. Rules can be paused, limited to levels, and nested inside a row.
- Moving a row placed by a rule updates Jira (parent, or the grouped field).
- Manual arrangement by drag and drop, keyboard, and cut, copy and paste.
- Columns: every Jira field with in-place editing; roll-ups (sum, min, max, average, count); progress by status, resolution, time spent or a field, weighted equally, by a field or by time; formula columns with 132 functions and 13 aggregates; notes, row count, links, row number.
- Views (five built in, personal and shared ones), column sorting, resizing and reordering.
- Transformations and quick filters; search by text, JQL and S-JQL.
- Sharing rules per person, group or everyone at four levels; archive; copy; favourites.
- History with undo and redo; Excel, CSV and print/PDF export.

**From BigGantt**
- Bars from any two date fields; move, resize, draw on an undated row.
- Four dependency types with lag and "as soon as possible"; draw by dragging between bars; stored as Jira links where mapped.
- Scheduling: auto, manual, locked; parents that follow children or hold their own dates; changes cascade through dependencies and the working calendar; conflicts and cycles are reported, not silently fixed.
- Milestones, markers, baselines, critical path, overdue highlighting, progress on bars, custom bar colours.
- Working days and holidays; zoom from days to years.
- Workload by person against capacity.
- Microsoft Project XML export.

## 4. How it was checked

- **Automated tests** (`npm test`): 490 tests over the JQL and S-JQL engines, the formula language, the scheduler, structure operations, the HTTP API, the export writers, and the Jira adapter against recorded response shapes.
- **In a real browser**, against the sample data: creating structures, editing cells of each kind, drag and drop, keyboard rearranging, cut and paste, automation rules, grouping and filters, search, views, sharing with a second user, moving and resizing bars, drawing and repairing dependencies, undo and redo, baselines, critical path, workload, settings, every export, light and dark themes, and the production build.
- **The Excel export** was opened in Excel itself. The Microsoft Project export follows the published XML format and has unit tests, but **has not been opened in Project**.
- **Not checked:** anything against a real Jira (stage 5), and behaviour with thousands of rows on real data. The grid and chart only draw visible rows, and the sample plans (up to 120 rows) compute in a few milliseconds, but real scale needs measuring once connected.

## 5. Connecting the company Jira

This is the remaining work, and it happens on the work side.

1. Clone the project there and confirm it runs on the sample data.
2. Follow `GEMINI.md`. It gives the order of work, the rule that changes stay behind the two seams, and the safety rules (read-only first, writes only in a sandbox project).
3. `docs/JIRA_INTEGRATION.md` is the full guide: Cloud versus Data Center, field mapping, sign-in options, deployment, troubleshooting.

Two decisions are for the team, not for the agent doing the wiring:

- **How people sign in.** Each person's own Jira token (keeps Jira's permissions and shows who changed what) or one shared service account (simpler, but everyone acts as that account). The guide sets out the trade-off.
- **Where it runs and where its data folder lives.** One Node process behind HTTPS; the data folder needs backing up.

## 6. Left out, in rough order of value

These exist in the products and not in Lace. None blocks daily use.

1. **Scenarios / what-if planning**: changing a plan privately and applying it later. Today every date change goes straight to Jira (undo is available).
2. **Rank-based ordering**: dragging to reorder does not change Jira rank; use a sort rule instead.
3. **Time-in-status and work-logged columns**: need issue change history, which the adapter does not fetch.
4. **Structure history as a timeline** (seeing the structure as it was on a date). Undo and the change list exist.
5. **Effectors** (rules that write formula results back to Jira fields) and **manual adjustments** to generated content.
6. **Image export of the chart.** Print to PDF covers the common case.
7. **Cascading select fields and date-time fields** as editable columns.
8. **Dashboard gadgets, Confluence macros, synchronizers, other trackers.** Out of reach for a separate web app, or out of scope.
