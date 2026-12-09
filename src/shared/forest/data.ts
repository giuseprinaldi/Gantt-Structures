/**
 * Uniform read access to "the thing a row shows", whatever kind of item it is:
 * a Jira issue, a local task, a folder, a group row or a generator.
 */
import type { FieldDef, GeneratorSpec, GroupInfo, Issue, ItemId, JiraMeta, LocalItem } from '../types';
import { itemLocalId, itemType } from '../values';
import type { ValueSource } from './ops';

export interface ForestData {
  issues: Record<string, Issue>;
  items: Record<string, LocalItem>;
  groups: Record<ItemId, GroupInfo>;
}

export interface ItemSource extends ValueSource {
  field(fieldId: string): FieldDef | undefined;
  issue(item: ItemId): Issue | undefined;
  local(item: ItemId): LocalItem | undefined;
  summary(item: ItemId): string;
}

export function makeItemSource(data: ForestData, meta: JiraMeta): ItemSource {
  const fields = new Map(meta.fields.map((f) => [f.id, f]));
  const issue = (item: ItemId) => (item.startsWith('issue/') ? data.issues[item.slice(6)] : undefined);
  const local = (item: ItemId) => {
    const type = itemType(item);
    return type === 'folder' || type === 'task' || type === 'generator' ? data.items[itemLocalId(item)] : undefined;
  };
  const fieldValue = (item: ItemId, fieldId: string): unknown => {
    switch (itemType(item)) {
      case 'issue':
        return issue(item)?.fields[fieldId] ?? null;
      case 'task': {
        const t = local(item);
        return t?.type === 'task' ? t.fields[fieldId] ?? null : null;
      }
      case 'folder': {
        const f = local(item);
        return fieldId === 'summary' && f?.type === 'folder' ? f.name : null;
      }
      case 'group': {
        const g = data.groups[item];
        if (!g) return null;
        if (fieldId === 'summary') return g.label;
        return fieldId === g.fieldId ? g.value : null;
      }
      case 'generator': {
        const g = local(item);
        return fieldId === 'summary' && g?.type === 'generator' ? describeGenerator(g.spec, meta) : null;
      }
      default:
        return null;
    }
  };
  return {
    fieldValue,
    fieldKind: (fieldId) => fields.get(fieldId)?.kind,
    fieldName: (fieldId) => fields.get(fieldId)?.name ?? fieldId,
    field: (fieldId) => fields.get(fieldId),
    issue,
    local,
    summary: (item) => String(fieldValue(item, 'summary') ?? ''),
  };
}

function levelsText(levels: { from?: number; to?: number } | undefined): string {
  if (!levels || (levels.from === undefined && levels.to === undefined)) return '';
  const from = levels.from ?? 1;
  if (levels.to === undefined) return ` (level ${from} and below)`;
  return from === levels.to ? ` (level ${from})` : ` (levels ${from}-${levels.to})`;
}

export interface HierarchyLevel {
  level: number;
  /** The issue types on this level, as Jira names them. */
  names: string[];
}

/** The levels of Jira's issue hierarchy that have issue types, top level first. */
export function hierarchyLevels(issueTypes: JiraMeta['issueTypes']): HierarchyLevel[] {
  const byLevel = new Map<number, string[]>();
  for (const type of issueTypes) {
    const level = type.subtask ? -1 : type.level;
    const names = byLevel.get(level) ?? [];
    if (!names.includes(type.name)) names.push(type.name);
    byLevel.set(level, names);
  }
  return [...byLevel].map(([level, names]) => ({ level, names })).sort((a, b) => b.level - a.level);
}

/** What to call a level in a sentence: "Initiative", "Story, Task, Bug", "sub-tasks". */
export function levelLabel(issueTypes: JiraMeta['issueTypes'], level: number): string {
  if (level < 0) return 'sub-tasks';
  const names = hierarchyLevels(issueTypes).find((l) => l.level === level)?.names ?? [];
  return names.length ? names.join(', ') : `level ${level}`;
}

/** A one-line plain-language description of what a generator does. */
export function describeGenerator(spec: GeneratorSpec, meta: Pick<JiraMeta, 'fields' | 'linkTypes' | 'issueTypes'>): string {
  const fieldName = (id: string) => meta.fields.find((f) => f.id === id)?.name ?? id;
  switch (spec.kind) {
    case 'insert-jql':
      return `Insert issues: ${spec.jql || '(all issues)'}`;
    case 'insert-board':
      return `Insert issues from board ${spec.boardId}`;
    case 'extend-children': {
      const what = spec.mode === 'subtasks' ? 'sub-tasks' : spec.mode === 'epic' ? 'child issues' : 'child issues and sub-tasks';
      const stop = spec.mode !== 'subtasks' && spec.minLevel !== undefined && spec.minLevel > 0 ? `, down to ${levelLabel(meta.issueTypes, spec.minLevel)}` : '';
      return `Add ${what}${stop}${levelsText(spec.levels)}`;
    }
    case 'extend-links': {
      const type = meta.linkTypes.find((t) => t.id === spec.linkTypeId);
      const how =
        spec.direction === 'both'
          ? `${type?.name ?? 'linked'} (either direction)`
          : spec.direction === 'outward'
            ? type?.outward ?? 'links to'
            : type?.inward ?? 'is linked from';
      return `Add linked issues: ${how}${levelsText(spec.levels)}`;
    }
    case 'filter-jql':
      return `Filter: ${spec.jql}${levelsText(spec.levels)}`;
    case 'filter-sjql':
      return `Filter by position: ${spec.sjql}`;
    case 'filter-text':
      return `Filter: summary contains "${spec.text}"`;
    case 'filter-duplicates':
      return 'Remove top-level duplicates of child issues';
    case 'group-field':
      return `Group by ${fieldName(spec.fieldId)}${spec.level && spec.level > 1 ? ` (level ${spec.level})` : ''}`;
    case 'sort-field':
      return `Sort by ${fieldName(spec.fieldId)}${spec.descending ? ', descending' : ''}${levelsText(spec.levels)}`;
    case 'sort-formula':
      return `Sort by formula${spec.descending ? ', descending' : ''}${levelsText(spec.levels)}`;
  }
}

export function generatorCategory(spec: GeneratorSpec): 'insert' | 'extend' | 'filter' | 'group' | 'sort' {
  return spec.kind.split('-')[0] as 'insert' | 'extend' | 'filter' | 'group' | 'sort';
}
