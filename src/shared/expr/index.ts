/**
 * The formula language: compile a formula once, then evaluate it for the rows of a forest.
 *
 *   const compiled = compile('SUM { storyPoints }');
 *   const evaluator = createEvaluator(compiled, host);
 *   evaluator.valueOf(rowId);
 *
 * Neither `compile` nor `valueOf` throws: a bad formula is reported in
 * `CompiledExpr.error`, a failing evaluation as an `ExprError` value.
 */
import { Runtime } from './evaluator';
import { FUNCTIONS, FUNCTION_NAMES as BUILTIN_NAMES } from './functions';
import type { ExprHost } from './host';
import { AGGREGATES, ParseError, parse, resolve } from './parser';
import type { Node } from './parser';
import { err } from './values';
import type { ExprValue } from './values';

export type { ExprHost } from './host';
export type { ExprError, ExprItem, ExprValue } from './values';
export { ExprLambda, isError, isTruthy, toNumber, toText } from './values';
export { parseDateText } from './datetime';

export interface CompiledExpr {
  source: string;
  /** Set when the formula could not be parsed. */
  error?: { message: string; position: number };
  /** Free identifiers the host must resolve, normalized: lower-case, spaces and underscores removed. */
  variables: string[];
  /** Distinct `JQL { ... }` texts, trimmed, so the host can resolve their match sets up front. */
  jql: string[];
  sjql: string[];
}

export interface Evaluator {
  valueOf(rowId: string): ExprValue;
}

/** Parsed trees, kept off the public object so that a CompiledExpr stays plain data. */
const trees = new WeakMap<CompiledExpr, Node>();

export function compile(source: string): CompiledExpr {
  const compiled: CompiledExpr = { source, variables: [], jql: [], sjql: [] };
  if (source.trim() === '') {
    compiled.error = { message: 'The formula is empty', position: 0 };
    return compiled;
  }
  try {
    const tree = parse(source);
    const resolution = resolve(tree, (name) => FUNCTIONS.has(name));
    compiled.variables = resolution.variables;
    compiled.jql = resolution.jql;
    compiled.sjql = resolution.sjql;
    trees.set(compiled, tree);
  } catch (e) {
    if (e instanceof ParseError) compiled.error = { message: e.message, position: e.position };
    else if (e instanceof RangeError) compiled.error = { message: 'The formula is nested too deeply', position: 0 };
    else compiled.error = { message: String(e), position: 0 };
  }
  return compiled;
}

/** Creates an evaluator over one snapshot of the forest; results are memoized per row. */
export function createEvaluator(compiled: CompiledExpr, host: ExprHost): Evaluator {
  // A CompiledExpr that was serialized and revived has lost its tree: compile it again.
  const source = trees.has(compiled) || compiled.error ? compiled : compile(compiled.source);
  const tree = trees.get(source);
  if (!tree) {
    const failure = err(`Formula error: ${source.error?.message ?? 'cannot be parsed'}`, 'SYNTAX');
    return { valueOf: () => failure };
  }
  const runtime = new Runtime(tree, host);
  return { valueOf: (rowId) => runtime.valueOf(rowId) };
}

/** For UI help and autocomplete. */
export const FUNCTION_NAMES: readonly string[] = BUILTIN_NAMES;
export const AGGREGATE_NAMES: readonly string[] = [...AGGREGATES].sort();
