import { strFromU8, unzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../../server/app';
import { MOCK_USER_HEADER, MockAuthProvider } from '../../server/auth';
import { MockJira } from '../../server/jira/mock/mockJira';
import { MemoryStore } from '../../server/store/store';
import type { ColumnSpec, ForestPayload, JiraMeta, Session, StructureDoc, ViewDoc } from '../../shared/types';
import { issueKeyOf } from '../../shared/values';
import { forestStage, valueStage } from '../derive';
import type { ForestStageInput } from '../derive';
import { guardFormula, toCsv } from './csv';
import { safeFilename } from './download';
import { LAG_UNITS_PER_DAY, toMsProjectXml } from './msproject';
import { buildExportTable, issueUrl } from './table';
import type { ExportTable } from './table';
import { columnLetter, dateSerial, escapeXml, stripIllegalXml, toXlsx } from './xlsx';

const TODAY = '2026-12-08';

/** A real forest: the demo data's platform project as a Gantt structure, through the same code the browser runs. */
async function realForest(extraColumns: ColumnSpec[] = [], viewId = 'builtin-gantt') {
  const jira = new MockJira({ today: TODAY, now: () => new Date(`${TODAY}T12:00:00Z`) });
  const app = buildApp({
    store: new MemoryStore(),
    jira,
    auth: new MockAuthProvider(() => jira.listUsers()),
    options: { forestCacheMs: 0, adminUserIds: [] },
  });
  const call = async <T>(method: 'GET' | 'POST' | 'PATCH', url: string, body?: unknown) => {
    const res = await app.server.inject({
      method,
      url: `/api${url}`,
      headers: { [MOCK_USER_HEADER]: 'u1' },
      ...(body === undefined ? {} : { payload: body as object }),
    });
    expect(res.statusCode).toBeLessThan(300);
    return JSON.parse(res.body) as T;
  };
  const doc = await call<StructureDoc>('POST', '/structures', {
    name: 'Platform plan',
    template: { kind: 'gantt', jql: 'project = PLAT', subtasks: true },
    everyone: 'edit',
  });
  const payload = await call<ForestPayload>('GET', `/structures/${doc.id}/forest`);
  const meta = await call<JiraMeta>('GET', '/meta');
  const session = await call<Session>('GET', '/session');
  const views = await call<ViewDoc[]>('GET', '/views');
  const columns = [...views.find((v) => v.id === viewId)!.columns, ...extraColumns];
  const input: ForestStageInput = {
    payload,
    meta,
    user: session.user,
    transforms: [],
    search: null,
    matchSets: new Map(),
    automationMode: false,
    columns,
    now: Date.parse(`${TODAY}T12:00:00Z`),
  };
  const stage = forestStage(input);
  const values = valueStage(stage, input);
  return { payload, meta, columns, stage, values, call, doc, input };
}

const sample: ExportTable = {
  title: 'Q1: plan / "draft" [v2]',
  columns: [
    { title: 'Key', kind: 'text', width: 14, role: 'key' },
    { title: 'Summary', kind: 'text', width: 60, role: 'summary' },
    { title: 'Start', kind: 'date', width: 12 },
    { title: 'Points', kind: 'number', width: 10 },
    { title: 'Progress', kind: 'percent', width: 10 },
    { title: 'Spent (h)', kind: 'duration', width: 10 },
  ],
  rows: [
    { depth: 0, kind: 'folder', hasChildren: true, cells: [null, 'R&D <core> "quoted"', null, 13, 0.5, 12.5] },
    { depth: 1, kind: 'issue', hasChildren: true, url: 'https://jira.example.com/browse/AB-1', cells: ['AB-1', 'Epic one', '2026-12-08', 8, 0.25, 4] },
    { depth: 2, kind: 'issue', hasChildren: false, url: 'https://jira.example.com/browse/AB-2', cells: ['AB-2', '=HYPERLINK("http://x","y")', '2027-01-04', 5, 1, null] },
    { depth: 2, kind: 'issue', hasChildren: false, url: 'https://jira.example.com/browse/AB-3', cells: ['AB-3', 'Line one\nline two, with comma', null, -3, 0, 0] },
    { depth: 9, kind: 'task', hasChildren: false, cells: [null, 'Very deep \u0001\u000b control chars 🚀', null, null, null, null] },
  ],
};

/** A small check that every tag opened is closed, in order; enough to catch broken hand-written XML. */
function assertBalanced(xml: string): void {
  const stack: string[] = [];
  const body = xml.replace(/<\?xml[^?]*\?>/, '');
  expect(body).not.toMatch(/&(?!amp;|lt;|gt;|quot;|apos;|#\d+;|#x[0-9a-f]+;)/i);
  for (const m of body.matchAll(/<(\/?)([A-Za-z_][\w:.-]*)((?:\s+[\w:.-]+="[^"<]*")*)\s*(\/?)>/g)) {
    if (m[4]) continue;
    if (m[1]) expect(stack.pop()).toBe(m[2]);
    else stack.push(m[2]!);
  }
  expect(stack).toEqual([]);
  // Nothing that looks like markup may be left outside the tags matched above.
  const leftovers = body.replace(/<(\/?)([A-Za-z_][\w:.-]*)((?:\s+[\w:.-]+="[^"<]*")*)\s*(\/?)>/g, '');
  expect(leftovers).not.toMatch(/[<>]/);
}

describe('xlsx', () => {
  const files = unzipSync(toXlsx(sample));
  const part = (name: string) => strFromU8(files[name]!);

  it('contains exactly the parts Excel needs', () => {
    expect(Object.keys(files).sort()).toEqual(
      [
        '[Content_Types].xml',
        '_rels/.rels',
        'xl/_rels/workbook.xml.rels',
        'xl/styles.xml',
        'xl/workbook.xml',
        'xl/worksheets/_rels/sheet1.xml.rels',
        'xl/worksheets/sheet1.xml',
      ].sort(),
    );
    for (const name of Object.keys(files)) assertBalanced(part(name));
  });

  it('orders the worksheet elements as the schema requires', () => {
    const sheet = part('xl/worksheets/sheet1.xml');
    const order = ['<sheetPr>', '<dimension ', '<sheetViews>', '<sheetFormatPr ', '<cols>', '<sheetData>', '<hyperlinks>'].map((t) => sheet.indexOf(t));
    expect(order.every((pos) => pos > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(sheet).toContain('<outlinePr summaryBelow="0"/>');
    expect(sheet).toContain('<dimension ref="A1:F6"/>');
    expect(sheet).toContain('state="frozen"');
  });

  it('carries the hierarchy as outline levels, capped at what Excel allows', () => {
    const sheet = part('xl/worksheets/sheet1.xml');
    const levels = [...sheet.matchAll(/<row r="(\d+)"(?: outlineLevel="(\d)")?/g)].map((m) => [Number(m[1]), Number(m[2] ?? 0)]);
    expect(levels).toEqual([[1, 0], [2, 0], [3, 1], [4, 2], [5, 2], [6, 7]]);
    expect(sheet).toContain('outlineLevelRow="7"');
  });

  it('writes dates as serial numbers, numbers as numbers and text escaped', () => {
    const sheet = part('xl/worksheets/sheet1.xml');
    expect(dateSerial('2026-12-08')).toBe(46364);
    expect(dateSerial('1900-03-01')).toBe(61);
    expect(sheet).toMatch(/<c r="C3" s="\d+"><v>46364<\/v><\/c>/);
    expect(sheet).toMatch(/<c r="D5" s="\d+"><v>-3<\/v><\/c>/);
    expect(sheet).toMatch(/<c r="E3" s="\d+"><v>0.25<\/v><\/c>/);
    expect(sheet).toContain('R&amp;D &lt;core&gt; &quot;quoted&quot;');
    // A formula-looking summary is stored as text, never as a formula.
    expect(sheet).not.toContain('<f>');
    expect(sheet).toContain('<t xml:space="preserve">=HYPERLINK(&quot;http://x&quot;,&quot;y&quot;)</t>');
    expect(sheet).toContain('Very deep  control chars 🚀');
    // Empty cells are left out.
    expect(sheet).not.toContain('r="A2"');
  });

  it('uses date, percent and bold styles', () => {
    const styles = part('xl/styles.xml');
    const sheet = part('xl/worksheets/sheet1.xml');
    const xfs = [...styles.match(/<cellXfs[^>]*>(.*)<\/cellXfs>/)![1]!.matchAll(/<xf [^>]*?(?:\/>|>.*?<\/xf>)/g)].map((m) => m[0]);
    expect(styles).toContain(`<cellXfs count="${xfs.length}">`);
    const styleOf = (ref: string) => xfs[Number(sheet.match(new RegExp(`<c r="${ref}" s="(\\d+)"`))![1])]!;
    expect(styleOf('C3')).toContain('numFmtId="14"');
    expect(styleOf('E3')).toContain('numFmtId="9"');
    expect(styleOf('B2')).toContain('fontId="1"'); // folder: bold
    expect(styleOf('B4')).toContain('fontId="0"'); // leaf: regular
    expect(styleOf('B4')).toContain('indent="2"');
    expect(styleOf('A1')).toContain('fillId="2"'); // header
    expect(styleOf('A3')).toContain('fontId="3"'); // linked key of a parent: bold link
  });

  it('links issue keys to Jira', () => {
    const sheet = part('xl/worksheets/sheet1.xml');
    const rels = part('xl/worksheets/_rels/sheet1.xml.rels');
    const links = [...sheet.matchAll(/<hyperlink ref="(\w+)" r:id="(\w+)"\/>/g)].map((m) => [m[1], m[2]]);
    expect(links).toEqual([['A3', 'rId1'], ['A4', 'rId2'], ['A5', 'rId3']]);
    expect(rels).toContain('<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://jira.example.com/browse/AB-2" TargetMode="External"/>');
  });

  it('falls back to the summary for links, and writes no link part when there are none', () => {
    const noKey: ExportTable = { ...sample, columns: sample.columns.slice(1), rows: sample.rows.map((r) => ({ ...r, cells: r.cells.slice(1) })) };
    const sheet = strFromU8(unzipSync(toXlsx(noKey))['xl/worksheets/sheet1.xml']!);
    expect(sheet).toContain('<hyperlink ref="A3" r:id="rId1"/>');
    const plain = unzipSync(toXlsx({ title: '', columns: sample.columns, rows: sample.rows.map(({ url: _url, ...r }) => r) }));
    expect(plain['xl/worksheets/_rels/sheet1.xml.rels']).toBeUndefined();
    expect(strFromU8(plain['xl/worksheets/sheet1.xml']!)).not.toContain('<hyperlinks>');
    expect(strFromU8(plain['xl/workbook.xml']!)).toContain('name="Structure"');
  });

  it('makes a legal sheet name and survives an empty table', () => {
    expect(part('xl/workbook.xml')).toContain('name="Q1 plan &quot;draft&quot; v2"');
    const empty = unzipSync(toXlsx({ title: 'x'.repeat(50), columns: [], rows: [] }));
    const sheet = strFromU8(empty['xl/worksheets/sheet1.xml']!);
    assertBalanced(sheet);
    expect(sheet).toContain('<dimension ref="A1:A1"/>');
    expect(strFromU8(empty['xl/workbook.xml']!)).toContain(`name="${'x'.repeat(31)}"`);
  });

  it('has helpers that behave at the edges', () => {
    expect([0, 25, 26, 27, 701, 702].map(columnLetter)).toEqual(['A', 'Z', 'AA', 'AB', 'ZZ', 'AAA']);
    expect(stripIllegalXml('a\u0000b\u0008c\td\ud800e￿f')).toBe('abc\tdef');
    expect(escapeXml('a\r\nb\rc')).toBe('a\nb\nc');
  });
});

describe('csv', () => {
  const csv = toCsv(sample);
  const lines = csv.slice(1).split('\r\n');

  it('starts with a byte order mark and uses CRLF line ends', () => {
    expect(csv.charCodeAt(0)).toBe(0xfeff);
    expect(csv.endsWith('\r\n')).toBe(true);
    expect(csv.replace(/\r\n/g, '')).not.toContain('\r');
    expect(lines[0]).toBe('Level,Key,Summary,Start,Points,Progress,Spent (h)');
  });

  it('quotes what needs quoting and puts the hierarchy level first', () => {
    expect(lines[1]).toBe('1,,"R&D <core> ""quoted""",,13,50%,12.5');
    expect(lines[2]).toBe('2,AB-1,Epic one,2026-12-08,8,25%,4');
    // The embedded line break stays inside its quoted field.
    expect(csv).toContain('3,AB-3,"Line one\nline two, with comma",,-3,0%,0\r\n');
  });

  it('stops text from being run as a formula, without touching numbers', () => {
    expect(lines[3]).toBe('3,AB-2,"\'=HYPERLINK(""http://x"",""y"")",2027-01-04,5,100%,');
    expect(guardFormula('=1+1')).toBe("'=1+1");
    expect(guardFormula('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(guardFormula('+cmd|x')).toBe("'+cmd|x");
    expect(guardFormula('-2+3')).toBe("'-2+3");
    expect(guardFormula('-12.5')).toBe('-12.5');
    expect(guardFormula('+3')).toBe('+3');
    expect(guardFormula('plain - text')).toBe('plain - text');
  });
});

describe('export table from a real forest', () => {
  it('exports raw numbers, dates and percentages with the right column kinds', async () => {
    const extra: ColumnSpec[] = [
      { id: 'x-progress', type: 'progress', progress: { basedOn: 'status', weight: 'equal', applyResolution: true } },
      { id: 'x-spent', type: 'field', fieldId: 'timespent', aggregate: 'sum' },
      { id: 'x-count', type: 'count' },
      { id: 'x-formula', type: 'formula', formula: 'IF(level > 1, 0.5)', format: 'percent' },
      { id: 'x-text', type: 'formula', formula: 'CONCAT(key, "!")' },
      { id: 'x-due', type: 'field', fieldId: 'duedate', aggregate: 'max' },
    ];
    const f = await realForest(extra);
    const table = buildExportTable({ title: 'Platform plan', rows: f.stage.rows, stage: f.stage, values: f.values, columns: f.columns, meta: f.meta });

    expect(table.rows).toHaveLength(f.payload.rows.length);
    const col = (title: string) => {
      const i = table.columns.findIndex((c) => c.title === title);
      expect(i, title).toBeGreaterThanOrEqual(0);
      return i;
    };
    expect(table.columns.slice(0, 12).map((c) => `${c.title}:${c.kind}`)).toEqual([
      'Key:text', 'Summary:text', 'Start:date', 'Finish:date', 'Duration (days):number', 'Assignee:text', 'Status:text',
      'Progress:percent', 'Σ Time Spent (h):duration', 'Sub-items:number', 'Formula:percent', 'Formula:text',
    ]);
    // The latest due date beneath each row is a date, not a timestamp.
    expect(table.columns[12]!.title).toMatch(/^Max /);
    expect(table.columns[12]!.kind).toBe('date');
    expect(table.columns[0]!.role).toBe('key');
    expect(table.columns[1]!.role).toBe('summary');

    const epicIndex = f.stage.rows.findIndex((r) => r.depth === 0 && (f.stage.index.children.get(r.id) ?? []).length > 0);
    const epic = table.rows[epicIndex]!;
    const epicKey = issueKeyOf(f.stage.rows[epicIndex]!.item)!;
    expect(epic.kind).toBe('issue');
    expect(epic.hasChildren).toBe(true);
    expect(epic.cells[col('Key')]).toBe(epicKey);
    expect(epic.cells[col('Summary')]).toBe(String(f.payload.issues[epicKey]!.fields.summary));
    expect(String(epic.cells[col('Summary')])).not.toMatch(/^\s/);
    expect(epic.cells[col('Start')]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(typeof epic.cells[col('Duration (days)')]).toBe('number');
    expect(typeof epic.cells[col('Sub-items')]).toBe('number');
    const progress = epic.cells[col('Progress')] as number;
    expect(progress).toBeGreaterThanOrEqual(0);
    expect(progress).toBeLessThanOrEqual(1);
    expect(epic.cells[11]).toBe(`${epicKey}!`);
    expect(epic.cells[12]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(epic.cells[10]).toBeNull();
    expect(table.rows[epicIndex + 1]!.cells[10]).toBe(0.5);
    // The demo data has no Jira address, so there is nothing to link to.
    expect(epic.url).toBeUndefined();

    // Time spent is in seconds in Jira and in hours in the export.
    const spentRow = f.stage.rows.findIndex((r) => typeof f.values.cells.get('x-spent')!.get(r.id)?.value === 'number');
    if (spentRow >= 0) {
      const seconds = f.values.cells.get('x-spent')!.get(f.stage.rows[spentRow]!.id)!.value as number;
      expect(table.rows[spentRow]!.cells[col('Σ Time Spent (h)')]).toBeCloseTo(seconds / 3600, 2);
    }

    // Every writer accepts the real thing.
    for (const name of Object.keys(unzipSync(toXlsx(table)))) expect(name).toMatch(/\.(xml|rels)$/);
    expect(toCsv(table).split('\r\n')).toHaveLength(table.rows.length + 2);

    const linked = buildExportTable({
      title: 't', rows: f.stage.rows.slice(0, 3), stage: f.stage, values: f.values, columns: f.columns,
      meta: { ...f.meta, browseUrl: 'https://jira.example.com' },
    });
    expect(linked.rows).toHaveLength(3);
    expect(linked.rows[0]!.url).toBe(`https://jira.example.com/browse/${issueKeyOf(f.stage.rows[0]!.item)}`);
  });

  it('joins the Jira address however it was configured', () => {
    expect(issueUrl({ browseUrl: '' }, 'AB-1')).toBeUndefined();
    expect(issueUrl({ browseUrl: 'https://j.example.com' }, 'AB-1')).toBe('https://j.example.com/browse/AB-1');
    expect(issueUrl({ browseUrl: 'https://j.example.com/jira/' }, 'AB-1')).toBe('https://j.example.com/jira/browse/AB-1');
    expect(issueUrl({ browseUrl: 'https://j.example.com/browse/' }, 'AB-1')).toBe('https://j.example.com/browse/AB-1');
  });

  it('leaves automation rows out', async () => {
    const f = await realForest();
    const input = { ...f.input, automationMode: true };
    const stage = forestStage(input);
    const values = valueStage(stage, input);
    expect(stage.rows.some((r) => r.item.startsWith('generator/'))).toBe(true);
    const table = buildExportTable({ title: 't', rows: stage.rows, stage, values, columns: f.columns, meta: f.meta });
    expect(table.rows).toHaveLength(f.payload.rows.length);
    expect(table.rows.every((r) => r.kind !== 'generator')).toBe(true);
  });
});

describe('Microsoft Project XML', () => {
  it('writes tasks with outline, dates and predecessor links', async () => {
    const f = await realForest();
    const model = f.values.gantt!;
    expect(model).toBeTruthy();
    const xml = toMsProjectXml({ title: 'Platform & mobile', rows: f.stage.rows, stage: f.stage, model, progress: f.values.progress });
    assertBalanced(xml);
    expect(xml).toContain('<Project xmlns="http://schemas.microsoft.com/project">');
    expect(xml).toContain('<Name>Platform &amp; mobile</Name>');

    const tasks = [...xml.matchAll(/<Task>(.*?)<\/Task>/gs)].map((m) => m[1]!);
    expect(tasks).toHaveLength(f.stage.rows.length);
    const get = (task: string, name: string) => task.match(new RegExp(`<${name}>(.*?)</${name}>`))?.[1];
    tasks.forEach((task, i) => {
      const row = f.stage.rows[i]!;
      expect(get(task, 'UID')).toBe(String(i + 1));
      expect(get(task, 'ID')).toBe(String(i + 1));
      expect(get(task, 'OutlineLevel')).toBe(String(row.depth + 1));
      expect(get(task, 'Name')!.startsWith(issueKeyOf(row.item)!)).toBe(true);
      expect(get(task, 'Summary')).toBe((f.stage.rows[i + 1]?.depth ?? -1) > row.depth ? '1' : '0');
      expect(get(task, 'OutlineNumber')!.split('.')).toHaveLength(row.depth + 1);
      const t = model.tasks.get(model.taskOfRow.get(row.id)!)!;
      if (t.start !== null && t.end !== null) {
        expect(get(task, 'Start')).toMatch(/^\d{4}-\d{2}-\d{2}T08:00:00$/);
        expect(get(task, 'Finish')).toMatch(/^\d{4}-\d{2}-\d{2}T17:00:00$/);
        expect(get(task, 'Duration')).toMatch(/^PT\d+H0M0S$/);
      } else if (t.start === null && t.end === null) {
        expect(get(task, 'Start')).toBeUndefined();
        expect(get(task, 'Finish')).toBeUndefined();
      }
      const percent = Number(get(task, 'PercentComplete'));
      expect(percent).toBe(Math.round(f.values.progress.get(row.id) ?? 0));
    });
    // Outline numbers run 1, 1.1, 1.2, ... with no repeats.
    const numbers = tasks.map((t) => get(t, 'OutlineNumber')!);
    expect(numbers[0]).toBe('1');
    expect(new Set(numbers).size).toBe(numbers.length);

    // The demo data chains stories with "Blocks", which the Gantt reads as finish-to-start.
    const hard = model.deps.filter((d) => !d.soft);
    expect(hard.length).toBeGreaterThan(0);
    const uidOf = (taskId: string) => f.stage.rows.findIndex((r) => model.taskOfRow.get(r.id) === taskId) + 1;
    const dep = hard[0]!;
    const target = tasks[uidOf(dep.target) - 1]!;
    expect(target).toContain(
      `<PredecessorLink><PredecessorUID>${uidOf(dep.source)}</PredecessorUID><Type>1</Type><CrossProject>0</CrossProject><LinkLag>0</LinkLag><LagFormat>8</LagFormat></PredecessorLink>`,
    );
    expect(xml.match(/<PredecessorLink>/g)!.length).toBeLessThanOrEqual(hard.length);

    // Weekends are off in the default calendar: Saturday is day 7, Sunday day 1, Monday day 2.
    expect(xml).toContain('<WeekDay><DayType>1</DayType><DayWorking>0</DayWorking></WeekDay>');
    expect(xml).toContain('<WeekDay><DayType>7</DayType><DayWorking>0</DayWorking></WeekDay>');
    expect(xml).toMatch(/<WeekDay><DayType>2<\/DayType><DayWorking>1<\/DayWorking><WorkingTimes>/);
  });

  it('maps dependency types, lag, milestones and manual tasks', async () => {
    const f = await realForest();
    const leaves = f.stage.rows.filter((r) => (f.stage.index.children.get(r.id) ?? []).length === 0);
    const dated = leaves.filter((r) => {
      const t = f.values.gantt!.tasks.get(r.item)!;
      return t.start !== null && t.end !== null;
    });
    const [a, b, c] = [dated[0]!, dated[dated.length - 1]!, dated[Math.floor(dated.length / 2)]!];
    expect(new Set([a.item, b.item, c.item]).size).toBe(3);
    // App-side dependencies with lag, a milestone and a manually scheduled task.
    const config = structuredClone(f.payload.structure.gantt);
    config.localDeps.push({ id: 'd1', source: a.item, target: b.item, type: 'SS' }, { id: 'd2', source: a.item, target: c.item, type: 'FF' });
    config.deps['local:d1'] = { lag: 2 };
    config.deps['local:d2'] = { lag: -1 };
    config.tasks[b.item] = { mode: 'manual' };
    config.tasks[c.item] = { milestone: true };
    const input = { ...f.input, payload: { ...f.payload, structure: { ...f.payload.structure, gantt: config } } };
    const stage = forestStage(input);
    const values = valueStage(stage, input);
    const xml = toMsProjectXml({ title: 't', rows: stage.rows, stage, model: values.gantt!, progress: values.progress });
    assertBalanced(xml);
    const tasks = [...xml.matchAll(/<Task>(.*?)<\/Task>/gs)].map((m) => m[1]!);
    const taskOf = (rowId: string) => tasks[stage.rows.findIndex((r) => r.id === rowId)]!;
    const uid = (rowId: string) => stage.rows.findIndex((r) => r.id === rowId) + 1;

    expect(LAG_UNITS_PER_DAY).toBe(14400);
    expect(taskOf(b.id)).toContain(`<PredecessorUID>${uid(a.id)}</PredecessorUID><Type>3</Type><CrossProject>0</CrossProject><LinkLag>28800</LinkLag><LagFormat>8</LagFormat>`);
    expect(taskOf(c.id)).toContain(`<PredecessorUID>${uid(a.id)}</PredecessorUID><Type>0</Type><CrossProject>0</CrossProject><LinkLag>-14400</LinkLag><LagFormat>8</LagFormat>`);

    expect(taskOf(b.id)).toContain('<Manual>1</Manual>');
    expect(taskOf(b.id)).toContain('<ManualStart>');
    expect(taskOf(b.id)).not.toContain('<ConstraintType>');
    expect(taskOf(a.id)).toContain('<Manual>0</Manual>');
    expect(taskOf(a.id)).toContain('<ConstraintType>4</ConstraintType>');

    expect(taskOf(c.id)).toContain('<Milestone>1</Milestone>');
    expect(taskOf(c.id)).toContain('<Duration>PT0H0M0S</Duration>');
    const start = taskOf(c.id).match(/<Start>(.*?)<\/Start>/)![1];
    expect(taskOf(c.id)).toContain(`<Finish>${start}</Finish>`);
  });
});

describe('file names', () => {
  it('are safe on every system', () => {
    expect(safeFilename('Q1: plan / "draft"?')).toBe('Q1 plan draft');
    expect(safeFilename('  ...  ')).toBe('structure');
    expect(safeFilename('con')).toBe('con_');
    expect(safeFilename('Release 2027.1.')).toBe('Release 2027.1');
    expect(safeFilename('x'.repeat(200))).toHaveLength(80);
  });
});
