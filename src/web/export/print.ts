/**
 * A printable page: the rows as a plain table, with a small Gantt strip per
 * row when the structure has a chart. Opened in a new window so the browser's
 * own print dialog can send it to paper or save it as a PDF.
 */
import type { Cell } from '../../shared/columns/compute';
import { columnTitle } from '../../shared/columns/compute';
import { dayOf, dayParts, formatDate, fromDay, monthName } from '../../shared/dates';
import type { GanttModel } from '../../shared/gantt/model';
import type { ColumnSpec, ForestRow, JiraMeta } from '../../shared/types';
import { itemType } from '../../shared/values';
import type { ForestStage, ValueStage } from '../derive';
import { escapeXml } from './xlsx';

const CHART_WIDTH = 420;

export function printHtml(args: {
  title: string;
  rows: ForestRow[];
  stage: ForestStage;
  values: ValueStage;
  columns: ColumnSpec[];
  meta: JiraMeta;
  today: number;
}): string {
  const { rows, stage, values, columns, meta } = args;
  const model: GanttModel | null = values.gantt;
  const shown = rows.filter((r) => itemType(r.item) !== 'generator');
  const cell = (col: ColumnSpec, rowId: string): Cell | undefined => values.cells.get(col.id)?.get(rowId);

  // The chart spans every dated task that is printed.
  let min = Infinity;
  let max = -Infinity;
  if (model) {
    for (const r of shown) {
      const t = model.tasks.get(model.taskOfRow.get(r.id) ?? '');
      if (t?.start !== null && t?.start !== undefined && t.end !== null) {
        min = Math.min(min, t.start);
        max = Math.max(max, t.end);
      }
    }
  }
  const chart = model !== null && min <= max;
  const span = Math.max(1, max - min + 1);
  const px = (day: number) => ((day - min) / span) * CHART_WIDTH;

  let months = '';
  if (chart) {
    let { year, month } = dayParts(min);
    for (let guard = 0; guard < 240; guard++) {
      const start = Math.max(min, dayOf(year, month, 1));
      const end = Math.min(max + 1, dayOf(year, month + 1, 1));
      if (start > max) break;
      const w = px(end) - px(start);
      months += `<span style="left:${px(start).toFixed(1)}px;width:${w.toFixed(1)}px">${w > 34 ? `${monthName(month)} ${String(year).slice(2)}` : w > 12 ? monthName(month).slice(0, 1) : ''}</span>`;
      month++;
      if (month > 12) {
        month = 1;
        year++;
      }
    }
  }

  const head = columns.map((c) => `<th>${escapeXml(columnTitle(c, meta))}</th>`).join('') + (chart ? `<th class="chart"><div class="months">${months}</div></th>` : '');
  const body = shown
    .map((r) => {
      const hasChildren = (stage.index.children.get(r.id) ?? []).length > 0;
      const tds = columns
        .map((c) => {
          const text = escapeXml(cell(c, r.id)?.text ?? '');
          return c.type === 'summary' ? `<td style="padding-left:${4 + r.depth * 14}px">${text}</td>` : `<td>${text}</td>`;
        })
        .join('');
      let strip = '';
      if (chart) {
        const t = model!.tasks.get(model!.taskOfRow.get(r.id) ?? '');
        let bar = '';
        if (t && t.start !== null && t.end !== null) {
          bar = t.milestone
            ? `<i class="ms" style="left:${(px(t.end) - 4).toFixed(1)}px"></i>`
            : `<i class="${t.hasChildren ? 'sum' : t.done ? 'done' : 'bar'}" style="left:${px(t.start).toFixed(1)}px;width:${Math.max(2, px(t.end + 1) - px(t.start)).toFixed(1)}px"></i>`;
        }
        const now = args.today >= min && args.today <= max ? `<i class="now" style="left:${px(args.today).toFixed(1)}px"></i>` : '';
        strip = `<td class="chart"><div class="strip">${now}${bar}</div></td>`;
      }
      return `<tr class="${hasChildren ? 'parent' : ''} d${Math.min(r.depth, 3)}">${tds}${strip}</tr>`;
    })
    .join('\n');

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${escapeXml(args.title)}</title>
<style>
  @page { size: landscape; margin: 12mm; }
  * { box-sizing: border-box; }
  body { font: 9pt/1.35 "Segoe UI", system-ui, sans-serif; color: #111; margin: 0; padding: 16px; }
  h1 { font-size: 14pt; margin: 0 0 2px; }
  p.meta { margin: 0 0 10px; color: #555; }
  table { border-collapse: collapse; width: 100%; }
  th, td { text-align: left; padding: 3px 6px; border-bottom: 0.5pt solid #ccc; vertical-align: middle; }
  th { border-bottom: 1pt solid #333; font-weight: 600; white-space: nowrap; }
  tr.parent td { font-weight: 600; }
  tr.d0.parent td { background: #f1f3f6; }
  tr { break-inside: avoid; }
  thead { display: table-header-group; }
  .chart { width: ${CHART_WIDTH + 12}px; padding: 0 6px; }
  .months, .strip { position: relative; width: ${CHART_WIDTH}px; height: 14px; }
  .months span { position: absolute; top: 0; height: 14px; border-left: 0.5pt solid #999; padding-left: 2px; font-weight: 400; font-size: 7.5pt; overflow: hidden; white-space: nowrap; }
  .strip i { position: absolute; top: 3px; height: 8px; display: block; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  .strip .bar { background: #2447d6; border-radius: 2px; }
  .strip .done { background: #1f8a5b; border-radius: 2px; }
  .strip .sum { background: #333; height: 4px; top: 5px; }
  .strip .ms { width: 8px; background: #111; transform: rotate(45deg); }
  .strip .now { top: -3px; height: 20px; width: 0; border-left: 0.75pt dashed #c77700; }
  @media screen { body { max-width: 1400px; margin: 0 auto; } .hint { background: #fff8e0; padding: 8px 10px; margin-bottom: 12px; border: 1px solid #e5d48a; } }
  @media print { .hint { display: none; } }
</style></head>
<body>
<p class="hint">Use your browser's Print command (Ctrl+P) to print this page or save it as a PDF.</p>
<h1>${escapeXml(args.title)}</h1>
<p class="meta">${shown.length} rows. Printed ${formatDate(fromDay(args.today))}${chart ? `. Chart from ${formatDate(fromDay(min))} to ${formatDate(fromDay(max))}` : ''}.</p>
<table><thead><tr>${head}</tr></thead><tbody>
${body}
</tbody></table>
</body></html>`;
}

/** Opens the printable page in a new window and starts printing. */
export function openPrintView(html: string): boolean {
  const win = window.open('', '_blank');
  if (!win) return false;
  win.document.open();
  win.document.write(html);
  win.document.close();
  win.focus();
  setTimeout(() => win.print(), 300);
  return true;
}
