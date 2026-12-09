/**
 * Application state. One store for the session and reference data, one for the
 * structure that is open. Derived data (transformed rows, cell values) is not
 * kept here; see derive.ts.
 */
import { create } from 'zustand';
import type { GanttPatch, StructureOp } from '../shared/api';
import { atLeast, toWriteForm } from '../shared/defaults';
import type {
  ColumnSpec,
  ForestPayload,
  Issue,
  ItemId,
  JiraMeta,
  QuickTransform,
  Session,
  TransformSpec,
  ViewDoc,
} from '../shared/types';
import { issueKeyOf, itemLocalId, itemType } from '../shared/values';
import { ApiFailure, api, errorMessage, setMockUserId, setSignInPath } from './api';
import type { SearchState } from './derive';

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

export interface Toast {
  id: number;
  kind: 'info' | 'error' | 'success';
  text: string;
}

interface AppState {
  session: Session | null;
  meta: JiraMeta | null;
  views: ViewDoc[];
  theme: 'light' | 'dark';
  toasts: Toast[];
  bootError: string | null;
  boot(): Promise<void>;
  switchUser(id: string): void;
  reloadViews(): Promise<void>;
  toggleTheme(): void;
  toast(text: string, kind?: Toast['kind']): void;
  dismissToast(id: number): void;
}

let toastSeq = 1;

function loadLocal<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function saveLocal(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Not being able to remember a preference is not worth interrupting anyone for.
  }
}

export const useApp = create<AppState>()((set, get) => ({
  session: null,
  meta: null,
  views: [],
  theme: loadLocal<'light' | 'dark'>(
    'lace.theme',
    typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
  ),
  toasts: [],
  bootError: null,
  async boot() {
    try {
      const [session, meta, views] = await Promise.all([api.session(), api.meta(), api.views()]);
      setSignInPath(session.signInPath ?? null);
      set({ session, meta, views, bootError: null });
    } catch (err) {
      set({ bootError: errorMessage(err) });
    }
  },
  switchUser(id) {
    setMockUserId(id);
    location.reload();
  },
  async reloadViews() {
    set({ views: await api.views() });
  },
  toggleTheme() {
    const theme = get().theme === 'dark' ? 'light' : 'dark';
    saveLocal('lace.theme', theme);
    set({ theme });
  },
  toast(text, kind = 'info') {
    const id = toastSeq++;
    set({ toasts: [...get().toasts, { id, kind, text }] });
    setTimeout(() => get().dismissToast(id), kind === 'error' ? 9000 : 4000);
  },
  dismissToast(id) {
    set({ toasts: get().toasts.filter((t) => t.id !== id) });
  },
}));

export const toast = (text: string, kind?: Toast['kind']) => useApp.getState().toast(text, kind);

// ---------------------------------------------------------------------------
// The open structure
// ---------------------------------------------------------------------------

export interface GanttView {
  /** Pixels per day. */
  zoom: number;
  showDependencies: boolean;
  showCritical: boolean;
  showBaseline: boolean;
  showProgress: boolean;
  showOverdue: boolean;
  showLabels: boolean;
  showWorkload: boolean;
}

export interface Clipboard {
  mode: 'cut' | 'copy';
  rowIds: string[];
}

/** What the viewer has set up for one structure; remembered in the browser. */
interface LocalPrefs {
  viewId?: string;
  columns?: ColumnSpec[];
  collapsed?: string[];
  activeQuick?: string[];
  gantt?: Partial<GanttView>;
  showGantt?: boolean;
  gridWidth?: number;
  rowHeight?: number;
}

export type SidePanel = { kind: 'details'; item: ItemId } | { kind: 'search' } | { kind: 'history' } | { kind: 'info' } | null;

interface StructureState {
  id: string | null;
  payload: ForestPayload | null;
  loading: boolean;
  error: string | null;
  busy: number;

  viewId: string | null;
  columns: ColumnSpec[];
  viewDirty: boolean;

  collapsed: Set<string>;
  selection: Set<string>;
  focus: string | null;
  anchor: string | null;
  editing: { rowId: string; columnId: string } | null;

  transforms: TransformSpec[];
  activeQuick: string[];
  search: SearchState | null;
  matchSets: Map<string, Set<string>>;
  matchEtag: string;

  automationMode: boolean;
  showGantt: boolean;
  gridWidth: number;
  /** Height of the workload panel under the chart, so the grid can leave the same space free. */
  chartFootHeight: number;
  rowHeight: number;
  panel: SidePanel;
  gantt: GanttView;
  clipboard: Clipboard | null;
  /** Rows to scroll to and flash after the next refresh (e.g. something just created). */
  reveal: string | null;

  open(id: string): Promise<void>;
  close(): void;
  refresh(force?: boolean): Promise<void>;
  ensureMatches(jqls: string[]): Promise<void>;

  /** Runs a write: shows any failure as a message and refreshes the forest afterwards. */
  run(work: () => Promise<void>): Promise<boolean>;
  ops(ops: StructureOp[], opts?: { quiet?: boolean }): Promise<boolean>;
  updateIssue(key: string, fields: Record<string, unknown>): Promise<boolean>;
  /** Writes one field of an issue or local task, given a normalized value. */
  setField(item: ItemId, fieldId: string, value: unknown): Promise<boolean>;
  transition(key: string, transitionId: string): Promise<boolean>;
  patchGantt(patch: GanttPatch): Promise<boolean>;
  saveQuickTransforms(list: QuickTransform[]): Promise<void>;
  /** Undoes (or redoes) the last change to the structure itself. Date changes are undone by `undoLast`. */
  undo(redo?: boolean): Promise<boolean>;

  setView(view: ViewDoc): void;
  setColumns(columns: ColumnSpec[]): void;
  markViewSaved(view: ViewDoc): void;

  toggleCollapsed(rowId: string): void;
  setCollapsed(ids: Iterable<string>): void;
  select(rowId: string, mode: 'single' | 'toggle' | 'range', order: string[]): void;
  setSelection(ids: Iterable<string>, focus?: string | null): void;
  setFocus(rowId: string | null): void;
  setEditing(editing: StructureState['editing']): void;

  setSearch(search: SearchState | null): void;
  setTransforms(list: TransformSpec[]): void;
  toggleQuick(id: string): void;
  toggleSort(columnId: string): void;

  set(patch: Partial<Pick<StructureState, 'automationMode' | 'showGantt' | 'gridWidth' | 'chartFootHeight' | 'rowHeight' | 'panel' | 'clipboard' | 'reveal'>>): void;
  setGantt(patch: Partial<GanttView>): void;
}

const DEFAULT_GANTT: GanttView = {
  zoom: 16,
  showDependencies: true,
  showCritical: false,
  showBaseline: false,
  showProgress: true,
  showOverdue: true,
  showLabels: true,
  showWorkload: false,
};

const prefsKey = (id: string) => `lace.structure.${id}`;

function persist(get: () => StructureState): void {
  const s = get();
  if (!s.id) return;
  const prefs: LocalPrefs = {
    viewId: s.viewId ?? undefined,
    columns: s.viewDirty ? s.columns : undefined,
    collapsed: [...s.collapsed],
    activeQuick: s.activeQuick,
    gantt: s.gantt,
    showGantt: s.showGantt,
    gridWidth: s.gridWidth,
    rowHeight: s.rowHeight,
  };
  saveLocal(prefsKey(s.id), prefs);
}

let pollTimer: ReturnType<typeof setInterval> | null = null;

/**
 * The order of undoable changes made in this session. Changes to the structure
 * are undone by the server; date changes are undone here by writing the old
 * dates back. One list keeps Undo stepping back through both in the order they
 * happened.
 */
export type UndoKind = 'structure' | 'dates';
export interface DateUndoEntry {
  label: string;
  /** Dates to write back, by task id. */
  restore: Map<string, { start: number | null; end: number | null }>;
}
export const useUndoLog = create<{ undo: UndoKind[]; redo: UndoKind[]; dates: DateUndoEntry[]; redoDates: DateUndoEntry[] }>()(() => ({
  undo: [],
  redo: [],
  dates: [],
  redoDates: [],
}));

/** Records a new change; anything that had been undone can no longer be redone. */
export function noteChange(kind: UndoKind, entry?: DateUndoEntry): void {
  useUndoLog.setState((s) => ({
    undo: [...s.undo, kind].slice(-50),
    redo: [],
    redoDates: [],
    dates: entry ? [...s.dates, entry].slice(-50) : s.dates,
  }));
}

export const useStructure = create<StructureState>()((set, get) => {
  /** Runs a write, shows any failure, and refreshes the forest afterwards. */
  const write = async (work: () => Promise<void>): Promise<boolean> => {
    set({ busy: get().busy + 1 });
    try {
      await work();
      return true;
    } catch (err) {
      toast(errorMessage(err), 'error');
      return false;
    } finally {
      set({ busy: get().busy - 1 });
      await get().refresh();
    }
  };

  const patchIssue = (issue: Issue) => {
    const payload = get().payload;
    if (payload?.issues[issue.key]) set({ payload: { ...payload, issues: { ...payload.issues, [issue.key]: issue } } });
  };

  return {
    id: null,
    payload: null,
    loading: false,
    error: null,
    busy: 0,
    viewId: null,
    columns: [],
    viewDirty: false,
    collapsed: new Set(),
    selection: new Set(),
    focus: null,
    anchor: null,
    editing: null,
    transforms: [],
    activeQuick: [],
    search: null,
    matchSets: new Map(),
    matchEtag: '',
    automationMode: false,
    showGantt: false,
    gridWidth: 620,
    chartFootHeight: 0,
    rowHeight: 30,
    panel: null,
    gantt: DEFAULT_GANTT,
    clipboard: null,
    reveal: null,

    async open(id) {
      const prefs = loadLocal<LocalPrefs>(prefsKey(id), {});
      useUndoLog.setState({ undo: [], redo: [], dates: [], redoDates: [] });
      set({
        id, payload: null, loading: true, error: null, selection: new Set(), focus: null, anchor: null, editing: null,
        transforms: [], search: null, matchSets: new Map(), matchEtag: '', automationMode: false, panel: null,
        clipboard: null, activeQuick: prefs.activeQuick ?? [], collapsed: new Set(prefs.collapsed ?? []),
        gantt: { ...DEFAULT_GANTT, ...(prefs.gantt ?? {}) }, gridWidth: prefs.gridWidth ?? 620, rowHeight: prefs.rowHeight ?? 30,
      });
      try {
        const payload = await api.forest(id);
        if (get().id !== id || !payload) return;
        const views = useApp.getState().views;
        const wanted = prefs.viewId ?? payload.structure.defaultViewId ?? (payload.structure.gantt.enabled ? 'builtin-gantt' : 'builtin-planning');
        const view = views.find((v) => v.id === wanted) ?? views[0];
        // A large structure opens with only its top levels expanded.
        const collapsed = prefs.collapsed
          ? new Set(prefs.collapsed)
          : new Set(payload.rows.length > 250 ? payload.rows.filter((r) => r.depth >= 1).map((r) => r.id) : []);
        set({
          payload,
          loading: false,
          viewId: view?.id ?? null,
          columns: prefs.columns ?? view?.columns ?? [],
          viewDirty: Boolean(prefs.columns),
          showGantt: prefs.showGantt ?? payload.structure.gantt.enabled,
          collapsed,
          activeQuick: (prefs.activeQuick ?? []).filter((q) => payload.structure.quickTransforms.some((t) => t.id === q)),
        });
      } catch (err) {
        if (get().id === id) set({ loading: false, error: errorMessage(err) });
      }
      if (pollTimer) clearInterval(pollTimer);
      pollTimer = setInterval(() => {
        const s = get();
        if (s.id && !s.busy && !s.editing && document.visibilityState === 'visible') void s.refresh();
      }, 8000);
    },

    close() {
      if (pollTimer) clearInterval(pollTimer);
      pollTimer = null;
      set({ id: null, payload: null, error: null });
    },

    async refresh(force = false) {
      const { id, payload } = get();
      if (!id) return;
      try {
        const next = await api.forest(id, force ? undefined : payload?.etag);
        if (next && get().id === id) set({ payload: next, error: null });
      } catch (err) {
        if (err instanceof ApiFailure && err.status === 404) set({ error: err.message, payload: null });
        // Other failures while polling are transient; the next poll retries.
      }
    },

    async ensureMatches(jqls) {
      const { payload, matchSets, matchEtag } = get();
      if (!payload) return;
      const stale = matchEtag !== payload.etag;
      const wanted = jqls.filter((j) => stale || !matchSets.has(j));
      if (!wanted.length) {
        if (stale) set({ matchEtag: payload.etag });
        return;
      }
      const keys = Object.keys(payload.issues);
      const etag = payload.etag;
      const results = await Promise.all(
        wanted.map(async (jql) => {
          try {
            return [jql, new Set(await api.match(jql, keys))] as const;
          } catch (err) {
            toast(`"${jql}": ${errorMessage(err)}`, 'error');
            return [jql, new Set<string>()] as const;
          }
        }),
      );
      if (get().payload?.etag !== etag) return;
      const next = new Map(stale ? [] : get().matchSets);
      // Keep earlier results for queries still in use so the view does not flicker while refreshing.
      if (stale) for (const [jql, set] of matchSets) if (jqls.includes(jql)) next.set(jql, set);
      for (const [jql, keySet] of results) next.set(jql, keySet);
      set({ matchSets: next, matchEtag: etag });
    },

    run: (work) => write(work),

    async ops(ops, opts) {
      const id = get().id;
      if (!id) return false;
      return write(async () => {
        const res = await api.ops(id, ops);
        if (!opts?.quiet) for (const message of res.messages) toast(message, 'success');
        const created = res.createdRowIds[0];
        if (created) set({ reveal: created });
        if (res.undoable) noteChange('structure');
      });
    },

    async updateIssue(key, fields) {
      return write(async () => patchIssue(await api.updateIssue(key, fields)));
    },

    async setField(item, fieldId, value) {
      const meta = useApp.getState().meta;
      const def = meta?.fields.find((f) => f.id === fieldId);
      if (!def) return false;
      const key = issueKeyOf(item);
      if (key) return get().updateIssue(key, { [fieldId]: toWriteForm(def, value) });
      if (itemType(item) === 'task') return get().ops([{ op: 'updateItem', item, fields: { [fieldId]: value } }], { quiet: true });
      if (itemType(item) === 'folder' && fieldId === 'summary') {
        return get().ops([{ op: 'updateItem', item, name: String(value ?? '') }], { quiet: true });
      }
      return false;
    },

    async transition(key, transitionId) {
      return write(async () => patchIssue(await api.transition(key, transitionId)));
    },

    async patchGantt(patch) {
      const id = get().id;
      if (!id) return false;
      return write(async () => {
        const doc = await api.patchGantt(id, patch);
        const payload = get().payload;
        if (payload) set({ payload: { ...payload, structure: doc } });
      });
    },

    async saveQuickTransforms(list) {
      const id = get().id;
      if (!id) return;
      await write(async () => {
        await api.updateStructure(id, { quickTransforms: list });
      });
      await get().refresh(true);
    },

    async undo(redo = false) {
      const id = get().id;
      if (!id) return false;
      return write(async () => {
        const entry = redo ? await api.redo(id) : await api.undo(id);
        toast(`${redo ? 'Redone' : 'Undone'}: ${entry.summary}`, 'success');
      });
    },

    setView(view) {
      set({ viewId: view.id, columns: view.columns, viewDirty: false });
      persist(get);
    },
    setColumns(columns) {
      set({ columns, viewDirty: true });
      persist(get);
    },
    markViewSaved(view) {
      set({ viewId: view.id, columns: view.columns, viewDirty: false });
      persist(get);
    },

    toggleCollapsed(rowId) {
      const collapsed = new Set(get().collapsed);
      if (!collapsed.delete(rowId)) collapsed.add(rowId);
      set({ collapsed });
      persist(get);
    },
    setCollapsed(ids) {
      set({ collapsed: new Set(ids) });
      persist(get);
    },
    select(rowId, mode, order) {
      const s = get();
      if (mode === 'toggle') {
        const selection = new Set(s.selection);
        if (!selection.delete(rowId)) selection.add(rowId);
        set({ selection, focus: rowId, anchor: rowId });
      } else if (mode === 'range' && s.anchor && order.includes(s.anchor)) {
        const a = order.indexOf(s.anchor);
        const b = order.indexOf(rowId);
        set({ selection: new Set(order.slice(Math.min(a, b), Math.max(a, b) + 1)), focus: rowId });
      } else {
        set({ selection: new Set([rowId]), focus: rowId, anchor: rowId });
      }
    },
    setSelection(ids, focus) {
      const selection = new Set(ids);
      set({ selection, ...(focus !== undefined ? { focus, anchor: focus } : {}) });
    },
    setFocus(rowId) {
      set({ focus: rowId });
    },
    setEditing(editing) {
      set({ editing });
    },

    setSearch(search) {
      set({ search });
    },
    setTransforms(list) {
      set({ transforms: list });
    },
    toggleQuick(id) {
      const active = get().activeQuick;
      set({ activeQuick: active.includes(id) ? active.filter((q) => q !== id) : [...active, id] });
      persist(get);
    },
    toggleSort(columnId) {
      // Click cycles ascending, descending, off. Sorting by another column replaces the current sort.
      const others = get().transforms.filter((t) => t.kind !== 'sort-column');
      const current = get().transforms.find((t) => t.kind === 'sort-column');
      if (current?.kind === 'sort-column' && current.columnId === columnId) {
        set({ transforms: current.descending ? others : [...others, { kind: 'sort-column', columnId, descending: true }] });
      } else {
        set({ transforms: [...others, { kind: 'sort-column', columnId }] });
      }
    },

    set(patch) {
      set(patch);
      persist(get);
    },
    setGantt(patch) {
      set({ gantt: { ...get().gantt, ...patch } });
      persist(get);
    },
  };
});

/** Whether the viewer may change the open structure's rows. */
export function canEdit(payload: ForestPayload | null): boolean {
  return Boolean(payload && !payload.structure.archived && atLeast(payload.access, 'edit'));
}

export function canAutomate(payload: ForestPayload | null): boolean {
  return Boolean(payload && !payload.structure.archived && atLeast(payload.access, 'automate'));
}

export function canControl(payload: ForestPayload | null): boolean {
  return Boolean(payload && atLeast(payload.access, 'control'));
}

/** The active transformations: the quick ones switched on, then the ad hoc ones. */
export function activeTransforms(s: Pick<StructureState, 'payload' | 'activeQuick' | 'transforms'>): TransformSpec[] {
  const quick = s.payload?.structure.quickTransforms ?? [];
  const fromQuick = s.activeQuick.flatMap((id) => quick.find((q) => q.id === id)?.transforms ?? []);
  return [...fromQuick, ...s.transforms];
}

export { itemLocalId };
