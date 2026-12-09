/**
 * Helpers for the normalized field values described on `Issue` in types.ts:
 * turning them into display text, stable keys, and sort keys.
 */
import { formatDate, formatDateTime, formatDuration } from './dates';
import type { FieldDef, FieldKind, Issue, ItemId, JiraMeta, StatusCategory } from './types';

export function isEmptyValue(v: unknown): boolean {
  return v === null || v === undefined || v === '' || (Array.isArray(v) && v.length === 0);
}

function obj(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/** A stable string identifying a single (non-array) value; '' for empty. */
export function valueKey(v: unknown): string {
  if (isEmptyValue(v)) return '';
  const o = obj(v);
  if (o) return String(o.id ?? o.key ?? o.name ?? JSON.stringify(o));
  return String(v);
}

/** Human-readable text for a single value or an array of values, without kind-specific formatting. */
export function valueLabel(v: unknown): string {
  if (isEmptyValue(v)) return '';
  if (Array.isArray(v)) return v.map(valueLabel).filter(Boolean).join(', ');
  const o = obj(v);
  if (o) return String(o.name ?? o.key ?? o.id ?? '');
  return String(v);
}

/** Display text for a field value, formatted according to the field's kind. */
export function formatFieldValue(v: unknown, kind: FieldKind | undefined): string {
  if (isEmptyValue(v)) return '';
  if (Array.isArray(v)) {
    if (kind === 'links') return v.map((l) => String((l as { key?: string }).key ?? '')).join(', ');
    return v.map((x) => formatFieldValue(x, kind)).filter(Boolean).join(', ');
  }
  switch (kind) {
    case 'date':
      return typeof v === 'string' ? formatDate(v) : String(v);
    case 'datetime':
      return typeof v === 'string' ? formatDateTime(v) : String(v);
    case 'duration':
      return typeof v === 'number' ? formatDuration(v) : String(v);
    case 'number':
      return typeof v === 'number' ? formatNumber(v) : String(v);
    case 'parent':
      return String(obj(v)?.key ?? '');
    default:
      return valueLabel(v);
  }
}

export function formatNumber(n: number, decimals?: number): string {
  if (!Number.isFinite(n)) return '';
  if (decimals !== undefined) return n.toFixed(decimals);
  return String(Math.round(n * 100) / 100);
}

const CATEGORY_ORDER: Record<StatusCategory, number> = { new: 0, indeterminate: 1, done: 2 };

/**
 * A key that orders values of one field sensibly: numbers numerically, dates
 * chronologically, priorities by urgency, statuses by category, the rest by name.
 * Returns undefined for empty values so callers can place them last.
 */
export function sortKey(v: unknown, kind: FieldKind | undefined): number | string | undefined {
  if (isEmptyValue(v)) return undefined;
  if (Array.isArray(v)) return sortKey(v[0], kind);
  if (typeof v === 'number') return v;
  const o = obj(v);
  if (o) {
    switch (kind) {
      case 'priority':
        return typeof o.rank === 'number' ? o.rank : String(o.name ?? '');
      case 'status': {
        const cat = CATEGORY_ORDER[o.category as StatusCategory] ?? 1;
        return `${cat}:${String(o.name ?? '').toLowerCase()}`;
      }
      case 'sprint':
        return `${String(o.startDate ?? '9999')}:${String(o.name ?? '').toLowerCase()}`;
      case 'version':
        return `${String(o.releaseDate ?? '9999')}:${String(o.name ?? '').toLowerCase()}`;
      case 'issuetype':
        return typeof o.level === 'number' ? `${9 - o.level}:${String(o.name ?? '').toLowerCase()}` : String(o.name ?? '');
      default:
        return String(o.name ?? o.key ?? o.id ?? '').toLowerCase();
    }
  }
  return String(v).toLowerCase();
}

/** Compares two sort keys; undefined (empty) always sorts last regardless of direction. */
export function compareSortKeys(
  a: number | string | undefined,
  b: number | string | undefined,
  descending = false,
): number {
  if (a === undefined && b === undefined) return 0;
  if (a === undefined) return 1;
  if (b === undefined) return -1;
  let r: number;
  if (typeof a === 'number' && typeof b === 'number') r = a - b;
  else r = String(a).localeCompare(String(b), undefined, { numeric: true });
  return descending ? -r : r;
}

// ---------------------------------------------------------------------------
// Item ids
// ---------------------------------------------------------------------------

export type ItemType = 'issue' | 'folder' | 'task' | 'generator' | 'group';

export function itemType(item: ItemId): ItemType {
  const slash = item.indexOf('/');
  return (slash < 0 ? item : item.slice(0, slash)) as ItemType;
}

/** The part after the type prefix: an issue key, a local item id, or `<generator>/<value key>` for groups. */
export function itemLocalId(item: ItemId): string {
  const slash = item.indexOf('/');
  return slash < 0 ? '' : item.slice(slash + 1);
}

export const issueItem = (key: string): ItemId => `issue/${key}`;
export const isIssueItem = (item: ItemId): boolean => item.startsWith('issue/');
export const issueKeyOf = (item: ItemId): string | null => (item.startsWith('issue/') ? item.slice(6) : null);

// ---------------------------------------------------------------------------
// Field lookup
// ---------------------------------------------------------------------------

export function fieldMap(meta: Pick<JiraMeta, 'fields'>): Map<string, FieldDef> {
  return new Map(meta.fields.map((f) => [f.id, f]));
}

export function issueField(issue: Issue | undefined, fieldId: string): unknown {
  return issue ? issue.fields[fieldId] ?? null : null;
}

/** Fast non-cryptographic hash (cyrb53) rendered in base 36; used for stable generated row ids. */
export function hashId(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}
