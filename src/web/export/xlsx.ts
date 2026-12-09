/**
 * Writes an Excel workbook (.xlsx) by hand: one sheet, with the hierarchy
 * carried as row outline levels so it can be collapsed and expanded in Excel.
 *
 * An .xlsx file is a zip of XML parts. Only the parts Excel requires are
 * written; see ECMA-376 part 1 for the format.
 */
import { strToU8, zipSync } from 'fflate';
import { isIsoDate, toDay } from '../../shared/dates';
import type { ExportCell, ExportColumn, ExportTable } from './table';

/** Excel's own limits. */
const MAX_OUTLINE = 7;
const MAX_CELL_TEXT = 32_767;
const MAX_HYPERLINKS = 65_530;
const MAX_INDENT = 15;
/** Excel counts days from 1899-12-30; day numbers here count from 1970-01-01. */
const EXCEL_EPOCH_OFFSET = 25_569;

const NS_MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const NS_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const NS_PKG_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

/** Removes characters XML 1.0 cannot carry (control characters, lone surrogates, U+FFFE/U+FFFF). */
export function stripIllegalXml(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += text[i]! + text[i + 1]!;
        i++;
      }
      continue;
    }
    if (c >= 0xdc00 && c <= 0xdfff) continue;
    if (c === 0x9 || c === 0xa || c === 0xd || (c >= 0x20 && c <= 0xd7ff) || (c >= 0xe000 && c <= 0xfffd)) out += text[i]!;
  }
  return out;
}

export function escapeXml(text: string): string {
  return stripIllegalXml(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    // A bare carriage return would be normalized away by XML parsers.
    .replace(/\r\n?/g, '\n');
}

/** 0 -> A, 25 -> Z, 26 -> AA. */
export function columnLetter(index: number): string {
  let n = index;
  let out = '';
  do {
    out = String.fromCharCode(65 + (n % 26)) + out;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return out;
}

/** The Excel serial number of a 'YYYY-MM-DD' date. */
export function dateSerial(iso: string): number {
  return toDay(iso) + EXCEL_EPOCH_OFFSET;
}

function sheetName(title: string): string {
  const cleaned = stripIllegalXml(title)
    .replace(/[[\]:*?/\\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^'+|'+$/g, '')
    .slice(0, 31)
    .trim();
  return cleaned || 'Structure';
}

// Fonts and number formats as indexes into the style sheet written by stylesXml.
const FONT_NORMAL = 0;
const FONT_BOLD = 1;
const FONT_LINK = 2;
const FONT_BOLD_LINK = 3;
const FMT_GENERAL = 0;
const FMT_PERCENT = 9;
const FMT_DATE = 14;
const FMT_DECIMAL = 2;

/** Hands out cell style ids, one per distinct combination actually used. */
class Styles {
  private ids = new Map<string, number>();
  private xfs: string[] = [];

  constructor() {
    this.get(FONT_NORMAL, FMT_GENERAL, 0, false); // Style 0 must be the default.
  }

  get(font: number, numFmt: number, indent: number, header: boolean, wrap = false): number {
    const key = `${font}|${numFmt}|${indent}|${header ? 1 : 0}|${wrap ? 1 : 0}`;
    let id = this.ids.get(key);
    if (id === undefined) {
      id = this.xfs.length;
      const alignment =
        indent > 0 || wrap || header
          ? `<alignment${indent > 0 ? ` horizontal="left" indent="${indent}"` : ''} vertical="${header ? 'center' : 'top'}"${wrap ? ' wrapText="1"' : ''}/>`
          : '';
      this.xfs.push(
        `<xf numFmtId="${numFmt}" fontId="${font}" fillId="${header ? 2 : 0}" borderId="${header ? 1 : 0}" xfId="0"` +
          `${numFmt ? ' applyNumberFormat="1"' : ''}${font ? ' applyFont="1"' : ''}${header ? ' applyFill="1" applyBorder="1"' : ''}` +
          `${alignment ? ` applyAlignment="1">${alignment}</xf>` : '/>'}`,
      );
      this.ids.set(key, id);
    }
    return id;
  }

  xml(): string {
    return (
      `${XML_HEAD}<styleSheet xmlns="${NS_MAIN}">` +
      '<fonts count="4">' +
      '<font><sz val="11"/><name val="Calibri"/><family val="2"/></font>' +
      '<font><b/><sz val="11"/><name val="Calibri"/><family val="2"/></font>' +
      '<font><u/><sz val="11"/><color rgb="FF0563C1"/><name val="Calibri"/><family val="2"/></font>' +
      '<font><b/><u/><sz val="11"/><color rgb="FF0563C1"/><name val="Calibri"/><family val="2"/></font>' +
      '</fonts>' +
      '<fills count="3">' +
      '<fill><patternFill patternType="none"/></fill>' +
      '<fill><patternFill patternType="gray125"/></fill>' +
      '<fill><patternFill patternType="solid"><fgColor rgb="FFE7EAEE"/><bgColor indexed="64"/></patternFill></fill>' +
      '</fills>' +
      '<borders count="2">' +
      '<border><left/><right/><top/><bottom/><diagonal/></border>' +
      '<border><left/><right/><top/><bottom style="thin"><color rgb="FF8B95A1"/></bottom><diagonal/></border>' +
      '</borders>' +
      '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
      `<cellXfs count="${this.xfs.length}">${this.xfs.join('')}</cellXfs>` +
      '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
      '</styleSheet>'
    );
  }
}

function numberFormat(kind: ExportColumn['kind']): number {
  switch (kind) {
    case 'date':
      return FMT_DATE;
    case 'percent':
      return FMT_PERCENT;
    case 'duration':
      return FMT_DECIMAL;
    default:
      return FMT_GENERAL;
  }
}

function textCell(ref: string, style: number, value: string): string {
  const text = escapeXml(value.length > MAX_CELL_TEXT ? value.slice(0, MAX_CELL_TEXT) : value);
  return `<c r="${ref}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${text}</t></is></c>`;
}

function numberCell(ref: string, style: number, value: number): string {
  return `<c r="${ref}" s="${style}"><v>${value}</v></c>`;
}

export function toXlsx(table: ExportTable): Uint8Array {
  const styles = new Styles();
  const columns = table.columns;
  const lastColumn = columnLetter(Math.max(columns.length, 1) - 1);

  // The link to the issue goes on its key; without a Key column, on its summary.
  let linkColumn = columns.findIndex((c) => c.role === 'key');
  if (linkColumn < 0) linkColumn = columns.findIndex((c) => c.role === 'summary');
  if (linkColumn < 0) linkColumn = columns.findIndex((c) => c.kind === 'text');
  const summaryColumn = columns.findIndex((c) => c.role === 'summary');

  const headerStyle = styles.get(FONT_BOLD, FMT_GENERAL, 0, true);
  const sheetRows: string[] = [];
  sheetRows.push(
    `<row r="1" spans="1:${Math.max(columns.length, 1)}" ht="20" customHeight="1">` +
      columns.map((c, i) => textCell(`${columnLetter(i)}1`, headerStyle, c.title)).join('') +
      '</row>',
  );

  const relIds = new Map<string, string>();
  const hyperlinks: string[] = [];
  let deepest = 0;

  table.rows.forEach((row, r) => {
    const rowNumber = r + 2;
    const level = Math.min(Math.max(row.depth, 0), MAX_OUTLINE);
    deepest = Math.max(deepest, level);
    const bold = row.hasChildren || row.kind === 'folder' || row.kind === 'group';
    let cells = '';
    columns.forEach((column, c) => {
      const value: ExportCell = row.cells[c] ?? null;
      if (value === null || value === '') return;
      const ref = `${columnLetter(c)}${rowNumber}`;
      const linked = c === linkColumn && row.url !== undefined && hyperlinks.length < MAX_HYPERLINKS;
      const font = linked ? (bold ? FONT_BOLD_LINK : FONT_LINK) : bold ? FONT_BOLD : FONT_NORMAL;
      // Indentation shows the hierarchy in the summary without putting spaces into its text.
      const indent = c === summaryColumn ? Math.min(Math.max(row.depth, 0), MAX_INDENT) : 0;
      if (typeof value === 'number') {
        if (!Number.isFinite(value)) return;
        cells += numberCell(ref, styles.get(font, numberFormat(column.kind), indent, false), value);
      } else if (column.kind === 'date' && isIsoDate(value)) {
        cells += numberCell(ref, styles.get(font, FMT_DATE, indent, false), dateSerial(value));
      } else {
        cells += textCell(ref, styles.get(font, FMT_GENERAL, indent, false, value.includes('\n')), value);
      }
      if (linked) {
        let id = relIds.get(row.url!);
        if (!id) {
          id = `rId${relIds.size + 1}`;
          relIds.set(row.url!, id);
        }
        hyperlinks.push(`<hyperlink ref="${ref}" r:id="${id}"/>`);
      }
    });
    sheetRows.push(`<row r="${rowNumber}"${level > 0 ? ` outlineLevel="${level}"` : ''}>${cells}</row>`);
  });

  const cols = columns.length
    ? `<cols>${columns
        .map((c, i) => `<col min="${i + 1}" max="${i + 1}" width="${Math.max(4, Math.min(120, c.width)) + 0.71}" customWidth="1"/>`)
        .join('')}</cols>`
    : '';
  const sheet =
    `${XML_HEAD}<worksheet xmlns="${NS_MAIN}" xmlns:r="${NS_REL}">` +
    // Parents sit above their children, so the expand/collapse buttons belong on the parent's row.
    '<sheetPr><outlinePr summaryBelow="0"/></sheetPr>' +
    `<dimension ref="A1:${lastColumn}${table.rows.length + 1}"/>` +
    '<sheetViews><sheetView workbookViewId="0">' +
    '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>' +
    '<selection pane="bottomLeft" activeCell="A2" sqref="A2"/>' +
    '</sheetView></sheetViews>' +
    `<sheetFormatPr defaultRowHeight="15"${deepest > 0 ? ` outlineLevelRow="${deepest}"` : ''}/>` +
    cols +
    `<sheetData>${sheetRows.join('')}</sheetData>` +
    (hyperlinks.length ? `<hyperlinks>${hyperlinks.join('')}</hyperlinks>` : '') +
    '</worksheet>';

  const files: Record<string, Uint8Array> = {
    '[Content_Types].xml': strToU8(
      `${XML_HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
        '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
        '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
        '</Types>',
    ),
    '_rels/.rels': strToU8(
      `${XML_HEAD}<Relationships xmlns="${NS_PKG_REL}">` +
        `<Relationship Id="rId1" Type="${NS_REL}/officeDocument" Target="xl/workbook.xml"/>` +
        '</Relationships>',
    ),
    'xl/workbook.xml': strToU8(
      `${XML_HEAD}<workbook xmlns="${NS_MAIN}" xmlns:r="${NS_REL}">` +
        '<bookViews><workbookView/></bookViews>' +
        `<sheets><sheet name="${escapeXml(sheetName(table.title))}" sheetId="1" r:id="rId1"/></sheets>` +
        '</workbook>',
    ),
    'xl/_rels/workbook.xml.rels': strToU8(
      `${XML_HEAD}<Relationships xmlns="${NS_PKG_REL}">` +
        `<Relationship Id="rId1" Type="${NS_REL}/worksheet" Target="worksheets/sheet1.xml"/>` +
        `<Relationship Id="rId2" Type="${NS_REL}/styles" Target="styles.xml"/>` +
        '</Relationships>',
    ),
    'xl/styles.xml': strToU8(styles.xml()),
    'xl/worksheets/sheet1.xml': strToU8(sheet),
  };
  if (relIds.size) {
    files['xl/worksheets/_rels/sheet1.xml.rels'] = strToU8(
      `${XML_HEAD}<Relationships xmlns="${NS_PKG_REL}">` +
        [...relIds]
          .map(([url, id]) => `<Relationship Id="${id}" Type="${NS_REL}/hyperlink" Target="${escapeXml(url)}" TargetMode="External"/>`)
          .join('') +
        '</Relationships>',
    );
  }
  return zipSync(files, { level: 6 });
}
