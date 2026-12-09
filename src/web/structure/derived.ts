import { createContext, useContext, useEffect, useMemo } from 'react';
import type { ForestPayload, ForestRow, JiraMeta, User } from '../../shared/types';
import { forestStage, neededJql, valueStage, visibleRows } from '../derive';
import type { ForestStage, ForestStageInput, ValueStage } from '../derive';
import { activeTransforms, useApp, useStructure } from '../store';

export interface Derived {
  payload: ForestPayload;
  meta: JiraMeta;
  user: User;
  input: ForestStageInput;
  stage: ForestStage;
  values: ValueStage;
  /** Rows currently shown, i.e. not inside a collapsed row. */
  rows: ForestRow[];
  /** Row id to its index in `rows`. */
  rowIndex: Map<string, number>;
}

/** Computes everything the structure page shows from the stored state. Returns null until the forest has loaded. */
export function useDerived(): Derived | null {
  const meta = useApp((s) => s.meta)!;
  const user = useApp((s) => s.session)!.user;
  const payload = useStructure((s) => s.payload);
  const columns = useStructure((s) => s.columns);
  const adHoc = useStructure((s) => s.transforms);
  const activeQuick = useStructure((s) => s.activeQuick);
  const search = useStructure((s) => s.search);
  const matchSets = useStructure((s) => s.matchSets);
  const automationMode = useStructure((s) => s.automationMode);
  const collapsed = useStructure((s) => s.collapsed);
  const ensureMatches = useStructure((s) => s.ensureMatches);

  const transforms = useMemo(() => activeTransforms({ payload, activeQuick, transforms: adHoc }), [payload, activeQuick, adHoc]);
  // "Now" moves only when the data does, so formulas using NOW() stay stable between renders.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const now = useMemo(() => Date.now(), [payload?.etag]);

  const input = useMemo<ForestStageInput | null>(
    () => (payload ? { payload, meta, user, transforms, search, matchSets, automationMode, columns, now } : null),
    [payload, meta, user, transforms, search, matchSets, automationMode, columns, now],
  );

  const jqls = useMemo(() => (input ? neededJql(input) : []), [input]);
  const jqlKey = jqls.join('\n');
  useEffect(() => {
    if (payload) void ensureMatches(jqls);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jqlKey, payload?.etag, ensureMatches]);

  const stage = useMemo(() => (input ? forestStage(input) : null), [input]);
  const values = useMemo(() => (stage && input ? valueStage(stage, input) : null), [stage, input]);
  const rows = useMemo(() => (stage ? visibleRows(stage, collapsed) : []), [stage, collapsed]);
  const rowIndex = useMemo(() => new Map(rows.map((r, i) => [r.id, i])), [rows]);

  return useMemo(
    () => (payload && input && stage && values ? { payload, meta, user, input, stage, values, rows, rowIndex } : null),
    [payload, meta, user, input, stage, values, rows, rowIndex],
  );
}

export const DerivedContext = createContext<Derived | null>(null);

export function useDerivedContext(): Derived {
  const d = useContext(DerivedContext);
  if (!d) throw new Error('No structure is open.');
  return d;
}
