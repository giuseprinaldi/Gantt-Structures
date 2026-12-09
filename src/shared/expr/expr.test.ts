import { describe, expect, it } from 'vitest';
import { AGGREGATE_NAMES, FUNCTION_NAMES, compile, createEvaluator, isError, isTruthy, toNumber, toText } from './index';
import type { ExprHost, ExprItem, ExprValue } from './index';

// ---------------------------------------------------------------------------
// A small hand-built forest
// ---------------------------------------------------------------------------

interface FakeRow {
  id: string;
  depth: number;
  item: string;
  vars: Record<string, unknown>;
}

const NOW = new Date(2026, 2, 12, 10, 30, 0).getTime(); // 12 Mar 2026 10:30 local
const ALICE = { id: 'u1', name: 'Alice Smith', email: 'alice@example.com', active: true };
const BOB = { id: 'u2', name: 'Bob Jones', email: 'bob@example.com', active: false };
const V1 = { id: 'v1', name: '1.0', releaseDate: new Date(2026, 0, 31).getTime(), released: true };
const V2 = { id: 'v2', name: '2.0', releaseDate: new Date(2026, 5, 30).getTime(), released: false };

function makeHost(rows: FakeRow[], extra: Partial<ExprHost> = {}): ExprHost {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const parent = new Map<string, string | null>();
  const children = new Map<string, string[]>();
  const path: string[] = [];
  for (const r of rows) {
    const p = r.depth > 1 ? path[r.depth - 1]! : null;
    parent.set(r.id, p);
    children.set(r.id, []);
    if (p) children.get(p)!.push(r.id);
    path[r.depth] = r.id;
  }
  const ids = rows.map((r) => r.id);
  return {
    variable(rowId, name) {
      const row = byId.get(rowId)!;
      if (name === 'level' || name === 'depth') return row.depth;
      if (name === 'this' || name === 'item') return row.vars as ExprItem;
      return row.vars[name] as ExprValue;
    },
    parentOf: (rowId) => parent.get(rowId) ?? null,
    childrenOf: (rowId) => children.get(rowId) ?? [],
    itemOf: (rowId) => byId.get(rowId)!.item,
    depthOf: (rowId) => byId.get(rowId)!.depth,
    allRows: () => ids,
    matchesJql: () => false,
    matchesSjql: () => false,
    now: () => NOW,
    currentUser: () => ALICE,
    ...extra,
  };
}

/*
 * r1 EPIC-1                 (In Progress)
 *   r2 S-1   sp 3  Alice    (Done)       v1
 *   r3 S-2   sp 5  Bob      (To Do)      v1, v2
 *     r4 T-1 sp 2  Alice    (Done)
 *   r5 S-3         -        (To Do)
 * r6 EPIC-2                 (To Do)
 *   r7 S-1   sp 3  Alice    (Done)       <- the same item as r2
 *   r8 S-4   sp 8  Bob      (In Progress)
 */
const ROWS: FakeRow[] = [
  { id: 'r1', depth: 1, item: 'EPIC-1', vars: { key: 'EPIC-1', summary: 'Checkout', status: 'In Progress' } },
  {
    id: 'r2',
    depth: 2,
    item: 'S-1',
    vars: {
      key: 'S-1',
      summary: 'Cart page',
      status: 'Done',
      storypoints: 3,
      assignee: ALICE,
      fixversions: [V1],
      fixversion: [V1],
      labels: ['ui', 'web'],
      duedate: new Date(2026, 2, 2).getTime(),
    },
  },
  {
    id: 'r3',
    depth: 2,
    item: 'S-2',
    vars: {
      key: 'S-2',
      summary: 'Payment',
      status: 'To Do',
      storypoints: 5,
      assignee: BOB,
      fixversions: [V1, V2],
      fixversion: [V1, V2],
      labels: ['api'],
      duedate: new Date(2026, 3, 1).getTime(),
    },
  },
  {
    id: 'r4',
    depth: 3,
    item: 'T-1',
    vars: {
      key: 'T-1',
      summary: 'Stripe keys',
      status: 'Done',
      storypoints: 2,
      assignee: ALICE,
      fixversion: [V2, { id: 'v3', name: '3.0' }],
    },
  },
  { id: 'r5', depth: 2, item: 'S-3', vars: { key: 'S-3', summary: 'Receipt', status: 'To Do', assignee: null } },
  { id: 'r6', depth: 1, item: 'EPIC-2', vars: { key: 'EPIC-2', summary: 'Search', status: 'To Do' } },
  {
    id: 'r7',
    depth: 2,
    item: 'S-1',
    vars: { key: 'S-1', summary: 'Cart page', status: 'Done', storypoints: 3, assignee: ALICE },
  },
  {
    id: 'r8',
    depth: 2,
    item: 'S-4',
    vars: { key: 'S-4', summary: 'Index', status: 'In Progress', storypoints: 8, assignee: BOB },
  },
];

const HOST = makeHost(ROWS);

function run(formula: string, row = 'r2', host: ExprHost = HOST): ExprValue {
  const compiled = compile(formula);
  if (compiled.error) throw new Error(`${compiled.error.message} at ${compiled.error.position} in: ${formula}`);
  return createEvaluator(compiled, host).valueOf(row);
}

function errorOf(formula: string, row = 'r2'): string {
  const v = run(formula, row);
  if (!isError(v)) throw new Error(`expected an error from "${formula}" but got ${JSON.stringify(v)}`);
  return v.error;
}

// ---------------------------------------------------------------------------

describe('literals, operators and precedence', () => {
  it('evaluates arithmetic with the usual precedence', () => {
    expect(run('1 + 2 * 3')).toBe(7);
    expect(run('(1 + 2) * 3')).toBe(9);
    expect(run('-2 * 3')).toBe(-6);
    expect(run('2 - 1 - 1')).toBe(0);
    expect(run('10 / 4')).toBe(2.5);
    expect(run('+5 - -5')).toBe(10);
    expect(toText(run('0.1 + 0.2'))).toBe('0.3');
    expect(run('0.1 + 0.2 = 0.3')).toBe(1);
  });

  it('converts operands of arithmetic', () => {
    expect(run('undefined + 1')).toBe(1);
    expect(run('"" + 2')).toBe(2);
    expect(run('"5" * 2')).toBe(10);
    expect(run('" 1,234.5 " + 1')).toBe(1235.5);
    expect(errorOf('"abc" + 1')).toMatch(/not a number/);
    expect(errorOf('1 / 0')).toMatch(/Division by zero/);
  });

  it('binds CONCAT looser than arithmetic and tighter than comparison', () => {
    expect(run('1 + 2 CONCAT 3 + 4')).toBe('37');
    expect(run('"a" CONCAT "b" = "ab"')).toBe(1);
    expect(run('CONCAT("a", 1, undefined, "b")')).toBe('a1b');
    expect(run('"x" CONCAT CONCAT("y", "z")')).toBe('xyz');
  });

  it('compares text loosely and numbers numerically', () => {
    expect(run('"ABC" = " abc "')).toBe(1);
    expect(run('"café" = "CAFE"')).toBe(1);
    expect(run('5 = "5.0"')).toBe(1);
    expect(run('5 != 6')).toBe(1);
    expect(run('5 <> 5')).toBe(0);
    expect(run('2 < 10')).toBe(1);
    expect(run('"2" < "10"')).toBe(1);
    expect(run('"b" > "a"')).toBe(1);
    expect(run('3 >= 3 AND 3 <= 3')).toBe(1);
  });

  it('yields 0 for ordering comparisons with undefined', () => {
    expect(run('1 < undefined')).toBe(0);
    expect(run('undefined >= 0')).toBe(0);
    expect(run('undefined = undefined')).toBe(1);
    expect(run('undefined = 0')).toBe(0);
  });

  it('compares items by their text', () => {
    expect(run('assignee = "alice smith"')).toBe(1);
    expect(run('assignee = "Bob Jones"')).toBe(0);
    expect(run('assignee = ME()')).toBe(1);
  });

  it('short-circuits AND / OR and returns operand values', () => {
    expect(run('0 OR "x"')).toBe('x');
    expect(run('assignee OR "UNASSIGNED"', 'r5')).toBe('UNASSIGNED');
    expect(toText(run('assignee OR "UNASSIGNED"', 'r2'))).toBe('Alice Smith');
    expect(run('1 AND 2')).toBe(2);
    expect(run('0 AND 1 / 0')).toBe(0);
    expect(run('1 OR 1 / 0')).toBe(1);
    expect(run('1 && 0 || 7')).toBe(7);
    expect(run('"" || " " || 3')).toBe(3);
  });

  it('binds NOT tighter than comparison', () => {
    expect(run('NOT 0')).toBe(1);
    expect(run('!1')).toBe(0);
    expect(run('NOT 0 = 0')).toBe(0); // (NOT 0) = 0
    expect(run('NOT (0 = 0)')).toBe(0);
    expect(run('!!"x"')).toBe(1);
  });

  it('is case-insensitive and ignores comments and whitespace', () => {
    expect(run('if STORYPOINTS > 2 : "big" else : "small"')).toBe('big');
    expect(run('Story_Points + 1')).toBe(4);
    expect(run('1 + // one\n 2 /* two */ + 3')).toBe(6);
    expect(run("'it\\'s' CONCAT \"\\n\"")).toBe("it's\n");
    // Only quotes, backslash, $ and n/t/r are escapes; other backslashes survive (regexes).
    expect(run(String.raw`"a\\b" CONCAT "\d"`)).toBe(String.raw`a\b\d`);
  });
});

describe('conditionals, locals and functions', () => {
  it('supports both IF forms', () => {
    expect(run('IF 1 : "a" ELSE : "b"')).toBe('a');
    expect(run('IF 0 : "a" ELSE "b"')).toBe('b');
    expect(run('IF 0 : "a"')).toBeUndefined();
    expect(run('IF (storyPoints > 2) : "big" ELSE : "small"')).toBe('big');
    expect(run('IF 0 : 1 ELSE : IF 0 : 2 ELSE : 3')).toBe(3);
    expect(run('IF(0, "a", 1, "b", "c")')).toBe('b');
    expect(run('IF(0, "a", 0, "b", "c")')).toBe('c');
    expect(run('IF(0; "a")')).toBeUndefined();
    expect(run('1 + IF(1, 2, 3)')).toBe(3);
  });

  it('evaluates conditional branches lazily', () => {
    expect(run('IF(1, "ok", 1 / 0)')).toBe('ok');
    expect(run('IF 1 : "ok" ELSE : 1 / 0')).toBe('ok');
    expect(run('CASE("a", "a", 1, "b", 1 / 0)')).toBe(1);
    expect(run('CHOOSE(2, 1 / 0, "second")')).toBe('second');
    expect(run('DEFAULT(storyPoints, 1 / 0)')).toBe(3);
  });

  it('supports WITH variables, chained', () => {
    expect(run('WITH x = 2 : WITH y = x * 3 : x + y')).toBe(8);
    expect(run('WITH total = storyPoints * 2 : IF total > 5 : "over" ELSE : "under"')).toBe('over');
    expect(run('WITH My_Var = 4 : myvar + MY_VAR')).toBe(8);
  });

  it('supports user functions and lambdas', () => {
    expect(run('WITH sq(x) = x * x : sq(4) + sq(1)')).toBe(17);
    expect(run('WITH add(a, b) = a + b : add(1; 2)')).toBe(3);
    expect(run('WITH f = x -> x + 1 : f(2)')).toBe(3);
    expect(run('WITH g = (a, b) -> a * b : g(3, 4)')).toBe(12);
    expect(run('WITH fact(n) = IF n <= 1 : 1 ELSE : n * fact(n - 1) : fact(5)')).toBe(120);
    expect(run('WITH inc(x) = x + 1 : 5.inc()' as string)).toBe(6);
  });

  it('stops runaway recursion with an error', () => {
    expect(errorOf('WITH loop(n) = loop(n + 1) : loop(1)')).toMatch(/nested too deeply/);
  });

  it('supports chained calls and both argument separators', () => {
    expect(run('"hello".UPPER().LEFT(2)')).toBe('HE');
    expect(run('ROUND(3.14159; 2)')).toBe(3.14);
    expect(run('labels.SIZE()')).toBe(2);
  });

  it('reads properties case-insensitively and maps over arrays', () => {
    expect(run('assignee.name')).toBe('Alice Smith');
    expect(run('assignee.EMAIL')).toBe('alice@example.com');
    expect(run('assignee.missing')).toBeUndefined();
    expect(run('assignee.missing.deeper')).toBeUndefined();
    expect(run('this.key')).toBe('S-1');
    expect(run('fixVersions.name', 'r3')).toEqual(['1.0', '2.0']);
    expect(run('fixVersions.release_date.SIZE()', 'r3')).toBe(2);
    expect(run('summary.name')).toBeUndefined();
  });

  it('expands text snippets', () => {
    expect(run('"""Total: ${1 + 2} for $assignee"""')).toBe('Total: 3 for Alice Smith');
    expect(run('"""${key}: ${summary.UPPER()} \\$5"""')).toBe('S-1: CART PAGE $5');
    expect(run('""" plain """')).toBe(' plain ');
  });

  it('supports higher-order functions with lambdas and the implicit $', () => {
    expect(run('ARRAY(1, 2, 3).MAP($ * 2)')).toEqual([2, 4, 6]);
    expect(run('ARRAY(1, 2, 3).MAP(x -> x * x)')).toEqual([1, 4, 9]);
    expect(run('ARRAY(1, 2, 3, 4).FILTER($ > 2).SIZE()')).toBe(2);
    expect(run('ARRAY(1, 2, 3).REDUCE((a, b) -> a + b)')).toBe(6);
    expect(run('REDUCE(ARRAY(1, 2, 3), (a, b) -> a + b, 10)')).toBe(16);
    expect(run('ARRAY(1.4, 2.6).MAP(ROUND($))')).toEqual([1, 3]);
    expect(run('fixVersions.FILTER($.released).MAP($.name)', 'r3')).toEqual(['1.0']);
    expect(run('ARRAY(ARRAY(1, 2), ARRAY(3)).MAP($.MAP($ * 10))')).toEqual([[10, 20], [30]]);
    expect(run('ANY(ARRAY(1, 5), $ > 4)')).toBe(1);
    expect(run('ALL(ARRAY(1, 5), $ > 4)')).toBe(0);
    expect(run('NONE(ARRAY(1, 5), $ > 9)')).toBe(1);
  });

  it('rejects $ outside a higher-order call', () => {
    expect(compile('$ + 1').error?.message).toMatch(/\$/);
  });
});

describe('aggregates', () => {
  it('sums a subtree including the row itself by default', () => {
    expect(run('SUM { storyPoints }', 'r1')).toBe(10);
    expect(run('SUM { storyPoints }', 'r3')).toBe(7);
    expect(run('SUM { storyPoints }', 'r4')).toBe(2);
    expect(run('SUM { storyPoints }', 'r5')).toBeUndefined();
    expect(run('SUM#subtree { storyPoints }', 'r6')).toBe(11);
    expect(run('sum{story_points} + 0', 'r5')).toBe(0);
  });

  it('applies #children, #strict and #leaves', () => {
    expect(run('SUM#children { storyPoints }', 'r1')).toBe(8);
    expect(run('SUM#strict { storyPoints }', 'r3')).toBe(2);
    expect(run('SUM#strict { storyPoints }', 'r4')).toBeUndefined();
    expect(run('SUM#leaves { storyPoints }', 'r1')).toBe(5);
    expect(run('COUNT#leaves { 1 }', 'r1')).toBe(3);
    expect(run('COUNT#leaves#strict { 1 }', 'r4')).toBe(0);
    expect(run('COUNT#children { 1 }', 'r1')).toBe(3);
  });

  it('counts, averages and finds extremes', () => {
    expect(run('COUNT { 1 }', 'r1')).toBe(5);
    expect(run('COUNT#strict { 1 }', 'r1')).toBe(4);
    expect(run('COUNT { storyPoints }', 'r1')).toBe(3);
    expect(run('COUNT#truthy { status = "Done" }', 'r1')).toBe(2);
    expect(run('AVG { storyPoints }', 'r6')).toBe(5.5);
    expect(run('MIN { storyPoints }', 'r1')).toBe(2);
    expect(run('MAX { storyPoints }', 'r1')).toBe(5);
    expect(run('MAX#strict { storyPoints }', 'r3')).toBe(2);
    expect(run('MIN { dueDate }', 'r1')).toBe(new Date(2026, 2, 2).getTime());
    expect(run('MEDIAN { storyPoints }', 'r1')).toBe(3);
    expect(run('PERCENTILE#p=0.5 { storyPoints }', 'r1')).toBe(3);
    expect(run('PERCENTILE#p=100 { storyPoints }', 'r1')).toBe(5);
    expect(run('QUARTILE1 { storyPoints }', 'r6')).toBe(4.25);
  });

  it('counts a duplicated item once unless #all is given', () => {
    expect(run('PARENT#level=0 { SUM { storyPoints } }', 'r4')).toBe(18);
    expect(run('PARENT#level=0 { SUM#all { storyPoints } }', 'r4')).toBe(21);
    expect(run('PARENT#level=0 { COUNT { 1 } }', 'r4')).toBe(7);
    expect(run('PARENT#level=0 { COUNT#all { 1 } }', 'r4')).toBe(8);
    expect(run('PARENT#level=0 { AVG { storyPoints } }', 'r4')).toBe(4.5);

    // Two instances of one item under the same parent.
    const host = makeHost([
      { id: 'p', depth: 1, item: 'P', vars: { n: 1 } },
      { id: 'a', depth: 2, item: 'X', vars: { n: 10 } },
      { id: 'b', depth: 2, item: 'X', vars: { n: 10 } },
      { id: 'c', depth: 2, item: 'Y', vars: { n: 100 } },
    ]);
    expect(run('SUM { n }', 'p', host)).toBe(111);
    expect(run('SUM#all { n }', 'p', host)).toBe(121);
    expect(run('SUM#children { n }', 'p', host)).toBe(110);
    expect(run('SUM#children#all { n }', 'p', host)).toBe(120);
    expect(run('COUNT#strict { 1 }', 'p', host)).toBe(2);
    expect(run('SUM { n }', 'a', host)).toBe(10);
    expect(run('MAX { n }', 'p', host)).toBe(100);
  });

  it('reads ancestors with PARENT', () => {
    expect(run('PARENT { key }', 'r4')).toBe('S-2');
    expect(run('PARENT#level=-2 { key }', 'r4')).toBe('EPIC-1');
    expect(run('PARENT#level=1 { key }', 'r4')).toBe('EPIC-1');
    expect(run('PARENT#level=2 { key }', 'r4')).toBe('S-2');
    expect(run('PARENT#level=5 { key }', 'r4')).toBeUndefined();
    expect(run('PARENT { key }', 'r1')).toBeUndefined();
    expect(run('storyPoints / PARENT#level=1 { SUM { storyPoints } }', 'r3')).toBe(0.5);
  });

  it('joins along ancestors by default', () => {
    expect(run('JOIN { key }', 'r4')).toBe('EPIC-1, S-2, T-1');
    expect(run('JOIN#separator=" > " { key }', 'r4')).toBe('EPIC-1 > S-2 > T-1');
    expect(run('JOIN#strict#separator="/" { key }', 'r4')).toBe('EPIC-1/S-2');
    expect(run('JOIN#reverse { key }', 'r4')).toBe('T-1, S-2, EPIC-1');
    expect(run('JOIN#fromLevel=2 { key }', 'r4')).toBe('S-2, T-1');
    expect(run('JOIN#ancestors#toLevel=1 { key }', 'r4')).toBe('EPIC-1');
    expect(run('JOIN#subtree { key }', 'r1')).toBe('EPIC-1, S-1, S-2, T-1, S-3');
    expect(run('JOIN#children { key }', 'r6')).toBe('S-1, S-4');
    expect(run('JOIN#subtree#distinct { status }', 'r1')).toBe('In Progress, Done, To Do');
  });

  it('collects arrays and distinct values', () => {
    expect(run('ARRAY#children { storyPoints }', 'r1')).toEqual([3, 5]);
    expect(run('ARRAY#children { labels }', 'r1')).toEqual([['ui', 'web'], ['api']]);
    expect(run('ARRAY#children#flatten { labels }', 'r1')).toEqual(['ui', 'web', 'api']);
    expect(run('VALUES { status }', 'r1')).toEqual(['In Progress', 'Done', 'To Do']);
    expect(run('VALUES#strict { labels }', 'r1')).toEqual(['ui', 'web', 'api']);
  });

  it('computes running totals with #preceding', () => {
    expect(run('SUM#preceding { storyPoints }', 'r4')).toBe(10);
    expect(run('SUM#preceding#strict { storyPoints }', 'r4')).toBe(8);
    // r7 repeats S-1, which was already counted at r2.
    expect(run('SUM#preceding { storyPoints }', 'r8')).toBe(18);
    expect(run('SUM#preceding#all { storyPoints }', 'r8')).toBe(21);
    expect(run('SUM#preceding#baseLevel=1 { storyPoints }', 'r8')).toBe(11);
    expect(run('SUM#preceding#baseLevel=1 { storyPoints }', 'r3')).toBe(8);
    expect(run('COUNT#preceding#levels="2" { 1 }', 'r5')).toBe(3);
    expect(run('JOIN#preceding#separator="" { level }', 'r4')).toBe('1223');
  });

  it('keeps local variables out of aggregate bodies but lets pure functions in', () => {
    const compiled = compile('WITH x = 5 : SUM { x }');
    expect(compiled.variables).toEqual(['x']);
    expect(run('WITH x = 5 : SUM { x }', 'r1')).toBeUndefined();
    expect(run('WITH dbl(v) = v * 2 : SUM { dbl(storyPoints) }', 'r1')).toBe(20);
    expect(run('WITH pts() = storyPoints : SUM#children { pts() }', 'r1')).toBe(8);
    // A function closing over a local is not carried across the braces.
    expect(compile('WITH k = 2 : WITH f(v) = v * k : SUM { f(storyPoints) }').error?.message).toMatch(/Unknown function/);
    expect(run('WITH total = SUM { storyPoints } : IF total > 9 : "large" ELSE : "small"', 'r1')).toBe('large');
  });

  it('nests aggregates', () => {
    expect(run('SUM { COUNT#children { 1 } }', 'r1')).toBe(4);
    expect(run('MAX#children { SUM { storyPoints } }', 'r1')).toBe(7);
    expect(run('COUNT#truthy { status = "Done" } / COUNT { 1 }', 'r1')).toBe(0.4);
  });

  it('propagates errors out of aggregate bodies', () => {
    expect(errorOf('SUM { summary }', 'r1')).toMatch(/not a number/);
    expect(errorOf('JOIN#subtree { 1 / 0 }', 'r1')).toMatch(/Division/);
    expect(run('IFERR(SUM { summary }, -1)', 'r1')).toBe(-1);
    expect(compile('FOO { 1 }').error?.message).toMatch(/not an aggregate/);
    expect(errorOf('PERCENTILE { storyPoints }', 'r1')).toMatch(/#p/);
  });
});

describe('embedded queries', () => {
  const host = makeHost(ROWS, {
    matchesJql: (rowId, jql) => jql === "assignee in membersOf('Group A')" && ['r2', 'r4', 'r7'].includes(rowId),
    matchesSjql: (rowId, sjql) => sjql === 'leaf' && ['r2', 'r4', 'r5', 'r7', 'r8'].includes(rowId),
  });

  it('reports the queries a formula uses', () => {
    const compiled = compile("SUM { IF JQL { assignee in membersOf('Group A') } : storyPoints } + sjql{ leaf } + JQL{ a = \"}\" }");
    expect(compiled.error).toBeUndefined();
    expect(compiled.jql).toEqual(["assignee in membersOf('Group A')", 'a = "}"']);
    expect(compiled.sjql).toEqual(['leaf']);
    expect(compiled.variables).toEqual(['storypoints']);
  });

  it('evaluates them to 1 or 0 per row', () => {
    expect(run("JQL { assignee in membersOf('Group A') }", 'r2', host)).toBe(1);
    expect(run("JQL { assignee in membersOf('Group A') }", 'r3', host)).toBe(0);
    expect(run('SJQL { leaf }', 'r4', host)).toBe(1);
    expect(run('COUNT#truthy { SJQL { leaf } }', 'r1', host)).toBe(3);
  });

  it('lets a variable be called jql', () => {
    expect(compile('jql + 1').variables).toEqual(['jql']);
  });
});

describe('typical formulas from the Structure documentation', () => {
  it('days late', () => {
    const f = 'IF dueDate < NOW(): DAYS_BETWEEN(dueDate, NOW()) CONCAT " days late"';
    expect(run(f, 'r2')).toBe('10 days late');
    expect(run(f, 'r3')).toBeUndefined();
    expect(run(f, 'r5')).toBeUndefined();
  });

  it('story points of a group of assignees', () => {
    const host = makeHost(ROWS, { matchesJql: (rowId) => ['r2', 'r4'].includes(rowId) });
    expect(run("SUM { IF JQL { assignee in membersOf('Group A') } : storyPoints }", 'r1', host)).toBe(5);
  });

  it('version mismatch with the parent', () => {
    const f =
      'WITH parentVersion = PARENT{fixVersion}: IF(parentVersion AND !parentVersion.CONTAINS(fixVersion); "version mismatch")';
    expect(run(f, 'r4')).toBe('version mismatch');
    expect(run(f, 'r2')).toBeUndefined();
    const sameVersion = makeHost([
      { id: 'a', depth: 1, item: 'A', vars: { fixversion: [V1, V2] } },
      { id: 'b', depth: 2, item: 'B', vars: { fixversion: V2 } },
    ]);
    expect(run(f, 'b', sameVersion)).toBeUndefined();
  });

  it('running total in weeks', () => {
    expect(run('CONCAT(SUM#preceding{story_points} / 10, "w")', 'r4')).toBe('1w');
    expect(run('CONCAT(SUM#preceding{story_points} / 10, "w")', 'r2')).toBe('0.3w');
  });

  it('share of done items', () => {
    expect(run('COUNT#truthy { status = "Done" } / COUNT { 1 }', 'r6')).toBeCloseTo(1 / 3);
  });
});

describe('function library', () => {
  it('conditional', () => {
    expect(run('CASE(status, "Done", 100, "In*", 50, 0)', 'r2')).toBe(100);
    expect(run('CASE(status, "Done", 100, "In*", 50, 0)', 'r1')).toBe(50);
    expect(run('CASE(status, "Done", 100, "In*", 50, 0)', 'r5')).toBe(0);
    expect(run('CASE(status, "Done", 100)', 'r5')).toBeUndefined();
    expect(run('CASE(key, "/^S-\\d+$/", "story", "other")')).toBe('story');
    expect(run('CASE(3, 3, "three", "other")')).toBe('three');
    expect(run('CHOOSE(3, "a", "b", "c")')).toBe('c');
    expect(run('CHOOSE(9, "a")')).toBeUndefined();
    expect(run('DEFAULT(undefined, "d")')).toBe('d');
    expect(run('DEFAULT(0, "d")')).toBe(0);
    expect(run('DEFINED(assignee)', 'r5')).toBe(0);
    expect(run('DEFINED(0)')).toBe(1);
  });

  it('arrays', () => {
    expect(run('SIZE(ARRAY(1, 2, 3))')).toBe(3);
    expect(run('SIZE(undefined)')).toBe(0);
    expect(run('SIZE("x")')).toBe(1);
    expect(run('GET(ARRAY("a", "b"), 1)')).toBe('b');
    expect(run('GET(ARRAY("a", "b"), 5)')).toBeUndefined();
    expect(run('FIRST(labels)')).toBe('ui');
    expect(run('LAST(labels)')).toBe('web');
    expect(run('CONTAINS(labels, "WEB")')).toBe(1);
    expect(run('CONTAINS(labels, "api")')).toBe(0);
    expect(run('CONTAINS("Hello World", "world")')).toBe(1);
    expect(run('CONTAINS_ALL(ARRAY(1, 2, 3), ARRAY(1, 3))')).toBe(1);
    expect(run('CONTAINS_ANY(ARRAY(1, 2, 3), ARRAY(9, 3))')).toBe(1);
    expect(run('INDEX_OF(ARRAY("a", "b", "a"), "a")')).toBe(0);
    expect(run('LAST_INDEX_OF(ARRAY("a", "b", "a"), "A")')).toBe(2);
    expect(run('INDEX_OF(ARRAY("a"), "z")')).toBeUndefined();
    expect(run('INDEXES(ARRAY(5, 1, 7), $ > 4)')).toEqual([0, 2]);
    expect(run('SORT(ARRAY(3, 1, 2))')).toEqual([1, 2, 3]);
    expect(run('SORT(ARRAY(3, 1, 2), (a, b) -> b - a)')).toEqual([3, 2, 1]);
    expect(run('SORT(ARRAY("b", "A", "c"))')).toEqual(['A', 'b', 'c']);
    expect(run('SORT_BY(ARRAY("ccc", "a", "bb"), LEN($))')).toEqual(['a', 'bb', 'ccc']);
    expect(run('REVERSE(ARRAY(1, 2))')).toEqual([2, 1]);
    expect(run('UNIQUE(ARRAY("a", "A", 1, "1", "b"))')).toEqual(['a', 1, 'b']);
    expect(run('WITHOUT(ARRAY(1, 2, 1), 1)')).toEqual([2]);
    expect(run('COMPACT(ARRAY(1, undefined, 2))')).toEqual([1, 2]);
    expect(run('FLATTEN(ARRAY(ARRAY(1, ARRAY(2)), 3))')).toEqual([1, [2], 3]);
    expect(run('RECURSIVE_FLATTEN(ARRAY(ARRAY(1, ARRAY(2)), 3))')).toEqual([1, 2, 3]);
    expect(run('MERGE_ARRAYS(ARRAY(1), 2, ARRAY(3, 4))')).toEqual([1, 2, 3, 4]);
    expect(run('SUBARRAY(ARRAY(1, 2, 3, 4), 1, 3)')).toEqual([2, 3]);
    expect(run('SUBARRAY(ARRAY(1, 2, 3, 4), 2)')).toEqual([3, 4]);
    expect(run('SEQUENCE(1, 4)')).toEqual([1, 2, 3, 4]);
    expect(run('SEQUENCE(6, 0, -3)')).toEqual([6, 3, 0]);
    expect(run('JOIN(ARRAY(1, 2, 3), "-", "[", "]")')).toBe('[1-2-3]');
    expect(run('JOIN(labels)')).toBe('ui, web');
    expect(run('IS_ARRAY(labels)')).toBe(1);
    expect(run('IS_ARRAY(key)')).toBe(0);
    expect(run('IS_EMPTY(ARRAY())')).toBe(1);
    expect(run('IS_EMPTY(labels)')).toBe(0);
    expect(run('UMAX_BY(ARRAY("a", "ccc", "bb"), LEN($))')).toBe('ccc');
    expect(run('UMIN_BY(fixVersions, $.releaseDate).name', 'r3')).toBe('1.0');
  });

  it('groups into a key-value map', () => {
    expect(run('GROUP(ARRAY(1, 2, 3, 4), MOD($, 2)).MAP($.key)')).toEqual([1, 0]);
    expect(run('GROUP(ARRAY(1, 2, 3, 4), MOD($, 2)).GET(0)')).toEqual({ key: 1, elements: [1, 3] });
    expect(run('GET(GROUP(ARRAY("ab", "cd", "a"), LEN($)), "2")')).toEqual(['ab', 'cd']);
  });

  it('numeric', () => {
    expect(run('ABS(-3)')).toBe(3);
    expect(run('CEILING(1.2)')).toBe(2);
    expect(run('FLOOR(-1.2)')).toBe(-2);
    expect(run('ROUND(2.5)')).toBe(3);
    expect(run('ROUND(-2.5)')).toBe(-3);
    expect(run('ROUND(1.005, 2)')).toBe(1.01);
    expect(run('ROUND(1234.5, -2)')).toBe(1200);
    expect(run('MOD(7, 3)')).toBe(1);
    expect(errorOf('MOD(7, 0)')).toMatch(/Division/);
    expect(run('POW(2, 10)')).toBe(1024);
    expect(run('SQR(5)')).toBe(25);
    expect(run('SQRT(16)')).toBe(4);
    expect(errorOf('SQRT(-1)')).toMatch(/negative/);
    expect(run('LN(1)')).toBe(0);
    expect(run('LOG10(1000)')).toBeCloseTo(3);
    expect(run('LOG(8, 2)')).toBeCloseTo(3);
    expect(run('SIGN(-9)')).toBe(-1);
    expect(run('NUMBER("12.5")')).toBe(12.5);
    expect(run('NUMBER("n/a", 0)')).toBe(0);
    expect(run('SUM(1, 2, 3)')).toBe(6);
    expect(run('SUM(ARRAY(1, 2), 3)')).toBe(6);
    expect(run('MUL(2, 3, 4)')).toBe(24);
    expect(run('ABS(undefined)')).toBeUndefined();
  });

  it('statistical', () => {
    expect(run('AVERAGE(1, 2, 3, 6)')).toBe(3);
    expect(run('MIN(4, 2, 8)')).toBe(2);
    expect(run('MAX(ARRAY(4, 2, 8))')).toBe(8);
    expect(run('MIN()')).toBeUndefined();
    expect(run('MEDIAN(5, 1, 3)')).toBe(3);
    expect(run('MEDIAN(1, 2, 3, 4)')).toBe(2.5);
    expect(run('PERCENTILE(ARRAY(1, 2, 3, 4, 5), 0.25)')).toBe(2);
    expect(run('QUARTILE(ARRAY(1, 2, 3, 4, 5), 3)')).toBe(4);
    expect(run('STDEVP(2, 4, 4, 4, 5, 5, 7, 9)')).toBe(2);
    expect(run('STDEV(1, 2, 3)')).toBe(1);
    expect(run('UMIN("pear", "Apple", "fig")')).toBe('Apple');
    expect(run('UMAX(3, 12, 7)')).toBe(12);
  });

  it('text', () => {
    expect(run('LEFT("hello", 2)')).toBe('he');
    expect(run('RIGHT("hello", 3)')).toBe('llo');
    expect(run('MID("hello", 2, 3)')).toBe('ell');
    expect(run('SUBSTRING("hello", 1, 3)')).toBe('el');
    expect(run('SUBSTRING("hello", 3)')).toBe('lo');
    expect(run('LEN("hello")')).toBe(5);
    expect(run('LEN(undefined)')).toBe(0);
    expect(run('LOWER("ABC") CONCAT UPPER("def")')).toBe('abcDEF');
    expect(run('TRIM("  x  ")')).toBe('x');
    expect(run('REPEAT("ab", 3)')).toBe('ababab');
    expect(run('REPLACE_AT("hello", 1, 3, "ipp")')).toBe('hippo');
    expect(run('EXACT("a", "A")')).toBe(0);
    expect(run('EXACT("a", "a")')).toBe(1);
    expect(run('SPLIT("a, b,c")')).toEqual(['a', 'b', 'c']);
    expect(run('SPLIT("a-b-c", "-")')).toEqual(['a', 'b', 'c']);
    expect(run('SPLIT("a1b22c", "/\\d+/")')).toEqual(['a', 'b', 'c']);
    expect(run('TEXT(12.50)')).toBe('12.5');
    expect(run('TEXT(assignee)')).toBe('Alice Smith');
    expect(run('URL_ENCODE("a b&c")')).toBe('a%20b%26c');
    expect(run('URL_DECODE("a%20b")')).toBe('a b');
  });

  it('pattern matching: exact, wildcard and regex', () => {
    expect(run('MATCH("Hello", " hello ")')).toBe(1);
    expect(run('MATCH("Hello World", "hello")')).toBe(0);
    expect(run('MATCH("Hello World", "hello*")')).toBe(1);
    expect(run('MATCH("Hello World", "*WORLD")')).toBe(1);
    expect(run('MATCH("Hello World", "*x*")')).toBe(0);
    expect(run('MATCH("a.b", "a.b")')).toBe(1);
    expect(run('MATCH("axb", "a.b")')).toBe(0);
    expect(run('MATCH("Hello World", "/wor/")')).toBe(1);
    expect(run('MATCH("Hello World", "/^wor/")')).toBe(0);
    expect(run('MATCH(labels, "web")')).toBe(1);
    expect(errorOf('MATCH("x", "/(/")')).toMatch(/regular expression/);
    expect(run('SEARCH("lo", "Hello World")')).toBe(3);
    expect(run('SEARCH("o", "Hello World", 5)')).toBe(7);
    expect(run('SEARCH("/w\\w+/", "Hello World")')).toBe(6);
    expect(run('SEARCH("zz", "Hello")')).toBeUndefined();
    expect(run('REPLACE("Hello hello", "hello", "bye")')).toBe('bye bye');
    expect(run('REPLACE("a1b22", "/\\d+/", "#")')).toBe('a#b#');
    expect(run('REPLACE("x.y.z", ".", "-")')).toBe('x-y-z');
  });

  it('dates and times', () => {
    const d = (y: number, m: number, day: number, h = 0, mi = 0, s = 0) => new Date(y, m - 1, day, h, mi, s).getTime();
    expect(run('NOW()')).toBe(NOW);
    expect(run('TODAY()')).toBe(d(2026, 3, 12));
    expect(run('DATE("2026-03-12")')).toBe(d(2026, 3, 12));
    expect(run('DATE("2026-03-12 14:30")')).toBe(d(2026, 3, 12));
    expect(run('DATETIME("2026-03-12 14:30")')).toBe(d(2026, 3, 12, 14, 30));
    expect(run('DATETIME("2026-03-12T14:30:15Z")')).toBe(Date.UTC(2026, 2, 12, 14, 30, 15));
    expect(run('DATETIME("2026-03-12T14:30:00+02:00")')).toBe(Date.UTC(2026, 2, 12, 12, 30, 0));
    expect(run('DATE("12/Mar/26")')).toBe(d(2026, 3, 12));
    expect(run('DATE("12 Mar 2026")')).toBe(d(2026, 3, 12));
    expect(run('DATETIME("12/Mar/26 2:05 PM")')).toBe(d(2026, 3, 12, 14, 5));
    expect(run('DATE("March 12, 2026")')).toBe(d(2026, 3, 12));
    expect(errorOf('DATE("not a date")')).toMatch(/not a date/);
    expect(run('DATE(undefined)')).toBeUndefined();
    expect(run('MAKE_DATE(2026, 3, 12)')).toBe(d(2026, 3, 12));
    expect(run('MAKE_DATETIME(2026, 3, 12, 8, 15, 30)')).toBe(d(2026, 3, 12, 8, 15, 30));
    expect(run('YEAR(NOW()) CONCAT "-" CONCAT MONTH(NOW()) CONCAT "-" CONCAT DAY(NOW())')).toBe('2026-3-12');
    expect(run('HOUR(NOW()) * 100 + MINUTE(NOW()) + SECOND(NOW())')).toBe(1030);
    expect(run('WEEKDAY(DATE("2026-03-12"))')).toBe(4); // a Thursday
    expect(run('WEEKDAY(DATE("2026-03-15"))')).toBe(7);
    expect(run('WEEKNUM(DATE("2026-03-12"))')).toBe(11);
    expect(run('WEEKNUM(DATE("2027-01-01"))')).toBe(53);
    expect(run('START_OF_MONTH(NOW())')).toBe(d(2026, 3, 1));
    expect(run('END_OF_MONTH(DATE("2028-02-10"))')).toBe(d(2028, 2, 29));
    expect(run('TRUNCATE_TIME(NOW())')).toBe(d(2026, 3, 12));
    expect(run('TRUNCATE_TO_HOURS(NOW())')).toBe(d(2026, 3, 12, 10));
    expect(run('DATE_ADD(DATE("2026-01-31"), 1, "month")')).toBe(d(2026, 2, 28));
    expect(run('DATE_ADD(DATE("2026-03-12"), 2, "weeks")')).toBe(d(2026, 3, 26));
    expect(run('DATE_ADD(NOW(), 90, "minutes")')).toBe(d(2026, 3, 12, 12, 0));
    expect(run('DATE_ADD(DATE("2026-03-12"), 1, "year")')).toBe(d(2027, 3, 12));
    expect(run('DATE_SUBTRACT(DATE("2026-03-12"), 12, "days")')).toBe(d(2026, 2, 28));
    expect(errorOf('DATE_ADD(NOW(), 1, "fortnights")')).toMatch(/time unit/);
    expect(run('DATE_SET(NOW(), 1, "day")')).toBe(d(2026, 3, 1, 10, 30));
    expect(run('DATE_SET(NOW(), 12, "month")')).toBe(d(2026, 12, 12, 10, 30));
    expect(run('DAYS_BETWEEN(DATE("2026-03-01"), DATE("2026-03-12"))')).toBe(11);
    expect(run('DAYS_BETWEEN(DATE("2026-03-12"), DATE("2026-03-01"))')).toBe(-11);
    // Spans the daylight-saving changes of both hemispheres' usual zones.
    expect(run('DAYS_BETWEEN(DATE("2026-03-01"), DATE("2026-04-15"))')).toBe(45);
    expect(run('DAYS_BETWEEN(DATE("2026-10-01"), DATE("2026-11-15"))')).toBe(45);
    expect(run('HOURS_BETWEEN(DATETIME("2026-03-12 08:00"), NOW())')).toBe(2);
    expect(run('MONTHS_BETWEEN(DATE("2026-01-31"), DATE("2026-03-30"))')).toBe(1);
    expect(run('MONTHS_BETWEEN(DATE("2026-01-15"), DATE("2026-03-15"))')).toBe(2);
    expect(run('YEARS_BETWEEN(DATE("2000-06-01"), DATE("2026-03-12"))')).toBe(25);
    expect(run('FORMAT_DATETIME(NOW(), "yyyy-MM-dd HH:mm")')).toBe('2026-03-12 10:30');
    expect(run('FORMAT_DATETIME(NOW(), "d MMM yy, h:mm a")')).toBe('12 Mar 26, 10:30 AM');
    expect(run('FORMAT_DATETIME(NOW(), "EEEE, MMMM d \'at\' HH\'h\'")')).toBe('Thursday, March 12 at 10h');
    expect(run('FORMAT_DATETIME(DATE("2026-03-12"))')).toBe('2026-03-12 00:00:00');
    expect(run('PARSE_DATETIME("12.03.2026 08:15", "dd.MM.yyyy HH:mm")')).toBe(d(2026, 3, 12, 8, 15));
    expect(run('PARSE_DATETIME("Mar 5, 2026", "MMM d, yyyy")')).toBe(d(2026, 3, 5));
    expect(run('PARSE_DATETIME("2026-03-12")')).toBe(d(2026, 3, 12));
    expect(errorOf('PARSE_DATETIME("nope", "dd.MM.yyyy")')).toMatch(/not a date/);
  });

  it('durations', () => {
    const H = 3_600_000;
    expect(run('DURATION("1d 2h")')).toBe(26 * H);
    expect(run('DURATION("1w")')).toBe(168 * H);
    expect(run('JIRA_DURATION("1w 2d 3h")')).toBe((40 + 16 + 3) * H);
    expect(run('JIRA_DURATION("1h 30m")')).toBe(1.5 * H);
    expect(run('JIRA_DURATION("90")')).toBe(1.5 * H);
    expect(errorOf('DURATION("soon")')).toMatch(/not a duration/);
    expect(run('FORMAT_DURATION(DURATION("1w 2d 3h 4m"))')).toBe('1w 2d 3h 4m');
    expect(run('FORMAT_DURATION(JIRA_DURATION("1w 2d"), "jira")')).toBe('1w 2d');
    expect(run('FORMAT_DURATION(0)')).toBe('0m');
    expect(run('JIRA_DAYS(JIRA_DURATION("1w"))')).toBe(5);
    expect(run('JIRA_WEEKS(JIRA_DURATION("10d"))')).toBe(2);
    expect(run('CALENDAR_DAYS(DURATION("36h"))')).toBe(1.5);
    expect(run('CALENDAR_HOURS(DURATION("90m"))')).toBe(1.5);
    expect(run('CALENDAR_MINUTES(DURATION("2h"))')).toBe(120);
    expect(run('CALENDAR_SECONDS(DURATION("2m"))')).toBe(120);
  });

  it('users and item access', () => {
    expect(run('USER_DISPLAY_NAME(assignee)')).toBe('Alice Smith');
    expect(run('USER_NAME(assignee)')).toBe('u1');
    expect(run('USER_EMAIL(assignee)')).toBe('alice@example.com');
    expect(run('USER_IS_ACTIVE(assignee)', 'r3')).toBe(0);
    expect(run('USER_EMAIL(assignee)', 'r5')).toBeUndefined();
    expect(run('ME().name')).toBe('Alice Smith');
    expect(run('ACCESS(assignee, "Email")')).toBe('alice@example.com');
    expect(run('GET(assignee, "name")')).toBe('Alice Smith');
    expect(run('ACCESS(this, "Story Points")', 'r2')).toBe(3);
  });

  it('exposes its names for the UI', () => {
    expect(FUNCTION_NAMES).toContain('DATE_ADD');
    expect(FUNCTION_NAMES).toContain('IF');
    expect(FUNCTION_NAMES.length).toBeGreaterThan(100);
    expect(AGGREGATE_NAMES).toEqual([...AGGREGATE_NAMES].sort());
    expect(AGGREGATE_NAMES).toContain('PARENT');
  });
});

describe('errors', () => {
  it('reports syntax errors with a position and never throws', () => {
    expect(compile('1 +').error).toMatchObject({ position: 3 });
    expect(compile('(1 + 2').error?.message).toMatch(/Expected "\)"/);
    expect(compile('1 2').error?.message).toMatch(/Unexpected/);
    expect(compile('"open').error?.message).toMatch(/Unterminated/);
    expect(compile('1 @ 2').error).toMatchObject({ position: 2 });
    expect(compile('NOPE(1)').error?.message).toMatch(/Unknown function "NOPE"/);
    expect(compile('IF 1 "a"').error?.message).toMatch(/Expected ":"/);
    expect(compile('   ').error?.message).toMatch(/empty/);
    expect(compile('SUM#strict').error).toBeDefined();
    expect(compile('JQL { open').error?.message).toMatch(/Unterminated/);
  });

  it('turns a formula that failed to compile into an error value', () => {
    const v = createEvaluator(compile('1 +'), HOST).valueOf('r1');
    expect(isError(v)).toBe(true);
  });

  it('propagates errors through operators and calls', () => {
    expect(errorOf('1 + 1 / 0')).toMatch(/Division/);
    expect(errorOf('ROUND(1 / 0)')).toMatch(/Division/);
    expect(errorOf('ARRAY(1, 2).MAP($ / 0)')).toMatch(/Division/);
    expect(errorOf('NOT (1 / 0)')).toMatch(/Division/);
    expect(errorOf('(1 / 0) AND 1')).toMatch(/Division/);
    expect(errorOf('IF 1 / 0 : "a"')).toMatch(/Division/);
    expect(errorOf('"x" CONCAT 1 / 0')).toMatch(/Division/);
    expect(errorOf('(1 / 0).name')).toMatch(/Division/);
    expect(errorOf('FILTER(ARRAY(1), 5)')).toMatch(/Expected a function/);
  });

  it('handles errors with IFERR and ISERR', () => {
    expect(run('IFERR(1 / 0, "n/a")')).toBe('n/a');
    expect(run('IFERR(4 / 2, "n/a")')).toBe(2);
    expect(run('ISERR(1 / 0)')).toBe(1);
    expect(run('ISERR(1)')).toBe(0);
    expect(run('ISERR(1 / 0, "DIV_BY_ZERO")')).toBe(1);
    expect(run('ISERR(1 / 0, "NOT_A_NUMBER")')).toBe(0);
  });

  it('survives a host that throws', () => {
    const host = makeHost(ROWS, {
      variable() {
        throw new Error('boom');
      },
    });
    const v = run('storyPoints + 1', 'r1', host);
    expect(isError(v) && v.error).toMatch(/boom/);
  });
});

describe('value helpers', () => {
  it('converts to text, number and truth', () => {
    expect(toText(undefined)).toBe('');
    expect(toText(1.5)).toBe('1.5');
    expect(toText(['a', 1, undefined])).toBe('a, 1, ');
    expect(toText({ key: 'ABC-1', summary: 'x' })).toBe('ABC-1');
    expect(toText({ displayName: 'Dee', id: 7 })).toBe('Dee');
    expect(toNumber(' 42 ')).toBe(42);
    expect(toNumber('4x')).toBeUndefined();
    expect(toNumber(undefined)).toBeUndefined();
    expect(isTruthy(' ')).toBe(false);
    expect(isTruthy([])).toBe(false);
    expect(isTruthy({ id: 'x' })).toBe(true);
    expect(isError({ error: 'plain' })).toBe(true);
    expect(isError({ error: 'x', name: 'an item with an error field' })).toBe(false);
  });

  it('normalizes host values', () => {
    const host = makeHost([
      { id: 'a', depth: 1, item: 'A', vars: { flag: true, off: false, nothing: null, when: new Date(86_400_000), nan: NaN } },
    ]);
    expect(run('flag + 1', 'a', host)).toBe(2);
    expect(run('off', 'a', host)).toBe(0);
    expect(run('DEFINED(nothing)', 'a', host)).toBe(0);
    expect(run('when', 'a', host)).toBe(86_400_000);
    expect(run('DEFINED(nan)', 'a', host)).toBe(0);
  });

  it('normalizes variable names', () => {
    expect(compile('story_points + Remaining_Estimate + THIS.key + level').variables).toEqual([
      'storypoints',
      'remainingestimate',
      'this',
      'level',
    ]);
    expect(compile('WITH a = 1 : a + b').variables).toEqual(['b']);
    expect(compile('ARRAY(1).MAP(x -> x + y)').variables).toEqual(['y']);
  });

  it('re-compiles a CompiledExpr that lost its tree', () => {
    const revived = JSON.parse(JSON.stringify(compile('1 + 2')));
    expect(createEvaluator(revived, HOST).valueOf('r1')).toBe(3);
  });
});

describe('performance', () => {
  function chain(n: number): FakeRow[] {
    return Array.from({ length: n }, (_, i) => ({ id: `c${i}`, depth: i + 1, item: `I${i}`, vars: { n: 1 } }));
  }
  function wide(n: number): FakeRow[] {
    const rows: FakeRow[] = [{ id: 'root', depth: 1, item: 'ROOT', vars: { n: 1 } }];
    for (let i = 0; i < n; i++) rows.push({ id: `w${i}`, depth: 2, item: `I${i}`, vars: { n: 1 } });
    return rows;
  }

  function timeAll(formula: string, rows: FakeRow[]): { ms: number; values: ExprValue[] } {
    const host = makeHost(rows);
    const evaluator = createEvaluator(compile(formula), host);
    const start = performance.now();
    const values = rows.map((r) => evaluator.valueOf(r.id));
    return { ms: performance.now() - start, values };
  }

  it('aggregates a 5,000-row chain in linear time', () => {
    const rows = chain(5000);
    const sum = timeAll('SUM { n }', rows);
    expect(sum.values[0]).toBe(5000);
    expect(sum.values[4999]).toBe(1);
    expect(sum.ms).toBeLessThan(500);

    const mixed = timeAll('COUNT#strict { 1 } + MAX { level } + SUM#preceding { n } + PARENT { n }', rows);
    expect(mixed.values[10]).toBe(4989 + 5000 + 11 + 1);
    expect(mixed.ms).toBeLessThan(500);
  });

  it('aggregates a 5,000-child parent in linear time', () => {
    const rows = wide(5000);
    const sum = timeAll('SUM { n } + COUNT#children { 1 } + SUM#leaves { n }', rows);
    expect(sum.values[0]).toBe(5001 + 5000 + 5000);
    expect(sum.values[1]).toBe(1 + 0 + 1);
    expect(sum.ms).toBeLessThan(500);

    const running = timeAll('SUM#preceding#baseLevel=1 { n } / PARENT#level=0 { SUM { n } }', rows);
    expect(running.values[5000]).toBe(1);
    expect(running.ms).toBeLessThan(500);
  });

  it('stays fast when a duplicated item forces de-duplication near the top only', () => {
    const rows = wide(5000);
    rows.push({ id: 'dup', depth: 2, item: 'I0', vars: { n: 1 } });
    const sum = timeAll('SUM { n }', rows);
    expect(sum.values[0]).toBe(5001);
    expect(sum.ms).toBeLessThan(500);
  });
});
