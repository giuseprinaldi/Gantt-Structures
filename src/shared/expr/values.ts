/**
 * Value model of the formula language and the conversion rules every operator
 * and function shares (text form, number form, truthiness, equality, ordering).
 */

export interface ExprError {
  error: string;
  code?: string;
}

/** A structured value such as a user or a version. Properties are read case-insensitively. */
export interface ExprItem {
  readonly [prop: string]: unknown;
}

/** A function value: a lambda, or a function defined with WITH. `row` is the row it is called for. */
export class ExprLambda {
  readonly params: readonly string[];
  readonly call: (args: ExprValue[], row: string) => ExprValue;
  constructor(params: readonly string[], call: (args: ExprValue[], row: string) => ExprValue) {
    this.params = params;
    this.call = call;
  }
}

export type ExprValue = number | string | undefined | ExprValue[] | ExprItem | ExprError | ExprLambda;

class ErrorValue implements ExprError {
  readonly error: string;
  readonly code?: string;
  constructor(error: string, code?: string) {
    this.error = error;
    if (code !== undefined) this.code = code;
  }
}

export function err(message: string, code?: string): ExprError {
  return new ErrorValue(message, code);
}

export function isError(v: ExprValue): v is ExprError {
  if (v instanceof ErrorValue) return true;
  if (typeof v !== 'object' || v === null || Array.isArray(v) || v instanceof ExprLambda) return false;
  // A plain `{ error: '...' }` handed in by a host also counts.
  const keys = Object.keys(v);
  return (
    typeof (v as { error?: unknown }).error === 'string' &&
    keys.length <= 2 &&
    keys.every((k) => k === 'error' || k === 'code')
  );
}

export function isItem(v: ExprValue): v is ExprItem {
  return typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof ExprLambda) && !isError(v);
}

/** Brings an arbitrary host value into the value model. */
export function normalize(raw: unknown): ExprValue {
  if (raw === null || raw === undefined) return undefined;
  switch (typeof raw) {
    case 'number':
      return Number.isNaN(raw) ? undefined : raw;
    case 'string':
      return raw;
    case 'boolean':
      return raw ? 1 : 0;
    case 'bigint':
      return Number(raw);
    case 'object':
      if (raw instanceof Date) return Number.isNaN(raw.getTime()) ? undefined : raw.getTime();
      if (Array.isArray(raw)) return raw.map(normalize);
      return raw as ExprItem;
    default:
      return undefined;
  }
}

const ITEM_TEXT_PROPS = ['name', 'key', 'displayName', 'summary', 'id', 'value', 'title'];

export function itemText(item: ExprItem): string {
  for (const prop of ITEM_TEXT_PROPS) {
    const v = item[prop];
    if (typeof v === 'string' && v !== '') return v;
    if (typeof v === 'number') return numberText(v);
  }
  return '';
}

export function numberText(n: number): string {
  if (!Number.isFinite(n)) return String(n);
  if (Number.isInteger(n)) return String(n);
  // 15 significant digits hides binary floating point noise (0.1 + 0.2 -> 0.3).
  return String(Number(n.toPrecision(15)));
}

export function toText(v: ExprValue): string {
  if (v === undefined) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number') return numberText(v);
  if (Array.isArray(v)) return v.map(toText).join(', ');
  if (v instanceof ExprLambda) return '';
  if (isError(v)) return `#ERROR: ${v.error}`;
  return itemText(v);
}

/** Lenient text-to-number conversion: accepts thousands separators and surrounding space. */
export function parseNumber(text: string): number | undefined {
  let s = text.trim();
  if (s === '') return undefined;
  if (/^[+-]?\d{1,3}(,\d{3})+(\.\d+)?$/.test(s)) s = s.replace(/,/g, '');
  if (!/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(s)) return undefined;
  const n = Number(s);
  return Number.isFinite(n) ? n : undefined;
}

export function toNumber(v: ExprValue): number | undefined {
  if (typeof v === 'number') return v;
  if (typeof v === 'string') return parseNumber(v);
  if (Array.isArray(v)) return v.length === 1 ? toNumber(v[0]) : undefined;
  if (v === undefined || v instanceof ExprLambda || isError(v)) return undefined;
  return parseNumber(itemText(v));
}

export function isTruthy(v: ExprValue): boolean {
  if (v === undefined) return false;
  if (typeof v === 'number') return v !== 0;
  if (typeof v === 'string') return v.trim() !== '';
  if (Array.isArray(v)) return v.length > 0;
  if (isError(v)) return false;
  return true;
}

/**
 * Operand of an arithmetic operator: falsy non-numbers count as 0, numeric text
 * converts, anything else is an error.
 */
export function arithmetic(v: ExprValue): number | ExprError {
  if (typeof v === 'number') return v;
  if (isError(v)) return v;
  if (!isTruthy(v)) return 0;
  const n = toNumber(v);
  if (n === undefined) return err(`"${clip(toText(v))}" is not a number`, 'NOT_A_NUMBER');
  return n;
}

function clip(text: string): string {
  return text.length > 40 ? `${text.slice(0, 37)}...` : text;
}

/** Folding used when comparing text: trimmed, case-insensitive, accents ignored. */
export function textKey(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '');
}

function numbersEqual(a: number, b: number): boolean {
  if (a === b) return true;
  const scale = Math.max(Math.abs(a), Math.abs(b));
  return Math.abs(a - b) <= scale * 1e-12;
}

function identity(v: ExprItem): string | undefined {
  const id = v['id'];
  return typeof id === 'string' || typeof id === 'number' ? String(id) : undefined;
}

export function valuesEqual(a: ExprValue, b: ExprValue): boolean {
  if (a === undefined || b === undefined) return a === b;
  if (typeof a === 'number' && typeof b === 'number') return numbersEqual(a, b);
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((x, i) => valuesEqual(x, b[i]));
  }
  if (typeof a === 'number' || typeof b === 'number') {
    const na = toNumber(a);
    const nb = toNumber(b);
    if (na !== undefined && nb !== undefined) return numbersEqual(na, nb);
  }
  if (isItem(a) && isItem(b)) {
    const ia = identity(a);
    const ib = identity(b);
    if (ia !== undefined && ib !== undefined) return ia === ib;
  }
  return textKey(toText(a)) === textKey(toText(b));
}

/** Total order used by <, >, sorting and MIN/MAX: numeric when both sides are numeric, else by text. */
export function compareValues(a: ExprValue, b: ExprValue): number {
  if (a === undefined || b === undefined) return a === b ? 0 : a === undefined ? 1 : -1;
  const na = toNumber(a);
  const nb = toNumber(b);
  if (na !== undefined && nb !== undefined) return na < nb ? -1 : na > nb ? 1 : 0;
  const ta = textKey(toText(a));
  const tb = textKey(toText(b));
  return ta < tb ? -1 : ta > tb ? 1 : 0;
}

/** A key under which equal values collide; used for distinct/unique. */
export function valueKey(v: ExprValue): string {
  if (v === undefined) return 'u';
  if (typeof v === 'number') return `n:${v}`;
  if (typeof v === 'string') {
    const n = parseNumber(v);
    return n !== undefined ? `n:${n}` : `s:${textKey(v)}`;
  }
  if (Array.isArray(v)) return `a:[${v.map(valueKey).join('|')}]`;
  if (isItem(v)) return `s:${textKey(itemText(v))}`;
  return 'x';
}

/** Case- and separator-insensitive property read; maps and flattens over arrays. */
export function getProperty(target: ExprValue, name: string): ExprValue {
  if (target === undefined) return undefined;
  if (isError(target)) return target;
  if (Array.isArray(target)) {
    const out: ExprValue[] = [];
    for (const element of target) {
      const v = getProperty(element, name);
      if (v === undefined) continue;
      if (isError(v)) return v;
      if (Array.isArray(v)) out.push(...v);
      else out.push(v);
    }
    return out;
  }
  if (!isItem(target)) return undefined;
  if (Object.prototype.hasOwnProperty.call(target, name)) return normalize(target[name]);
  const wanted = propKey(name);
  for (const key of Object.keys(target)) {
    if (propKey(key) === wanted) return normalize(target[key]);
  }
  return undefined;
}

function propKey(name: string): string {
  return name.toLowerCase().replace(/[\s_]/g, '');
}
