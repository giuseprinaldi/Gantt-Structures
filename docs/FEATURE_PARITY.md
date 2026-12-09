# Feature parity

What Lace does, set against the two products it is modelled on. "Yes" means built and exercised on the sample data; nothing here has been run against a real Jira yet (see `docs/JIRA_INTEGRATION.md`).

| Mark | Meaning |
| --- | --- |
| Yes | Built; behaves like the product for everyday use |
| Partly | Built with the stated limit |
| No | Not built |

## Structure

### Hierarchy and rows

| Feature | Lace | Notes |
| --- | --- | --- |
| Hierarchy of any depth | Yes | |
| Jira issues as rows; the same issue in several places | Yes | |
| Folders | Yes | Add menu, or right-click a row |
| Items kept only in the structure | Yes | Called *tasks*; they take a summary, dates, an assignee and other fields, and can be turned into Jira issues |
| Notes on a row | Yes | Notes column and the details panel; stored in the structure |
| Create a Jira issue in place | Yes | Fields implied by where it lands (parent, grouped value) are filled in. "New ... inside" in the row menu creates one level down: an epic in an initiative, a story in an epic, a sub-task |
| Drag and drop, indent, outdent, move up and down | Yes | Mouse, `Alt`+arrows, right-click menu |
| Cut, copy, paste | Yes | Within one structure |
| Copy rows between structures | No | Use search and add in the other structure |
| Reorder by Jira rank | No | Dragging changes the order in the structure, not rank in Jira |
| Expand and collapse, to a level | Yes | |
| Thousands of rows | Partly | Only visible rows are drawn; not yet measured on real data |

### Automation

| Feature | Lace | Notes |
| --- | --- | --- |
| Insert: JQL | Yes | With an optional limit |
| Insert: agile board | Yes | |
| Insert: another structure, text search | No | |
| Extend: stories under epics | Yes | |
| Extend: levels above epics (epics under initiatives, initiatives under themes) | Yes | Any number of levels, through Jira's parent field; the same rule as stories under epics. Can stop at a chosen level for a roadmap |
| Extend: sub-tasks | Yes | |
| Extend: any child (the parent field at every level) | Yes | |
| Extend: linked issues | Yes | By link type and direction |
| Extend: Portfolio / Advanced Roadmaps parents | Partly | Built and tested on the sample data. On Data Center it uses the Parent Link field, which Atlassian does not document for REST; unverified until run against a real Jira |
| Levels above epics joined by issue links instead | Yes | With the linked-issues rule |
| Filter: JQL, S-JQL, text | Yes | |
| Filter: remove top-level duplicates | Yes | |
| Group by field | Yes | Any field; multi-value fields put an issue in each group |
| Group by a formula or by link | No | |
| Sort by field | Yes | |
| Sort by formula | Yes | JQL inside the formula is not supported in a sort rule |
| Fixed order insert, extend, filter, group, sort | Yes | |
| Rules limited to levels; rules nested in a row | Yes | |
| Pause and resume a rule | Yes | |
| Moving a generated row updates Jira | Yes | Parent for extend rules, the grouped field for group rules; can be switched off per rule. An issue with no parent can be dropped onto one, and dragged back out |
| Automation shown as rows | Yes | The Automation button |
| Manual adjustments to generated content | No | A generated row cannot be pinned somewhere else |
| Effectors (write values back to Jira by rule) | No | |

### Columns and views

| Feature | Lace | Notes |
| --- | --- | --- |
| Jira field columns, edited in place | Yes | Text, number, date, user, status (through workflow transitions), priority, options, labels, versions, components, sprint, estimates |
| Cascading selects and date-time fields | Partly | Shown, not editable |
| Roll-ups (sum, min, max, average, count) | Yes | With "count a duplicated issue once" |
| Progress column | Yes | By status, resolution, time or a field; weighted equally, by a field or by time |
| Formula columns | Yes | 132 functions and 13 aggregates, in the style of Structure's expression language; number, percent, date and duration formats |
| Formula variables bound to fields automatically | Yes | `story_points`, `due_date`, and so on |
| Formulas compatible with Structure's, character for character | Partly | The common functions carry the same names; untested against a library of real formulas |
| Notes, row number, row count, links columns | Yes | |
| Time in status, work logged | No | Needs issue change history |
| Views: built-in, personal, shared | Yes | Five built in |
| Resize, reorder, sort by a column | Yes | |
| Row height | Yes | |

### Finding and transforming

| Feature | Lace | Notes |
| --- | --- | --- |
| Search by text, JQL, S-JQL | Yes | Highlights matches, or hides the rest |
| Transformations (filter, group, sort for one person) | Yes | |
| Quick transformations | Yes | Saved with the structure, shown as chips |
| S-JQL | Partly | Relations child, parent, descendant, ancestor, sibling, previous and next sibling, plus `root`, `leaf`, `folder` and `item`, with nesting; not every keyword of the original |

### Sharing and record keeping

| Feature | Lace | Notes |
| --- | --- | --- |
| Permission rules: view, edit, automate, control | Yes | Per person, group or everyone; the last matching rule wins |
| What someone may do to an issue | Yes | Decided by Jira, as in the product |
| Archive, copy, favourites | Yes | |
| History of changes; undo and redo | Yes | One Undo steps back through structure changes and date changes in order |
| The structure as it was on a past date | No | |
| Export to Excel | Yes | Opened in Excel to check |
| Export to CSV | Yes | |
| Printable page / PDF | Yes | Through the browser's print dialog |
| Dashboard gadget, Confluence macro, issue-page panel | No | Not possible from a separate web app |
| Synchronizers, backup and restore, REST API for other tools | No | The app's data is a folder of JSON files, which is the backup |

## BigGantt

### Chart

| Feature | Lace | Notes |
| --- | --- | --- |
| Bars from two date fields | Yes | Chosen per structure in Gantt settings |
| Move, resize; draw a bar on an undated row | Yes | Dates are written to Jira at once |
| Work breakdown structure with editable columns | Yes | It is the structure grid |
| Time scale days to years; today line; non-working days shaded | Yes | `Ctrl`+wheel zooms |
| Progress on bars | Yes | From the progress rule |
| Bar colour by status or chosen per task | Yes | |
| Overdue highlighting | Yes | |
| Names beside bars | Yes | |
| Milestones | Yes | |
| Markers | Yes | Dated lines with a label and colour |
| Summary bars for parents, folders and groups | Yes | |

### Scheduling

| Feature | Lace | Notes |
| --- | --- | --- |
| Dependencies FS, SS, FF, SF | Yes | Drag from the end of one bar to another |
| Lag and lead | Yes | In calendar days |
| "As soon as possible" dependencies | Yes | |
| Dependencies stored as Jira links | Yes | For each type mapped to a link type; others are kept in the structure |
| Other link types drawn for information | Yes | |
| Auto, manual and locked tasks | Yes | |
| Parents follow children, or hold their own dates | Yes | |
| Changes cascade through dependencies | Yes | A new or changed dependency pulls its target into place |
| Conflicts shown, with a one-click repair | Yes | |
| Cycles refused | Yes | |
| Working days, holidays | Yes | One calendar per structure |
| Calendars per person or team | No | |
| Critical path | Yes | The chain that determines the end date |
| Baselines | Yes | One baseline; whole plan or single tasks |
| Several named baselines | No | |
| Undo for date changes | Yes | |
| Scenarios (plan privately, apply later) | No | |
| Auto-scheduling by estimate and capacity | No | Durations come from dates, not from estimates |

### People and output

| Feature | Lace | Notes |
| --- | --- | --- |
| Workload by person over time | Yes | Each open task's remaining estimate (its full duration when it has none) spread over its working days, against hours per day |
| Assign or level work from the resource panel | No | Assign in the grid |
| Teams, skills, capacity plans | No | |
| Export to Microsoft Project (XML) | Partly | Written to the published format and unit-tested; not yet opened in Project |
| Import from Microsoft Project | No | |
| Export the chart as an image | No | Use print to PDF |
| Trello and other sources | No | |

## Differences worth knowing

- **One app, not two.** A Gantt chart is a structure with the chart switched on, so grouping, formulas and automation apply to plans as well.
- **Every schedule change is saved to Jira immediately.** There is no draft mode. Undo writes the earlier dates back.
- **Lace is a separate site.** People open it in its own tab; nothing appears inside Jira's screens.
- **Sample data.** Out of the box the app shows four made-up projects (two product teams, operations, and a company roadmap holding initiatives and themes) so that every feature can be tried. The yellow "Sample data" label in the header disappears once a real Jira is connected.
