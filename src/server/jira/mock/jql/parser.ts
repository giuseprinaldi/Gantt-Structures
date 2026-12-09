/**
 * JQL lexer and parser. Produces a small AST; all meaning (fields, functions,
 * value kinds) is assigned later in evaluate.ts.
 */
import { JqlError } from './errors';

// ---------------------------------------------------------------------------
// Tokens
// ---------------------------------------------------------------------------

type TokenKind = 'lparen' | 'rparen' | 'comma' | 'op' | 'string' | 'word' | 'not' | 'and' | 'or' | 'eof';

interface Token {
  kind: TokenKind;
  text: string;
  pos: number;
}

const WORD_BREAK = new Set(['(', ')', ',', '=', '!', '<', '>', '~', '"', "'", '&', '|']);

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i]!;
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    const pos = i;
    if (c === '(') {
      tokens.push({ kind: 'lparen', text: c, pos });
      i++;
    } else if (c === ')') {
      tokens.push({ kind: 'rparen', text: c, pos });
      i++;
    } else if (c === ',') {
      tokens.push({ kind: 'comma', text: c, pos });
      i++;
    } else if (c === '"' || c === "'") {
      let value = '';
      i++;
      let closed = false;
      while (i < n) {
        const ch = text[i]!;
        if (ch === '\\' && i + 1 < n) {
          const esc = text[i + 1]!;
          value += esc === 'n' ? '\n' : esc === 't' ? '\t' : esc === 'r' ? '\r' : esc;
          i += 2;
        } else if (ch === c) {
          closed = true;
          i++;
          break;
        } else {
          value += ch;
          i++;
        }
      }
      if (!closed) throw new JqlError(`The quoted string starting at position ${pos + 1} is not closed.`, pos);
      tokens.push({ kind: 'string', text: value, pos });
    } else if (c === '=') {
      tokens.push({ kind: 'op', text: '=', pos });
      i++;
    } else if (c === '~') {
      tokens.push({ kind: 'op', text: '~', pos });
      i++;
    } else if (c === '!') {
      const nx = text[i + 1];
      if (nx === '=' || nx === '~') {
        tokens.push({ kind: 'op', text: c + nx, pos });
        i += 2;
      } else {
        tokens.push({ kind: 'not', text: c, pos });
        i++;
      }
    } else if (c === '<' || c === '>') {
      if (text[i + 1] === '=') {
        tokens.push({ kind: 'op', text: c + '=', pos });
        i += 2;
      } else {
        tokens.push({ kind: 'op', text: c, pos });
        i++;
      }
    } else if (c === '&' || c === '|') {
      if (text[i + 1] !== c) throw new JqlError(`Unexpected character '${c}'. Did you mean '${c}${c}'?`, pos);
      tokens.push({ kind: c === '&' ? 'and' : 'or', text: c + c, pos });
      i += 2;
    } else {
      let j = i;
      while (j < n && !/\s/.test(text[j]!) && !WORD_BREAK.has(text[j]!)) j++;
      tokens.push({ kind: 'word', text: text.slice(i, j), pos });
      i = j;
    }
  }
  tokens.push({ kind: 'eof', text: '', pos: n });
  return tokens;
}

// ---------------------------------------------------------------------------
// AST
// ---------------------------------------------------------------------------

export type Operator = '=' | '!=' | '>' | '>=' | '<' | '<=' | '~' | '!~' | 'in' | 'not in' | 'is' | 'is not';

export type SingleOperand =
  | { type: 'empty'; pos: number }
  | { type: 'value'; text: string; quoted: boolean; pos: number }
  | { type: 'func'; name: string; args: string[]; pos: number };

export type Operand = SingleOperand | { type: 'list'; items: SingleOperand[]; pos: number };

export interface ClauseNode {
  type: 'clause';
  field: string;
  fieldPos: number;
  op: Operator;
  operand: Operand;
}

export type Node =
  | { type: 'and'; children: Node[] }
  | { type: 'or'; children: Node[] }
  | { type: 'not'; child: Node }
  | ClauseNode;

export interface OrderTerm {
  field: string;
  pos: number;
  descending: boolean;
}

export interface Query {
  where: Node | null;
  orderBy: OrderTerm[];
}

// ---------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------

const HISTORY_OPERATORS = new Set(['was', 'changed']);
const NOT_A_FIELD = new Set(['and', 'or', 'not', 'in', 'is', 'empty', 'null', 'by', 'asc', 'desc']);

export function parseJql(text: string): Query {
  const tokens = tokenize(text);
  let i = 0;

  const peek = (offset = 0): Token => tokens[Math.min(i + offset, tokens.length - 1)]!;
  const next = (): Token => tokens[Math.min(i++, tokens.length - 1)]!;
  const isWord = (t: Token, word: string): boolean => t.kind === 'word' && t.text.toLowerCase() === word;
  const describe = (t: Token): string => (t.kind === 'eof' ? 'the end of the query' : `'${t.text}'`);

  const atOrderBy = (): boolean => isWord(peek(), 'order') && isWord(peek(1), 'by');

  function parseOr(): Node {
    const children = [parseAnd()];
    while (peek().kind === 'or' || isWord(peek(), 'or')) {
      next();
      children.push(parseAnd());
    }
    return children.length === 1 ? children[0]! : { type: 'or', children };
  }

  function parseAnd(): Node {
    const children = [parseNot()];
    while (peek().kind === 'and' || isWord(peek(), 'and')) {
      next();
      children.push(parseNot());
    }
    return children.length === 1 ? children[0]! : { type: 'and', children };
  }

  function parseNot(): Node {
    const t = peek();
    if (t.kind === 'not' || isWord(t, 'not')) {
      next();
      return { type: 'not', child: parseNot() };
    }
    if (t.kind === 'lparen') {
      next();
      const inner = parseOr();
      const close = next();
      if (close.kind !== 'rparen') throw new JqlError(`Expected ')' but found ${describe(close)}.`, close.pos);
      return inner;
    }
    return parseClause();
  }

  function parseClause(): ClauseNode {
    const ft = next();
    if (ft.kind !== 'string' && ft.kind !== 'word') {
      throw new JqlError(`Expected a field name but found ${describe(ft)}.`, ft.pos);
    }
    if (ft.kind === 'word' && NOT_A_FIELD.has(ft.text.toLowerCase())) {
      throw new JqlError(`'${ft.text}' is a reserved JQL word and cannot be used as a field name.`, ft.pos);
    }
    const op = parseOperator(ft.text);
    const operandToken = peek();
    const operand = parseOperand();

    if (op === 'in' || op === 'not in') {
      if (operand.type === 'list' || operand.type === 'func') {
        return { type: 'clause', field: ft.text, fieldPos: ft.pos, op, operand };
      }
      throw new JqlError(
        `Operator '${op.toUpperCase()}' needs a list of values in parentheses, e.g. ${ft.text} ${op} (a, b).`,
        operandToken.pos,
      );
    }
    if (operand.type === 'list') {
      throw new JqlError(
        `Operator '${op.toUpperCase()}' does not support a list of values; use IN or NOT IN.`,
        operandToken.pos,
      );
    }
    if ((op === 'is' || op === 'is not') && operand.type !== 'empty') {
      throw new JqlError(`Operator '${op.toUpperCase()}' can only be used with EMPTY or NULL.`, operandToken.pos);
    }
    return { type: 'clause', field: ft.text, fieldPos: ft.pos, op, operand };
  }

  function parseOperator(field: string): Operator {
    const t = next();
    if (t.kind === 'op') return t.text as Operator;
    if (t.kind === 'word') {
      const w = t.text.toLowerCase();
      if (w === 'in') return 'in';
      if (w === 'not') {
        const t2 = next();
        if (isWord(t2, 'in')) return 'not in';
        throw new JqlError(`Expected 'IN' after 'NOT' but found ${describe(t2)}.`, t2.pos);
      }
      if (w === 'is') {
        if (isWord(peek(), 'not')) {
          next();
          return 'is not';
        }
        return 'is';
      }
      if (HISTORY_OPERATORS.has(w)) {
        throw new JqlError(
          `The history operator '${t.text.toUpperCase()}' is not supported by the mock Jira search.`,
          t.pos,
        );
      }
    }
    throw new JqlError(`Expected an operator after field '${field}' but found ${describe(t)}.`, t.pos);
  }

  function parseSingle(): SingleOperand {
    const t = next();
    if (t.kind === 'string') return { type: 'value', text: t.text, quoted: true, pos: t.pos };
    if (t.kind === 'word') {
      if (peek().kind === 'lparen') {
        next();
        const args: string[] = [];
        if (peek().kind === 'rparen') {
          next();
          return { type: 'func', name: t.text, args, pos: t.pos };
        }
        for (;;) {
          const a = next();
          if (a.kind !== 'string' && a.kind !== 'word') {
            throw new JqlError(`Expected an argument for function '${t.text}' but found ${describe(a)}.`, a.pos);
          }
          args.push(a.text);
          const sep = next();
          if (sep.kind === 'rparen') break;
          if (sep.kind !== 'comma') {
            throw new JqlError(`Expected ',' or ')' in function '${t.text}' but found ${describe(sep)}.`, sep.pos);
          }
        }
        return { type: 'func', name: t.text, args, pos: t.pos };
      }
      const w = t.text.toLowerCase();
      if (w === 'empty' || w === 'null') return { type: 'empty', pos: t.pos };
      return { type: 'value', text: t.text, quoted: false, pos: t.pos };
    }
    throw new JqlError(`Expected a value but found ${describe(t)}.`, t.pos);
  }

  function parseOperand(): Operand {
    const t = peek();
    if (t.kind !== 'lparen') return parseSingle();
    next();
    const items: SingleOperand[] = [];
    if (peek().kind === 'rparen') throw new JqlError('A list of values cannot be empty.', peek().pos);
    for (;;) {
      if (peek().kind === 'lparen') throw new JqlError('Lists of values cannot be nested.', peek().pos);
      items.push(parseSingle());
      const sep = next();
      if (sep.kind === 'rparen') break;
      if (sep.kind !== 'comma') throw new JqlError(`Expected ',' or ')' but found ${describe(sep)}.`, sep.pos);
    }
    return { type: 'list', items, pos: t.pos };
  }

  function parseOrderBy(): OrderTerm[] {
    next(); // order
    next(); // by
    const terms: OrderTerm[] = [];
    for (;;) {
      const ft = next();
      if (ft.kind !== 'string' && ft.kind !== 'word') {
        throw new JqlError(`Expected a field name in ORDER BY but found ${describe(ft)}.`, ft.pos);
      }
      let descending = false;
      if (isWord(peek(), 'asc')) next();
      else if (isWord(peek(), 'desc')) {
        next();
        descending = true;
      }
      terms.push({ field: ft.text, pos: ft.pos, descending });
      if (peek().kind !== 'comma') break;
      next();
    }
    return terms;
  }

  let where: Node | null = null;
  if (peek().kind !== 'eof' && !atOrderBy()) where = parseOr();
  const orderBy = atOrderBy() ? parseOrderBy() : [];
  const end = peek();
  if (end.kind !== 'eof') throw new JqlError(`Unexpected ${describe(end)} in the query.`, end.pos);
  return { where, orderBy };
}
