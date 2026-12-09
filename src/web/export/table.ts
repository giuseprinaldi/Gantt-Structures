/**
 * Flattens what the grid shows into a plain table that the file writers
 * (Excel, CSV) turn into bytes. Values are exported raw where a spreadsheet can
 * work with them (numbers, dates, percentages) and as display text otherwise.
 */
import type { Cell } from '../../shared/columns/compute';
import { columnTitle } from '../../shared/columns/compute';
import { isIsoDate } from '../../shared/dates';
import type { ColumnSpec, FieldKind, ForestRow, JiraMeta } from '../../shared/types';
import { issueKeyOf, itemType } from '../../shared/values';
import type { ForestStage, ValueStage } from '../derive';

/** Dates are 'YYYY-MM-DD' strings in a column of kind 'date'. */
export type ExportCell = string | number | null;

export interface ExportColumn {
  title: string;
  /** 'percent' cells are fractions (0.42 = 42%); 'duration' cells are hours. */
  kind: 'text' | 'number' | 'date' | 'percent' | 'duration';
  /** Width in characters. */
  width: number;
  /** Marks the columns that identify a row, so writers know where a link to the issue belongs. */
  role?: 'key' | 'summary';
}

export interface ExportRow {
  depth: number;
  cells: ExportCell[];
  /** Link that opens the issue in Jira. */
  url?: string;
  kind: 'issue' | 'folder' | 'task' | 'group' | 'generator';
  hasChildren: boolean;
}

export interface ExportTable {
  title: string;
  columns: ExportColumn[];
  rows: ExportRow[];
}

/** The address of an issue in Jira, or undefined when the server has no Jira address (the built-in demo data). */
export function issueUrl(meta: Pick<JiraMeta, 'browseUrl'>, key: string): string | undefined {
  const base = meta.browseUrl.trim().replace(/\/+$/, '');
  if (!base) return undefined;
  return /\/browse$/i.test(base) ? `${base}/${key}` : `${base}/browse/${key}`;
}

type Kind = ExportColumn['kind'];
type Convert = (cell: Cell) => ExportCell;

const text: Convert = (cell) => cell.text || null;
const rawNumber: Convert = (cell) => (typeof cell.value === 'number' && Number.isFinite(cell.value) ? cell.value : text(cell));
const isoDate: Convert = (cell) => (isIsoDate(cell.value) ? cell.value.slice(0, 10) : text(cell));
/** Milliseconds since the epoch, read as a UTC calendar date. */
const utcDate: Convert = (cell) => {
  if (typeof cell.value !== 'number' || !Number.isFinite(cell.value)) return text(cell);
  const d = new Date(cell.value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
};
/** Milliseconds since the epoch, read as a calendar date in the viewer's time zone (formula dates). */
const localDate: Convert = (cell) => {
  if (typeof cell.value !== 'number' || !Number.isFinite(cell.value)) return text(cell);
  const d = new Date(cell.value);
  if (Number.isNaN(d.getTime())) return null;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const hours = (unitsPerHour: number): Convert => (cell) =>
  typeof cell.value === 'number' && Number.isFinite(cell.value) ? Math.round((cell.value / unitsPerHour) * 100) / 100 : text(cell);

interface Plan {
  kind: Kind;
  convert: Convert;
  titleSuffix?: string;
  role?: ExportColumn['role'];
  width: number;
}

function planColumn(spec: ColumnSpec, fieldKind: (fieldId: string) => FieldKind | undefined, cells: Map<string, Cell> | undefined): Plan {
  switch (spec.type) {
    case 'summary':
      return { kind: 'text', convert: text, role: 'summary', width: 60 };
    case 'key':
      return { kind: 'text', convert: text, role: 'key', width: 14 };
    case 'field': {
      const kind = fieldKind(spec.fieldId);
      if (spec.aggregate === 'count') return { kind: 'number', convert: rawNumber, width: 10 };
      if (kind === 'number') return { kind: 'number', convert: rawNumber, width: 12 };
      if (kind === 'duration') return { kind: 'duration', convert: hours(3600), titleSuffix: ' (h)', width: 12 };
      // A rolled-up date is the earliest or latest timestamp; a plain one is the stored date.
      if (kind === 'date') return { kind: 'date', convert: spec.aggregate ? utcDate : isoDate, width: 12 };
      if (kind === 'text') return { kind: 'text', convert: text, width: 50 };
      return { kind: 'text', convert: text, width: 20 };
    }
    case 'progress':
      return {
        kind: 'percent',
        convert: (cell) => (cell.percent === undefined ? null : Math.round(cell.percent * 10) / 1000),
        width: 10,
      };
    case 'formula': {
      if (spec.format === 'percent') return { kind: 'percent', convert: rawNumber, width: 10 };
      if (spec.format === 'date') return { kind: 'date', convert: localDate, width: 12 };
      if (spec.format === 'duration') return { kind: 'duration', convert: hours(3_600_000), titleSuffix: ' (h)', width: 12 };
      if (spec.format === 'datetime') return { kind: 'text', convert: text, width: 18 };
      // A formula can return anything; it is a number column only if every value it produced is a number.
      let numbers = 0;
      let others = 0;
      for (const cell of cells?.values() ?? []) {
        if (cell.value === undefined || cell.error) continue;
        if (typeof cell.value === 'number') numbers++;
        else others++;
      }
      return numbers > 0 && others === 0 ? { kind: 'number', convert: rawNumber, width: 12 } : { kind: 'text', convert: text, width: 24 };
    }
    case 'notes':
      return { kind: 'text', convert: text, width: 40 };
    case 'index':
      return { kind: 'text', convert: text, width: 8 };
    case 'count':
      return { kind: 'number', convert: rawNumber, width: 10 };
    case 'links':
      return { kind: 'text', convert: text, width: 30 };
    case 'gantt':
      switch (spec.attr) {
        case 'start':
        case 'end':
        case 'baselineStart':
        case 'baselineEnd':
          return { kind: 'date', convert: isoDate, width: 12 };
        case 'duration':
          return { kind: 'number', convert: rawNumber, titleSuffix: ' (days)', width: 12 };
        case 'predecessors':
          return { kind: 'text', convert: text, width: 24 };
        default:
          return { kind: 'text', convert: text, width: 16 };
      }
  }
}

/** Grid widths are in pixels; a character of the default spreadsheet font is about seven of them. */
function widthOf(spec: ColumnSpec, fallback: number): number {
  if (!spec.width) return fallback;
  return Math.max(6, Math.min(80, Math.round(spec.width / 7)));
}

export function buildExportTable(args: {
  title: string;
  /** The rows to export, in display order: every row, or only those currently expanded into view. */
  rows: ForestRow[];
  stage: ForestStage;
  values: ValueStage;
  columns: ColumnSpec[];
  meta: JiraMeta;
}): ExportTable {
  const { stage, values, meta } = args;
  const plans = args.columns.map((spec) => ({
    spec,
    cells: values.cells.get(spec.id),
    plan: planColumn(spec, (id) => stage.src.fieldKind(id), values.cells.get(spec.id)),
  }));
  const columns: ExportColumn[] = plans.map(({ spec, plan }) => {
    // The grid shows "1w 2d" or "12d"; a bare number needs its unit in the heading.
    const title = columnTitle(spec, meta) + (plan.titleSuffix ?? '');
    const column: ExportColumn = { title, kind: plan.kind, width: widthOf(spec, plan.width) };
    if (plan.role) column.role = plan.role;
    return column;
  });

  const rows: ExportRow[] = [];
  for (const row of args.rows) {
    const kind = itemType(row.item);
    // Automation rules are part of how the structure is built, not of its content.
    if (kind === 'generator') continue;
    const children = stage.index.children.get(row.id) ?? [];
    const out: ExportRow = {
      depth: row.depth,
      kind,
      hasChildren: children.some((id) => itemType(stage.index.byId.get(id)?.item ?? '') !== 'generator'),
      cells: plans.map(({ cells, plan }) => {
        const cell = cells?.get(row.id);
        if (!cell || cell.error) return null;
        const value = plan.convert(cell);
        return value === '' ? null : value;
      }),
    };
    const key = issueKeyOf(row.item);
    const url = key ? issueUrl(meta, key) : undefined;
    if (url) out.url = url;
    rows.push(out);
  }
  return { title: args.title, columns, rows };
}
