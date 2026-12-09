import type { ExprItem, ExprValue } from './values';

/**
 * What the formula engine needs from its surroundings: per-row variable values,
 * the shape of the forest, and the results of embedded JQL / S-JQL queries.
 */
export interface ExprHost {
  /**
   * Value of a free variable for a row. `name` is normalized as in
   * `CompiledExpr.variables` (lower-case, spaces and underscores removed), e.g.
   * `storypoints`, `duedate`, `this`, `level`.
   * Dates must be epoch milliseconds (date-only values at local midnight; see
   * `parseDateText`) and durations milliseconds. `null`, booleans and `Date`s
   * are accepted and converted.
   */
  variable(rowId: string, name: string): ExprValue;
  parentOf(rowId: string): string | null;
  childrenOf(rowId: string): readonly string[];
  /** Identity used to de-duplicate rows that show the same item. */
  itemOf(rowId: string): string;
  /** 1 for top-level rows. */
  depthOf(rowId: string): number;
  /** All rows in display order (for #preceding and level 0). */
  allRows(): readonly string[];
  matchesJql(rowId: string, jql: string): boolean;
  matchesSjql(rowId: string, sjql: string): boolean;
  now(): number;
  currentUser(): ExprItem | undefined;
}
