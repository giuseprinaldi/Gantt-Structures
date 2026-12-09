/**
 * S-JQL: a query language over where rows sit in a structure.
 *
 *   child of root                                  second-level rows
 *   descendant of PROJ-12 and [assignee is empty]  unassigned work under PROJ-12
 *   root and descendants in [resolution is empty]  top-level rows with unresolved work below
 *   [type = Task] and parent not in [type = Epic]  tasks not directly under an epic
 *   sibling is empty                               rows with no siblings
 *
 * Basic constraints: `[jql]`, `root`, `leaf`, issue keys (`A-1, A-2`), `folder(name)`,
 * `item(type, name)`, `row_id n`, `empty`.
 * Relations: child, parent, descendant, ancestor, sibling, prevSibling, nextSibling,
 * self, issue, each also as `...OrSelf` / `...OrIssue`, used with IN/IS/= ("has such a
 * relative matching"), NOT IN/IS NOT/!= ("has none") or OF ("is that relative of").
 */
import { ancestorsOf, descendantsOf } from '../forest/tree';
import type { ForestIndex } from '../forest/tree';
import { itemType } from '../values';

export class SjqlError extends Error {
  constructor(message: string, readonly position?: number) {
    super(message);
    this.name = 'SjqlError';
  }
}

type Relation = 'child' | 'parent' | 'descendant' | 'ancestor' | 'sibling' | 'prevsibling' | 'nextsibling' | 'self' | 'issue';

export type SjqlNode =
  | { type: 'and' | 'or'; left: SjqlNode; right: SjqlNode }
  | { type: 'not'; operand: SjqlNode }
  | { type: 'jql'; jql: string }
  | { type: 'root' }
  | { type: 'leaf' }
  | { type: 'empty' }
  | { type: 'keys'; keys: string[] }
  | { type: 'folder'; name: string }
  | { type: 'item'; itemType: string; name: string }
  | { type: 'rowId'; ids: string[] }
  | { type: 'relation'; relation: Relation; orSelf: boolean; issuesOnly: boolean; op: 'in' | 'notIn' | 'of'; operand: SjqlNode };

interface Token {
  kind: 'word' | 'jql' | 'string' | 'punct' | 'end';
  text: string;
  pos: number;
}

function tokenize(src: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '[') {
      // Bracketed JQL may itself contain brackets (cf[10010]) and quoted strings.
      let depth = 1;
      let j = i + 1;
      let quote: string | null = null;
      for (; j < src.length && depth > 0; j++) {
        const c = src[j]!;
        if (quote) {
          if (c === '\\') j++;
          else if (c === quote) quote = null;
        } else if (c === '"' || c === "'") quote = c;
        else if (c === '[') depth++;
        else if (c === ']') depth--;
      }
      if (depth > 0) throw new SjqlError('Missing closing "]".', i);
      out.push({ kind: 'jql', text: src.slice(i + 1, j - 1).trim(), pos: i });
      i = j;
      continue;
    }
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      let text = '';
      for (; j < src.length && src[j] !== ch; j++) {
        if (src[j] === '\\' && j + 1 < src.length) j++;
        text += src[j];
      }
      if (j >= src.length) throw new SjqlError('Missing closing quote.', i);
      out.push({ kind: 'string', text, pos: i });
      i = j + 1;
      continue;
    }
    if (ch === '!' && src[i + 1] === '=') {
      out.push({ kind: 'punct', text: '!=', pos: i });
      i += 2;
      continue;
    }
    if ('(),=!'.includes(ch)) {
      out.push({ kind: 'punct', text: ch, pos: i });
      i++;
      continue;
    }
    let j = i;
    while (j < src.length && !/[\s()[\],=!"']/.test(src[j]!)) j++;
    out.push({ kind: 'word', text: src.slice(i, j), pos: i });
    i = j;
  }
  out.push({ kind: 'end', text: '', pos: src.length });
  return out;
}

const RELATIONS: Record<string, Relation> = {
  child: 'child', children: 'child',
  parent: 'parent', parents: 'parent',
  descendant: 'descendant', descendants: 'descendant',
  ancestor: 'ancestor', ancestors: 'ancestor',
  sibling: 'sibling', siblings: 'sibling',
  prevsibling: 'prevsibling', nextsibling: 'nextsibling',
  self: 'self', issue: 'issue',
};

function parseRelationWord(word: string): { relation: Relation; orSelf: boolean; issuesOnly: boolean } | null {
  const w = word.toLowerCase();
  if (RELATIONS[w]) return { relation: RELATIONS[w]!, orSelf: false, issuesOnly: false };
  for (const suffix of ['orself', 'orissue'] as const) {
    if (w.endsWith(suffix) && RELATIONS[w.slice(0, -suffix.length)]) {
      return { relation: RELATIONS[w.slice(0, -suffix.length)]!, orSelf: true, issuesOnly: suffix === 'orissue' };
    }
  }
  // issueOrAncestor / selfOrParent style
  for (const prefix of ['selfor', 'issueor'] as const) {
    if (w.startsWith(prefix) && RELATIONS[w.slice(prefix.length)]) {
      return { relation: RELATIONS[w.slice(prefix.length)]!, orSelf: true, issuesOnly: prefix === 'issueor' };
    }
  }
  return null;
}

const ISSUE_KEY = /^[A-Za-z][A-Za-z0-9_]*-\d+$/;

class Parser {
  private i = 0;
  constructor(private readonly tokens: Token[]) {}

  private peek(offset = 0): Token {
    return this.tokens[Math.min(this.i + offset, this.tokens.length - 1)]!;
  }
  private next(): Token {
    return this.tokens[this.i++] ?? this.tokens[this.tokens.length - 1]!;
  }
  private isWord(word: string, offset = 0): boolean {
    const t = this.peek(offset);
    return t.kind === 'word' && t.text.toLowerCase() === word;
  }
  private isPunct(text: string, offset = 0): boolean {
    const t = this.peek(offset);
    return t.kind === 'punct' && t.text === text;
  }
  private expectPunct(text: string): void {
    const t = this.next();
    if (t.kind !== 'punct' || t.text !== text) throw new SjqlError(`Expected "${text}".`, t.pos);
  }

  parse(): SjqlNode {
    const node = this.parseOr();
    const t = this.peek();
    if (t.kind !== 'end') throw new SjqlError(`Unexpected "${t.text}".`, t.pos);
    return node;
  }

  private parseOr(): SjqlNode {
    let left = this.parseAnd();
    while (this.isWord('or')) {
      this.next();
      left = { type: 'or', left, right: this.parseAnd() };
    }
    return left;
  }

  private parseAnd(): SjqlNode {
    let left = this.parseUnary();
    while (this.isWord('and')) {
      this.next();
      left = { type: 'and', left, right: this.parseUnary() };
    }
    return left;
  }

  private parseUnary(): SjqlNode {
    if (this.isWord('not')) {
      this.next();
      return { type: 'not', operand: this.parseUnary() };
    }
    return this.parseRelation();
  }

  /** A relation applied to one operand, which may itself be a relation: "child of child of root". */
  private parseRelation(): SjqlNode {
    const t = this.peek();
    if (t.kind === 'word') {
      const rel = parseRelationWord(t.text);
      if (rel && this.startsOperator(1)) {
        this.next();
        const op = this.parseOperator();
        return { type: 'relation', ...rel, op, operand: this.parseRelation() };
      }
    }
    return this.parseOperand();
  }

  private startsOperator(offset: number): boolean {
    return (
      this.isWord('in', offset) || this.isWord('is', offset) || this.isWord('of', offset) ||
      this.isWord('not', offset) || this.isPunct('=', offset) || this.isPunct('!=', offset)
    );
  }

  private parseOperator(): 'in' | 'notIn' | 'of' {
    const t = this.next();
    const w = t.text.toLowerCase();
    if (t.kind === 'punct' && t.text === '=') return 'in';
    if (t.kind === 'punct' && t.text === '!=') return 'notIn';
    if (w === 'of') return 'of';
    if (w === 'in') return 'in';
    if (w === 'is') {
      if (this.isWord('not')) {
        this.next();
        return 'notIn';
      }
      return 'in';
    }
    if (w === 'not' && this.isWord('in')) {
      this.next();
      return 'notIn';
    }
    throw new SjqlError('Expected IN, NOT IN, IS, IS NOT, OF, = or !=.', t.pos);
  }

  private parseOperand(): SjqlNode {
    const t = this.next();
    if (t.kind === 'punct' && t.text === '(') {
      const inner = this.parseOr();
      this.expectPunct(')');
      return inner;
    }
    if (t.kind === 'jql') return { type: 'jql', jql: t.text };
    if (t.kind !== 'word') throw new SjqlError(`Unexpected "${t.text || 'end of query'}".`, t.pos);
    const w = t.text.toLowerCase();
    if (w === 'root') return { type: 'root' };
    if (w === 'leaf') return { type: 'leaf' };
    if (w === 'empty') return { type: 'empty' };
    if (w === 'folder' || w === 'item') {
      this.expectPunct('(');
      const args: string[] = [];
      while (!this.isPunct(')')) {
        const a = this.next();
        if (a.kind === 'end') throw new SjqlError('Missing ")".', a.pos);
        if (a.kind === 'punct' && a.text === ',') continue;
        args.push(a.text);
      }
      this.expectPunct(')');
      if (w === 'folder') return { type: 'folder', name: args.join(' ') };
      if (args.length < 1) throw new SjqlError('item() needs a type.', t.pos);
      return { type: 'item', itemType: args[0]!.toLowerCase(), name: args.slice(1).join(' ') };
    }
    if (w === 'row_id') {
      const ids: string[] = [];
      do {
        if (this.isPunct(',')) this.next();
        const id = this.next();
        if (id.kind !== 'word' && id.kind !== 'string') throw new SjqlError('row_id needs a row id.', id.pos);
        ids.push(id.text);
      } while (this.isPunct(','));
      return { type: 'rowId', ids };
    }
    if (ISSUE_KEY.test(t.text)) {
      const keys = [t.text.toUpperCase()];
      while (this.isPunct(',') && this.peek(1).kind === 'word' && ISSUE_KEY.test(this.peek(1).text)) {
        this.next();
        keys.push(this.next().text.toUpperCase());
      }
      return { type: 'keys', keys };
    }
    throw new SjqlError(`Unknown term "${t.text}".`, t.pos);
  }
}

export function parseSjql(text: string): SjqlNode {
  if (!text.trim()) throw new SjqlError('The query is empty.');
  return new Parser(tokenize(text)).parse();
}

/** The distinct JQL fragments a query contains, so their matches can be fetched before evaluating. */
export function collectJql(node: SjqlNode, out: Set<string> = new Set()): Set<string> {
  switch (node.type) {
    case 'jql':
      out.add(node.jql);
      break;
    case 'and':
    case 'or':
      collectJql(node.left, out);
      collectJql(node.right, out);
      break;
    case 'not':
    case 'relation':
      collectJql(node.operand, out);
      break;
  }
  return out;
}

export interface SjqlEnv {
  index: ForestIndex;
  /** Whether the row's issue matches a JQL fragment (pre-resolved by the caller). */
  matchesJql(rowId: string, jql: string): boolean;
  /** Display name of the row's item, for folder() and item(). */
  nameOf(rowId: string): string;
}

function nameMatches(name: string, pattern: string): boolean {
  if (!pattern || pattern === '*') return true;
  const regex = /^\/(.*)\/$/.exec(pattern);
  if (regex) {
    try {
      return new RegExp(regex[1]!, 'i').test(name);
    } catch {
      return false;
    }
  }
  const exact = /^"(.*)"$/.exec(pattern);
  if (exact) return name.toLowerCase() === exact[1]!.toLowerCase();
  const words = name.toLowerCase().split(/\s+/);
  return pattern
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((p) => words.some((w) => w.startsWith(p)));
}

/** Returns the ids of the rows matching the query. */
export function evaluateSjql(node: SjqlNode, env: SjqlEnv): Set<string> {
  const { index } = env;
  const all = index.rows.map((r) => r.id);
  const isIssue = (id: string) => itemType(index.byId.get(id)!.item) === 'issue';

  const relatives = (id: string, relation: Relation): string[] => {
    switch (relation) {
      case 'child':
        return index.children.get(id) ?? [];
      case 'parent': {
        const p = index.parent.get(id) ?? null;
        return p === null ? [] : [p];
      }
      case 'descendant':
        return descendantsOf(index, id);
      case 'ancestor':
        return ancestorsOf(index, id);
      case 'sibling':
        return (index.children.get(index.parent.get(id) ?? null) ?? []).filter((s) => s !== id);
      case 'prevsibling':
      case 'nextsibling': {
        const sibs = index.children.get(index.parent.get(id) ?? null) ?? [];
        const at = sibs.indexOf(id);
        const other = sibs[relation === 'prevsibling' ? at - 1 : at + 1];
        return other === undefined ? [] : [other];
      }
      case 'self':
        return [id];
      case 'issue':
        return isIssue(id) ? [id] : [];
    }
  };
  /** Rows related to `id` by the relation, including the row itself when the "...OrSelf" form is used. */
  const related = (id: string, n: Extract<SjqlNode, { type: 'relation' }>): string[] => {
    const base = relatives(id, n.relation);
    if (!n.orSelf || n.relation === 'self' || n.relation === 'issue') return base;
    return n.issuesOnly && !isIssue(id) ? base : [id, ...base];
  };

  const evalNode = (n: SjqlNode): Set<string> => {
    switch (n.type) {
      case 'and': {
        const left = evalNode(n.left);
        const right = evalNode(n.right);
        return new Set([...left].filter((id) => right.has(id)));
      }
      case 'or':
        return new Set([...evalNode(n.left), ...evalNode(n.right)]);
      case 'not': {
        const inner = evalNode(n.operand);
        return new Set(all.filter((id) => !inner.has(id)));
      }
      case 'jql':
        return new Set(all.filter((id) => isIssue(id) && env.matchesJql(id, n.jql)));
      case 'root':
        return new Set(index.children.get(null) ?? []);
      case 'leaf':
        return new Set(all.filter((id) => (index.children.get(id) ?? []).length === 0));
      case 'empty':
        return new Set();
      case 'keys': {
        const wanted = new Set(n.keys);
        return new Set(all.filter((id) => isIssue(id) && wanted.has(index.byId.get(id)!.item.slice(6).toUpperCase())));
      }
      case 'folder':
        return new Set(all.filter((id) => itemType(index.byId.get(id)!.item) === 'folder' && nameMatches(env.nameOf(id), n.name)));
      case 'item':
        return new Set(
          all.filter((id) => {
            const type = itemType(index.byId.get(id)!.item);
            return (n.itemType === '*' || n.itemType === type) && nameMatches(env.nameOf(id), n.name);
          }),
        );
      case 'rowId': {
        const wanted = new Set(n.ids);
        return new Set(all.filter((id) => wanted.has(id)));
      }
      case 'relation': {
        if (n.operand.type === 'empty') {
          // "sibling is empty": rows with no such relative at all.
          const none = all.filter((id) => related(id, n).length === 0);
          return new Set(n.op === 'notIn' ? all.filter((id) => !none.includes(id)) : none);
        }
        const operand = evalNode(n.operand);
        if (n.op === 'of') {
          const out = new Set<string>();
          for (const id of operand) for (const r of related(id, n)) out.add(r);
          return out;
        }
        const has = all.filter((id) => related(id, n).some((r) => operand.has(r)));
        if (n.op === 'in') return new Set(has);
        const hasSet = new Set(has);
        return new Set(all.filter((id) => !hasSet.has(id)));
      }
    }
  };
  return evalNode(node);
}
