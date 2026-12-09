/**
 * Writes the table as CSV (RFC 4180). A text file has no outline, so the
 * hierarchy is carried in a leading "Level" column.
 */
import type { ExportCell, ExportColumn, ExportTable } from './table';

/** Marks the file as UTF-8 so Excel reads accented characters correctly. */
const BOM = '﻿';
const PLAIN_NUMBER = /^[+-]?(\d+(\.\d*)?|\.\d+)(e[+-]?\d+)?$/i;

/**
 * Spreadsheets run a cell that starts with = + - or @ as a formula. Text that
 * came from issue fields must never be run, so it gets a leading apostrophe,
 * which spreadsheets show as plain text. Numbers are left alone.
 */
export function guardFormula(text: string): string {
  if (!/^[=+\-@\t\r]/.test(text)) return text;
  return PLAIN_NUMBER.test(text.trim()) ? text : `'${text}`;
}

function quote(text: string): string {
  return /[",\r\n]/.test(text) || /^\s|\s$/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function formatNumber(n: number): string {
  if (!Number.isFinite(n)) return '';
  // Trim floating-point noise such as 0.30000000000000004 without losing real precision.
  return String(Number(n.toPrecision(12)));
}

function field(value: ExportCell, column: ExportColumn): string {
  if (value === null) return '';
  if (typeof value === 'number') {
    return column.kind === 'percent' ? `${formatNumber(value * 100)}%` : formatNumber(value);
  }
  // Control characters pasted into issue text confuse spreadsheet importers.
  return quote(guardFormula(value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')));
}

export function toCsv(table: ExportTable): string {
  const lines: string[] = [];
  lines.push(['Level', ...table.columns.map((c) => quote(guardFormula(c.title)))].join(','));
  for (const row of table.rows) {
    lines.push([String(row.depth + 1), ...table.columns.map((c, i) => field(row.cells[i] ?? null, c))].join(','));
  }
  return BOM + lines.join('\r\n') + '\r\n';
}
