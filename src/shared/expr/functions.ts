/**
 * The built-in function library. Functions never throw for bad input: they
 * return an error value (or `undefined` where "no result" is the natural answer).
 */
import {
  CALENDAR_SCALE,
  JIRA_SCALE,
  MS_DAY,
  MS_HOUR,
  MS_MINUTE,
  MS_SECOND,
  dateAdd,
  dateSet,
  daysBetween,
  endOfMonth,
  escapeRegex,
  formatDateTime,
  formatDuration,
  isoWeek,
  isoWeekday,
  makeDate,
  monthsBetween,
  parseDateText,
  parseDateTimeWithPattern,
  parseDurationText,
  parseUnit,
  startOfMonth,
  truncateTime,
} from './datetime';
import type { ExprHost } from './host';
import {
  ExprLambda,
  arithmetic,
  compareValues,
  err,
  getProperty,
  isError,
  isItem,
  isTruthy,
  normalize,
  textKey,
  toNumber,
  toText,
  valueKey,
  valuesEqual,
} from './values';
import type { ExprError, ExprValue } from './values';

export interface FnContext {
  host: ExprHost;
  row: string;
}

type Thunk = () => ExprValue;
type EagerFn = (args: ExprValue[], ctx: FnContext) => ExprValue;
type LazyFn = (args: Thunk[], ctx: FnContext) => ExprValue;

export type FnDef = { lazy: false; fn: EagerFn } | { lazy: true; fn: LazyFn };

export const FUNCTIONS = new Map<string, FnDef>();

function def(names: string | string[], fn: EagerFn): void {
  for (const name of Array.isArray(names) ? names : [names]) FUNCTIONS.set(name, { lazy: false, fn });
}

function lazy(name: string, fn: LazyFn): void {
  FUNCTIONS.set(name, { lazy: true, fn });
}

// ---------------------------------------------------------------------------
// Argument helpers
// ---------------------------------------------------------------------------

/** Treats a scalar as a one-element array and `undefined` as an empty one. */
function list(v: ExprValue): ExprValue[] {
  if (Array.isArray(v)) return v;
  return v === undefined ? [] : [v];
}

/** Flattens varargs so that `F(1, 2, 3)` and `F(array)` mean the same. */
function spread(args: ExprValue[]): ExprValue[] {
  const out: ExprValue[] = [];
  for (const a of args) {
    if (Array.isArray(a)) out.push(...a);
    else out.push(a);
  }
  return out;
}

function numbers(values: ExprValue[]): number[] | ExprError {
  const out: number[] = [];
  for (const v of values) {
    if (v === undefined) continue;
    const n = arithmetic(v);
    if (typeof n !== 'number') return n;
    out.push(n);
  }
  return out;
}

/** A required numeric argument; `undefined` stays `undefined` so callers can return it. */
function num(v: ExprValue): number | undefined | ExprError {
  if (v === undefined) return undefined;
  const n = arithmetic(v);
  return n;
}

function int(v: ExprValue, fallback: number): number {
  const n = toNumber(v);
  return n === undefined ? fallback : Math.trunc(n);
}

function call(fn: ExprValue, args: ExprValue[], ctx: FnContext): ExprValue {
  if (!(fn instanceof ExprLambda)) return err('Expected a function, e.g. x -> x * 2 or an expression using $');
  return fn.call(args, ctx.row);
}

/** Wraps a numeric function of one argument. */
function math(names: string | string[], fn: (n: number) => number | ExprError): void {
  def(names, ([v]) => {
    const n = num(v);
    if (typeof n !== 'number') return n;
    const r = fn(n);
    return typeof r === 'number' && !Number.isFinite(r) ? err('Result is not a finite number') : r;
  });
}

function roundTo(value: number, places: number): number {
  const sign = value < 0 ? -1 : 1;
  const shifted = Number(`${Math.abs(value)}e${places}`);
  if (!Number.isFinite(shifted)) return value;
  return sign * Number(`${Math.round(shifted)}e${-places}`);
}

// ---------------------------------------------------------------------------
// Pattern matching (MATCH, CASE, REPLACE, SEARCH)
// ---------------------------------------------------------------------------

/**
 * Three pattern kinds: `/regex/` (partial, case-insensitive), wildcard (any
 * pattern containing `*`), and exact text. `whole` requires the entire value to
 * match, as MATCH and CASE do; REPLACE and SEARCH look for the pattern inside.
 */
function patternRegex(pattern: string, whole: boolean, global: boolean): RegExp | ExprError {
  const flags = `${global ? 'g' : ''}is`;
  const p = pattern.trim();
  if (p.length >= 2 && p.startsWith('/') && p.endsWith('/')) {
    try {
      return new RegExp(p.slice(1, -1), flags);
    } catch {
      return err(`Invalid regular expression ${p}`);
    }
  }
  const body = p.includes('*') ? p.split('*').map(escapeRegex).join('.*') : escapeRegex(p);
  return new RegExp(whole ? `^\\s*${body}\\s*$` : body, flags);
}

function matches(value: ExprValue, pattern: ExprValue): boolean | ExprError {
  if (pattern === undefined) return value === undefined;
  if (typeof pattern === 'number') return valuesEqual(value, pattern);
  const re = patternRegex(toText(pattern), true, false);
  if (!(re instanceof RegExp)) return re;
  const texts = Array.isArray(value) ? value.map(toText) : [toText(value)];
  return texts.some((t) => re.test(stripAccents(t)) || re.test(t));
}

function stripAccents(text: string): string {
  return text.normalize('NFD').replace(/[̀-ͯ]/g, '');
}

// ---------------------------------------------------------------------------
// Conditional
// ---------------------------------------------------------------------------

lazy('IF', (args) => {
  let i = 0;
  for (; i + 1 < args.length; i += 2) {
    const cond = args[i]!();
    if (isError(cond)) return cond;
    if (isTruthy(cond)) return args[i + 1]!();
  }
  return i < args.length ? args[i]!() : undefined;
});

lazy('CASE', (args) => {
  if (args.length === 0) return undefined;
  const value = args[0]!();
  if (isError(value)) return value;
  let i = 1;
  for (; i + 1 < args.length; i += 2) {
    const pattern = args[i]!();
    if (isError(pattern)) return pattern;
    const hit = matches(value, pattern);
    if (typeof hit !== 'boolean') return hit;
    if (hit) return args[i + 1]!();
  }
  return i < args.length ? args[i]!() : undefined;
});

lazy('CHOOSE', (args) => {
  if (args.length === 0) return undefined;
  const index = args[0]!();
  if (isError(index)) return index;
  const n = toNumber(index);
  if (n === undefined || n < 1 || n >= args.length) return undefined;
  return args[Math.trunc(n)]!();
});

lazy('DEFAULT', (args) => {
  for (const arg of args) {
    const v = arg();
    if (v !== undefined) return v;
  }
  return undefined;
});

lazy('DEFINED', (args) => {
  const v = args[0]?.();
  if (isError(v)) return v;
  return v === undefined ? 0 : 1;
});

lazy('IFERR', (args) => {
  for (const arg of args) {
    const v = arg();
    if (!isError(v)) return v;
  }
  return undefined;
});

lazy('ISERR', (args) => {
  const v = args[0]?.();
  if (!isError(v)) return 0;
  const code = args[1]?.();
  if (code === undefined) return 1;
  return v.code !== undefined && textKey(v.code) === textKey(toText(code)) ? 1 : 0;
});

// ---------------------------------------------------------------------------
// Arrays
// ---------------------------------------------------------------------------

def('ARRAY', (args) => args);
def('IS_ARRAY', ([v]) => (Array.isArray(v) ? 1 : 0));
def('IS_EMPTY', ([v]) => (isTruthy(v) ? 0 : 1));
def('SIZE', ([v]) => list(v).length);
def('FIRST', ([v]) => list(v)[0]);
def('LAST', ([v]) => list(v).at(-1));
def('REVERSE', ([v]) => [...list(v)].reverse());
def('COMPACT', ([v]) => list(v).filter((x) => x !== undefined));
def('FLATTEN', ([v]) => spread(list(v)));
def('RECURSIVE_FLATTEN', ([v]) => {
  const out: ExprValue[] = [];
  const walk = (x: ExprValue): void => {
    if (Array.isArray(x)) x.forEach(walk);
    else out.push(x);
  };
  walk(list(v));
  return out;
});
def('MERGE_ARRAYS', (args) => spread(args.map(list)));

def('UNIQUE', ([v]) => {
  const seen = new Set<string>();
  return list(v).filter((x) => {
    const key = valueKey(x);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
});

def('WITHOUT', ([v, x]) => list(v).filter((e) => !valuesEqual(e, x)));

def('GET', ([target, key]) => {
  if (target === undefined || key === undefined) return undefined;
  if (Array.isArray(target)) {
    if (typeof key === 'number') {
      const i = Math.trunc(key);
      return target[i < 0 ? target.length + i : i];
    }
    // A key-value map, as produced by GROUP: look the entry up by its key.
    for (const entry of target) {
      if (isItem(entry) && valuesEqual(normalize(entry['key']), key)) {
        return normalize(entry['elements'] ?? entry['value']);
      }
    }
    return undefined;
  }
  return getProperty(target, toText(key));
});

def('ACCESS', ([target, name]) => (name === undefined ? undefined : getProperty(target, toText(name))));

def('CONTAINS', ([haystack, needle]) => {
  if (typeof haystack === 'string') return textKey(haystack).includes(textKey(toText(needle))) ? 1 : 0;
  const have = list(haystack);
  // A multi-valued needle (e.g. fix versions) is contained when each of its values is.
  if (Array.isArray(needle)) return needle.every((x) => have.some((e) => valuesEqual(e, x))) ? 1 : 0;
  return have.some((e) => valuesEqual(e, needle)) ? 1 : 0;
});
def('CONTAINS_ALL', ([a, b]) => {
  const have = list(a);
  return list(b).every((x) => have.some((e) => valuesEqual(e, x))) ? 1 : 0;
});
def('CONTAINS_ANY', ([a, b]) => {
  const have = list(a);
  return list(b).some((x) => have.some((e) => valuesEqual(e, x))) ? 1 : 0;
});

def('INDEX_OF', ([a, x]) => {
  const i = list(a).findIndex((e) => valuesEqual(e, x));
  return i < 0 ? undefined : i;
});
def('LAST_INDEX_OF', ([a, x]) => {
  const i = list(a).findLastIndex((e) => valuesEqual(e, x));
  return i < 0 ? undefined : i;
});

def('SUBARRAY', ([a, from, to]) => {
  const items = list(a);
  return items.slice(int(from, 0), to === undefined ? undefined : int(to, items.length));
});

def('SEQUENCE', ([from, to, step]) => {
  const a = toNumber(from);
  const b = toNumber(to);
  if (a === undefined || b === undefined) return undefined;
  const s = toNumber(step) ?? (b >= a ? 1 : -1);
  if (s === 0 || (b - a) / s < 0) return err('SEQUENCE step does not lead from start to end');
  if (Math.abs((b - a) / s) > 100_000) return err('SEQUENCE is too long');
  const out: number[] = [];
  for (let x = a; s > 0 ? x <= b : x >= b; x += s) out.push(x);
  return out;
});

def('JOIN', ([a, separator, open, close]) => {
  const sep = separator === undefined ? ', ' : toText(separator);
  const texts = list(a)
    .filter((x) => x !== undefined)
    .map(toText);
  return `${toText(open)}${texts.join(sep)}${toText(close)}`;
});

def('FILTER', ([a, fn], ctx) => {
  const out: ExprValue[] = [];
  for (const x of list(a)) {
    const keep = call(fn, [x], ctx);
    if (isError(keep)) return keep;
    if (isTruthy(keep)) out.push(x);
  }
  return out;
});

def('MAP', ([a, fn], ctx) => {
  const out: ExprValue[] = [];
  for (const x of list(a)) {
    const v = call(fn, [x], ctx);
    if (isError(v)) return v;
    out.push(v);
  }
  return out;
});

def('REDUCE', ([a, fn, initial], ctx) => {
  const items = list(a);
  let acc = initial;
  let start = 0;
  if (initial === undefined && items.length > 0) {
    acc = items[0];
    start = 1;
  }
  for (let i = start; i < items.length; i++) {
    acc = call(fn, [acc, items[i]], ctx);
    if (isError(acc)) return acc;
  }
  return acc;
});

def('GROUP', ([a, fn], ctx) => {
  const groups = new Map<string, { key: ExprValue; elements: ExprValue[] }>();
  for (const x of list(a)) {
    const key = call(fn, [x], ctx);
    if (isError(key)) return key;
    const id = valueKey(key);
    let group = groups.get(id);
    if (!group) groups.set(id, (group = { key, elements: [] }));
    group.elements.push(x);
  }
  return [...groups.values()];
});

function quantifier(name: string, decide: (hits: number, total: number) => boolean): void {
  def(name, ([a, fn], ctx) => {
    const items = list(a);
    let hits = 0;
    for (const x of items) {
      const v = fn === undefined ? x : call(fn, [x], ctx);
      if (isError(v)) return v;
      if (isTruthy(v)) hits++;
    }
    return decide(hits, items.length) ? 1 : 0;
  });
}
quantifier('ANY', (hits) => hits > 0);
quantifier('ALL', (hits, total) => hits === total);
quantifier('NONE', (hits) => hits === 0);

def('INDEXES', ([a, fn], ctx) => {
  const out: number[] = [];
  const items = list(a);
  for (let i = 0; i < items.length; i++) {
    const v = call(fn, [items[i]], ctx);
    if (isError(v)) return v;
    if (isTruthy(v)) out.push(i);
  }
  return out;
});

def('SORT', ([a, comparator], ctx) => {
  const items = [...list(a)];
  if (comparator === undefined) return items.sort(compareValues);
  let failure: ExprValue;
  items.sort((x, y) => {
    const r = call(comparator, [x, y], ctx);
    if (isError(r)) failure = r;
    return toNumber(r) ?? 0;
  });
  return failure ?? items;
});

def('SORT_BY', ([a, fn], ctx) => {
  const keyed: { value: ExprValue; key: ExprValue }[] = [];
  for (const value of list(a)) {
    const key = call(fn, [value], ctx);
    if (isError(key)) return key;
    keyed.push({ value, key });
  }
  return keyed.sort((x, y) => compareValues(x.key, y.key)).map((k) => k.value);
});

function extremeBy(name: string, direction: 1 | -1): void {
  def(name, ([a, fn], ctx) => {
    let best: ExprValue;
    let bestKey: ExprValue;
    for (const value of list(a)) {
      const key = call(fn, [value], ctx);
      if (isError(key)) return key;
      if (key === undefined) continue;
      if (bestKey === undefined || compareValues(key, bestKey) * direction < 0) {
        best = value;
        bestKey = key;
      }
    }
    return best;
  });
}
extremeBy('UMIN_BY', 1);
extremeBy('UMAX_BY', -1);

// ---------------------------------------------------------------------------
// Numeric and statistical
// ---------------------------------------------------------------------------

math('ABS', Math.abs);
math(['CEILING', 'CEIL'], Math.ceil);
math('FLOOR', Math.floor);
math('SQR', (n) => n * n);
math('SQRT', (n) => (n < 0 ? err('SQRT of a negative number') : Math.sqrt(n)));
math('LN', (n) => (n <= 0 ? err('LN of a non-positive number') : Math.log(n)));
math('LOG10', (n) => (n <= 0 ? err('LOG10 of a non-positive number') : Math.log10(n)));
math('SIGN', Math.sign);

def('LOG', ([v, base]) => {
  const n = num(v);
  if (typeof n !== 'number') return n;
  const b = toNumber(base) ?? 10;
  if (n <= 0 || b <= 0 || b === 1) return err('LOG needs a positive number and a valid base');
  return Math.log(n) / Math.log(b);
});

def('ROUND', ([v, places]) => {
  const n = num(v);
  if (typeof n !== 'number') return n;
  return roundTo(n, int(places, 0));
});

def('MOD', ([a, b]) => {
  const x = num(a);
  const y = num(b);
  if (typeof x !== 'number') return x;
  if (typeof y !== 'number') return y;
  if (y === 0) return err('Division by zero', 'DIV_BY_ZERO');
  return x % y;
});

def('POW', ([a, b]) => {
  const x = num(a);
  const y = num(b);
  if (typeof x !== 'number') return x;
  if (typeof y !== 'number') return y;
  const r = x ** y;
  return Number.isFinite(r) ? r : err('Result is not a finite number');
});

def('NUMBER', ([v, fallback]) => toNumber(v) ?? fallback);

function stat(names: string | string[], fn: (values: number[]) => ExprValue): void {
  def(names, (args) => {
    const values = numbers(spread(args));
    return Array.isArray(values) ? fn(values) : values;
  });
}

function percentile(sorted: number[], p: number): number | undefined {
  if (sorted.length === 0) return undefined;
  const rank = Math.min(Math.max(p, 0), 1) * (sorted.length - 1);
  const low = Math.floor(rank);
  const high = Math.ceil(rank);
  return sorted[low]! + (sorted[high]! - sorted[low]!) * (rank - low);
}

/** Exposed for the aggregate forms MEDIAN{}, PERCENTILE{}, QUARTILE1{}, QUARTILE3{}. */
export function percentileOf(values: number[], p: number): number | undefined {
  return percentile([...values].sort((a, b) => a - b), p);
}

stat('SUM', (v) => v.reduce((a, b) => a + b, 0));
stat('MUL', (v) => v.reduce((a, b) => a * b, 1));
stat(['AVERAGE', 'AVG'], (v) => (v.length ? v.reduce((a, b) => a + b, 0) / v.length : undefined));
stat('MIN', (v) => (v.length ? v.reduce((a, b) => (b < a ? b : a)) : undefined));
stat('MAX', (v) => (v.length ? v.reduce((a, b) => (b > a ? b : a)) : undefined));
stat('MEDIAN', (v) => percentileOf(v, 0.5));

def('COUNT', (args) => spread(args).filter((x) => x !== undefined).length);

def('PERCENTILE', ([a, p]) => {
  const values = numbers(list(a));
  if (!Array.isArray(values)) return values;
  const fraction = toNumber(p);
  if (fraction === undefined) return err('PERCENTILE needs a fraction between 0 and 1');
  return percentileOf(values, fraction > 1 ? fraction / 100 : fraction);
});

def('QUARTILE', ([a, q]) => {
  const values = numbers(list(a));
  if (!Array.isArray(values)) return values;
  const n = toNumber(q);
  if (n === undefined || n < 0 || n > 4) return err('QUARTILE needs a quartile number from 0 to 4');
  return percentileOf(values, n / 4);
});

function deviation(name: string, sample: boolean): void {
  stat(name, (v) => {
    const n = v.length - (sample ? 1 : 0);
    if (n <= 0) return undefined;
    const mean = v.reduce((a, b) => a + b, 0) / v.length;
    return Math.sqrt(v.reduce((a, b) => a + (b - mean) ** 2, 0) / n);
  });
}
deviation('STDEV', true);
deviation('STDEVP', false);

function universalExtreme(name: string, direction: 1 | -1): void {
  def(name, (args) => {
    let best: ExprValue;
    for (const v of spread(args)) {
      if (v === undefined) continue;
      if (best === undefined || compareValues(v, best) * direction < 0) best = v;
    }
    return best;
  });
}
universalExtreme('UMIN', 1);
universalExtreme('UMAX', -1);

// ---------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------

def('CONCAT', (args) => args.map(toText).join(''));
def('TEXT', ([v]) => (v === undefined ? undefined : toText(v)));
def('LEN', ([v]) => toText(v).length);
def('LOWER', ([v]) => (v === undefined ? undefined : toText(v).toLowerCase()));
def('UPPER', ([v]) => (v === undefined ? undefined : toText(v).toUpperCase()));
def('TRIM', ([v]) => (v === undefined ? undefined : toText(v).trim()));
def('LEFT', ([v, n]) => toText(v).slice(0, Math.max(0, int(n, 1))));
def('RIGHT', ([v, n]) => {
  const text = toText(v);
  const count = Math.max(0, int(n, 1));
  return count === 0 ? '' : text.slice(-count);
});
def('MID', ([v, start, count]) => {
  const text = toText(v);
  const from = Math.max(0, int(start, 1) - 1);
  return count === undefined ? text.slice(from) : text.slice(from, from + Math.max(0, int(count, 0)));
});
def('SUBSTRING', ([v, from, to]) => {
  const text = toText(v);
  return text.slice(Math.max(0, int(from, 0)), to === undefined ? undefined : Math.max(0, int(to, text.length)));
});
def('REPEAT', ([v, n]) => {
  const count = Math.max(0, int(n, 0));
  const text = toText(v);
  if (text.length * count > 100_000) return err('REPEAT result is too long');
  return text.repeat(count);
});
def('EXACT', ([a, b]) => (toText(a) === toText(b) ? 1 : 0));
def('SPLIT', ([v, separator]) => {
  if (v === undefined) return [];
  const text = toText(v);
  if (separator === undefined) return text.split(/\s*,\s*/).filter((s) => s !== '');
  const re = patternRegex(toText(separator), false, true);
  return re instanceof RegExp ? text.split(re) : re;
});

def('MATCH', ([value, pattern]) => {
  const hit = matches(value, pattern);
  return typeof hit === 'boolean' ? (hit ? 1 : 0) : hit;
});

def('SEARCH', ([pattern, value, start]) => {
  if (pattern === undefined || value === undefined) return undefined;
  const re = patternRegex(toText(pattern), false, false);
  if (!(re instanceof RegExp)) return re;
  const from = Math.max(0, int(start, 0));
  const m = re.exec(toText(value).slice(from));
  return m ? m.index + from : undefined;
});

def('REPLACE', ([value, pattern, replacement]) => {
  if (value === undefined) return undefined;
  if (pattern === undefined) return toText(value);
  const re = patternRegex(toText(pattern), false, true);
  if (!(re instanceof RegExp)) return re;
  const with_ = toText(replacement);
  return toText(value).replace(re, () => with_);
});

def('REPLACE_AT', ([value, index, count, replacement]) => {
  const text = toText(value);
  const from = Math.min(Math.max(0, int(index, 0)), text.length);
  const n = Math.max(0, int(count, 0));
  return text.slice(0, from) + toText(replacement) + text.slice(from + n);
});

def('URL_ENCODE', ([v]) => encodeURIComponent(toText(v)));
def('URL_DECODE', ([v]) => {
  try {
    return decodeURIComponent(toText(v));
  } catch {
    return err('Text is not valid URL encoding');
  }
});

// ---------------------------------------------------------------------------
// Dates and times
// ---------------------------------------------------------------------------

/** A date argument: a number is taken as epoch milliseconds, text is parsed. */
function date(v: ExprValue): number | undefined | ExprError {
  if (v === undefined) return undefined;
  if (typeof v === 'number') return v;
  if (isError(v)) return v;
  const text = toText(v);
  if (text.trim() === '') return undefined;
  return parseDateText(text) ?? err(`"${text}" is not a date`, 'NOT_A_DATE');
}

/** Wraps a function of one date. */
function dateFn(names: string | string[], fn: (ms: number) => ExprValue): void {
  def(names, ([v]) => {
    const d = date(v);
    return typeof d === 'number' ? fn(d) : d;
  });
}

/** Wraps a function of two dates. */
function dateDiff(name: string, fn: (from: number, to: number) => number): void {
  def(name, ([a, b]) => {
    const from = date(a);
    const to = date(b);
    if (typeof from !== 'number') return from;
    if (typeof to !== 'number') return to;
    return fn(from, to);
  });
}

def('NOW', (_args, ctx) => ctx.host.now());
def('TODAY', (_args, ctx) => truncateTime(ctx.host.now()));
dateFn('DATE', truncateTime);
dateFn('DATETIME', (ms) => ms);
dateFn('TRUNCATE_TIME', truncateTime);
dateFn('TRUNCATE_TO_HOURS', (ms) => new Date(ms).setMinutes(0, 0, 0));
dateFn('TRUNCATE_TO_MINUTES', (ms) => new Date(ms).setSeconds(0, 0));
dateFn('TRUNCATE_TO_SECONDS', (ms) => new Date(ms).setMilliseconds(0));
dateFn('YEAR', (ms) => new Date(ms).getFullYear());
dateFn('MONTH', (ms) => new Date(ms).getMonth() + 1);
dateFn('DAY', (ms) => new Date(ms).getDate());
dateFn('HOUR', (ms) => new Date(ms).getHours());
dateFn('MINUTE', (ms) => new Date(ms).getMinutes());
dateFn('SECOND', (ms) => new Date(ms).getSeconds());
dateFn('WEEKDAY', isoWeekday);
dateFn('WEEKNUM', isoWeek);
dateFn('START_OF_MONTH', startOfMonth);
dateFn('END_OF_MONTH', endOfMonth);

dateDiff('DAYS_BETWEEN', daysBetween);
dateDiff('HOURS_BETWEEN', (from, to) => Math.trunc((to - from) / MS_HOUR));
dateDiff('MONTHS_BETWEEN', monthsBetween);
dateDiff('YEARS_BETWEEN', (from, to) => Math.trunc(monthsBetween(from, to) / 12));

def('MAKE_DATE', ([y, m, d]) => {
  const year = toNumber(y);
  if (year === undefined) return undefined;
  return makeDate(year, toNumber(m) ?? 1, toNumber(d) ?? 1) ?? err('Invalid date');
});

def('MAKE_DATETIME', ([y, m, d, h, mi, s]) => {
  const year = toNumber(y);
  if (year === undefined) return undefined;
  return (
    makeDate(year, toNumber(m) ?? 1, toNumber(d) ?? 1, toNumber(h) ?? 0, toNumber(mi) ?? 0, toNumber(s) ?? 0) ??
    err('Invalid date')
  );
});

function shift(name: string, direction: 1 | -1): void {
  def(name, ([v, amount, unit]) => {
    const d = date(v);
    if (typeof d !== 'number') return d;
    const n = num(amount);
    if (typeof n !== 'number') return n ?? d;
    const u = unit === undefined ? 'day' : parseUnit(toText(unit));
    if (!u) return err(`Unknown time unit "${toText(unit)}"`);
    return dateAdd(d, n * direction, u);
  });
}
shift('DATE_ADD', 1);
shift('DATE_SUBTRACT', -1);

def('DATE_SET', ([v, value, unit]) => {
  const d = date(v);
  if (typeof d !== 'number') return d;
  const n = num(value);
  if (typeof n !== 'number') return n ?? d;
  const u = parseUnit(toText(unit));
  const result = u ? dateSet(d, Math.trunc(n), u) : undefined;
  return result ?? err(`DATE_SET cannot set "${toText(unit)}"`);
});

def('FORMAT_DATETIME', ([v, pattern, _locale, zone]) => {
  const d = date(v);
  if (typeof d !== 'number') return d;
  const utc = ['utc', 'gmt', 'z'].includes(toText(zone).trim().toLowerCase());
  return formatDateTime(d, pattern === undefined ? 'yyyy-MM-dd HH:mm:ss' : toText(pattern), utc);
});

def('PARSE_DATETIME', ([v, pattern]) => {
  if (v === undefined) return undefined;
  if (typeof v === 'number') return v;
  const text = toText(v);
  const parsed = pattern === undefined ? parseDateText(text) : parseDateTimeWithPattern(text, toText(pattern));
  return parsed ?? err(`"${text}" is not a date`, 'NOT_A_DATE');
});

// ---------------------------------------------------------------------------
// Durations
// ---------------------------------------------------------------------------

function durationParser(name: string, scale: typeof CALENDAR_SCALE): void {
  def(name, ([v]) => {
    if (v === undefined) return undefined;
    if (typeof v === 'number') return v;
    const text = toText(v);
    return parseDurationText(text, scale) ?? err(`"${text}" is not a duration`, 'NOT_A_DURATION');
  });
}
durationParser('DURATION', CALENDAR_SCALE);
durationParser('JIRA_DURATION', JIRA_SCALE);

function durationFn(name: string, fn: (ms: number, args: ExprValue[]) => ExprValue): void {
  def(name, (args) => {
    const n = num(args[0]);
    return typeof n === 'number' ? fn(n, args) : n;
  });
}
durationFn('FORMAT_DURATION', (ms, args) =>
  formatDuration(ms, textKey(toText(args[1])) === 'jira' ? JIRA_SCALE : CALENDAR_SCALE),
);
durationFn('JIRA_DAYS', (ms) => ms / (JIRA_SCALE.hoursPerDay * MS_HOUR));
durationFn('JIRA_WEEKS', (ms) => ms / (JIRA_SCALE.daysPerWeek * JIRA_SCALE.hoursPerDay * MS_HOUR));
durationFn('CALENDAR_DAYS', (ms) => ms / MS_DAY);
durationFn('CALENDAR_HOURS', (ms) => ms / MS_HOUR);
durationFn('CALENDAR_MINUTES', (ms) => ms / MS_MINUTE);
durationFn('CALENDAR_SECONDS', (ms) => ms / MS_SECOND);

// ---------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------

def('ME', (_args, ctx) => ctx.host.currentUser());

function userProp(name: string, props: string[]): void {
  def(name, ([user]) => {
    if (user === undefined) return undefined;
    if (!isItem(user)) return typeof user === 'string' ? user : undefined;
    for (const prop of props) {
      const v = getProperty(user, prop);
      if (v !== undefined) return v;
    }
    return undefined;
  });
}
userProp('USER_NAME', ['username', 'accountId', 'id', 'name']);
userProp('USER_DISPLAY_NAME', ['displayName', 'name']);
userProp('USER_EMAIL', ['email', 'emailAddress']);
def('USER_IS_ACTIVE', ([user]) => {
  if (!isItem(user)) return undefined;
  const active = getProperty(user, 'active') ?? getProperty(user, 'isActive');
  return active === undefined ? undefined : isTruthy(active) ? 1 : 0;
});

export const FUNCTION_NAMES: readonly string[] = [...FUNCTIONS.keys()].sort();
