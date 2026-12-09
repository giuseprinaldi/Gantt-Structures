/**
 * Lexer, parser and name resolution for the formula language.
 *
 * Parsing produces a tree of `Node`s; `resolve` then decides for every
 * identifier whether it is a local (WITH variable, lambda parameter, user
 * function) or a free variable the host must supply, and checks function names.
 */

export type ModValue = number | string | true;

export type Node =
  | { t: 'num'; v: number }
  | { t: 'str'; v: string }
  | { t: 'undef' }
  | { t: 'ident'; name: string; raw: string; pos: number; local?: boolean }
  | { t: 'dollar'; pos: number }
  | { t: 'unary'; op: 'not' | 'neg' | 'pos'; arg: Node }
  | { t: 'binary'; op: BinaryOp; l: Node; r: Node }
  | { t: 'prop'; obj: Node; name: string }
  | { t: 'call'; name: string; raw: string; args: Node[]; pos: number; local?: boolean }
  | { t: 'if'; cond: Node; then: Node; else?: Node }
  | { t: 'with'; name: string; params?: string[]; value: Node; body: Node; pure?: boolean }
  | { t: 'lambda'; params: string[]; body: Node }
  | { t: 'agg'; name: string; mods: Record<string, ModValue>; body: Node; pos: number }
  | { t: 'query'; kind: 'jql' | 'sjql'; text: string }
  | { t: 'concat'; parts: Node[] };

export type BinaryOp = '+' | '-' | '*' | '/' | 'concat' | '=' | '!=' | '<' | '>' | '<=' | '>=' | 'and' | 'or';

export type AggNode = Extract<Node, { t: 'agg' }>;

export class ParseError extends Error {
  readonly position: number;
  constructor(message: string, position: number) {
    super(message);
    this.position = position;
  }
}

/** Local names and host variable names: lower-case, spaces and underscores removed. */
export function normalizeName(name: string): string {
  return name.toLowerCase().replace(/[\s_]/g, '');
}

export const AGGREGATES = new Set([
  'SUM',
  'COUNT',
  'AVG',
  'MIN',
  'MAX',
  'MEDIAN',
  'PERCENTILE',
  'QUARTILE1',
  'QUARTILE3',
  'JOIN',
  'ARRAY',
  'VALUES',
  'PARENT',
]);

/** Built-ins whose function arguments may be written with the implicit `$` parameter. */
const HIGHER_ORDER = new Set([
  'FILTER',
  'MAP',
  'REDUCE',
  'GROUP',
  'ANY',
  'ALL',
  'NONE',
  'SORT_BY',
  'INDEXES',
  'UMIN_BY',
  'UMAX_BY',
]);

// ---------------------------------------------------------------------------
// Lexer
// ---------------------------------------------------------------------------

type TokenType = 'num' | 'str' | 'snippet' | 'ident' | 'op' | 'query' | 'eof';

interface Token {
  type: TokenType;
  value: string;
  pos: number;
  /** For query tokens. */
  kind?: 'jql' | 'sjql';
}

const TWO_CHAR_OPS = ['!=', '<>', '<=', '>=', '&&', '||', '->'];
const ONE_CHAR_OPS = '(){},;:.+-*/=<>!#$';

function isIdentStart(c: string): boolean {
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c === '_';
}

function isDigit(c: string): boolean {
  return c >= '0' && c <= '9';
}

function isIdentPart(c: string): boolean {
  return isIdentStart(c) || isDigit(c);
}

/** Index of the brace that closes the one at `open`, honouring quotes and nesting; -1 if none. */
function matchingBrace(src: string, open: number): number {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const c = src[i]!;
    if (c === '"' || c === "'") {
      i++;
      while (i < src.length && src[i] !== c) {
        if (src[i] === '\\') i++;
        i++;
      }
    } else if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * The text a backslash escape stands for. Only quotes, the backslash, `$` and
 * the usual control characters are escapes; any other backslash is kept, so a
 * regex such as "/\d+/" can be written without doubling its backslashes.
 */
function unescape(c: string): string {
  switch (c) {
    case 'n':
      return '\n';
    case 't':
      return '\t';
    case 'r':
      return '\r';
    case '\\':
    case '"':
    case "'":
    case '$':
      return c;
    default:
      return `\\${c}`;
  }
}

function tokenize(src: string, offset: number): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i]!;
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === ' ') {
      i++;
      continue;
    }
    if (c === '/' && src[i + 1] === '/') {
      while (i < n && src[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      if (end < 0) throw new ParseError('Unterminated comment', offset + i);
      i = end + 2;
      continue;
    }
    const pos = offset + i;
    if (isDigit(c)) {
      let j = i;
      while (j < n && isDigit(src[j]!)) j++;
      if (src[j] === '.' && j + 1 < n && isDigit(src[j + 1]!)) {
        j++;
        while (j < n && isDigit(src[j]!)) j++;
      }
      tokens.push({ type: 'num', value: src.slice(i, j), pos });
      i = j;
      continue;
    }
    if (c === '"' && src.startsWith('"""', i)) {
      const end = src.indexOf('"""', i + 3);
      if (end < 0) throw new ParseError('Unterminated text snippet', pos);
      tokens.push({ type: 'snippet', value: src.slice(i + 3, end), pos: pos + 3 });
      i = end + 3;
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      let text = '';
      while (j < n && src[j] !== c) {
        if (src[j] === '\\' && j + 1 < n) {
          text += unescape(src[j + 1]!);
          j += 2;
        } else {
          text += src[j];
          j++;
        }
      }
      if (j >= n) throw new ParseError('Unterminated text', pos);
      tokens.push({ type: 'str', value: text, pos });
      i = j + 1;
      continue;
    }
    if (isIdentStart(c)) {
      let j = i;
      while (j < n && isIdentPart(src[j]!)) j++;
      const word = src.slice(i, j);
      const upper = word.toUpperCase();
      if (upper === 'JQL' || upper === 'SJQL') {
        let k = j;
        while (k < n && /\s/.test(src[k]!)) k++;
        if (src[k] === '{') {
          const close = matchingBrace(src, k);
          if (close < 0) throw new ParseError(`Unterminated ${upper} { ... }`, pos);
          tokens.push({
            type: 'query',
            value: src.slice(k + 1, close).trim(),
            pos,
            kind: upper === 'JQL' ? 'jql' : 'sjql',
          });
          i = close + 1;
          continue;
        }
      }
      tokens.push({ type: 'ident', value: word, pos });
      i = j;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (TWO_CHAR_OPS.includes(two)) {
      tokens.push({ type: 'op', value: two, pos });
      i += 2;
      continue;
    }
    if (ONE_CHAR_OPS.includes(c)) {
      tokens.push({ type: 'op', value: c, pos });
      i++;
      continue;
    }
    throw new ParseError(`Unexpected character "${c}"`, pos);
  }
  tokens.push({ type: 'eof', value: '', pos: offset + n });
  return tokens;
}

// ---------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------

const KEYWORDS = new Set(['AND', 'OR', 'NOT', 'CONCAT', 'IF', 'ELSE', 'WITH', 'UNDEFINED']);

class Parser {
  private readonly tokens: Token[];
  private i = 0;
  /** One frame per higher-order call argument being parsed; true once `$` was used in it. */
  private readonly dollarFrames: boolean[];

  constructor(src: string, offset = 0, dollarFrames: boolean[] = []) {
    this.tokens = tokenize(src, offset);
    this.dollarFrames = dollarFrames;
  }

  parseAll(): Node {
    const node = this.parseExpr();
    const t = this.peek();
    if (t.type !== 'eof') throw new ParseError(`Unexpected "${t.value}"`, t.pos);
    return node;
  }

  private peek(ahead = 0): Token {
    return this.tokens[Math.min(this.i + ahead, this.tokens.length - 1)]!;
  }

  private next(): Token {
    const t = this.peek();
    if (this.i < this.tokens.length - 1) this.i++;
    return t;
  }

  private isOp(value: string, ahead = 0): boolean {
    const t = this.peek(ahead);
    return t.type === 'op' && t.value === value;
  }

  private isKeyword(word: string, ahead = 0): boolean {
    const t = this.peek(ahead);
    return t.type === 'ident' && t.value.toUpperCase() === word;
  }

  private expectOp(value: string): Token {
    const t = this.peek();
    if (!this.isOp(value)) {
      const found = t.type === 'eof' ? 'end of formula' : `"${t.value}"`;
      throw new ParseError(`Expected "${value}" but found ${found}`, t.pos);
    }
    return this.next();
  }

  private parseExpr(): Node {
    return this.parseOr();
  }

  private parseOr(): Node {
    let left = this.parseAnd();
    while (this.isOp('||') || this.isKeyword('OR')) {
      this.next();
      left = { t: 'binary', op: 'or', l: left, r: this.parseAnd() };
    }
    return left;
  }

  private parseAnd(): Node {
    let left = this.parseComparison();
    while (this.isOp('&&') || this.isKeyword('AND')) {
      this.next();
      left = { t: 'binary', op: 'and', l: left, r: this.parseComparison() };
    }
    return left;
  }

  private parseComparison(): Node {
    let left = this.parseConcat();
    for (;;) {
      const t = this.peek();
      if (t.type !== 'op') break;
      let op: BinaryOp;
      if (t.value === '=') op = '=';
      else if (t.value === '!=' || t.value === '<>') op = '!=';
      else if (t.value === '<' || t.value === '>' || t.value === '<=' || t.value === '>=') op = t.value;
      else break;
      this.next();
      left = { t: 'binary', op, l: left, r: this.parseConcat() };
    }
    return left;
  }

  private parseConcat(): Node {
    let left = this.parseAdditive();
    // `CONCAT(` in operator position cannot be a call (a call would need an operator before it).
    while (this.isKeyword('CONCAT')) {
      this.next();
      left = { t: 'binary', op: 'concat', l: left, r: this.parseAdditive() };
    }
    return left;
  }

  private parseAdditive(): Node {
    let left = this.parseMultiplicative();
    while (this.isOp('+') || this.isOp('-')) {
      const op = this.next().value as '+' | '-';
      left = { t: 'binary', op, l: left, r: this.parseMultiplicative() };
    }
    return left;
  }

  private parseMultiplicative(): Node {
    let left = this.parseUnary();
    while (this.isOp('*') || this.isOp('/')) {
      const op = this.next().value as '*' | '/';
      left = { t: 'binary', op, l: left, r: this.parseUnary() };
    }
    return left;
  }

  private parseUnary(): Node {
    if (this.isOp('!') || this.isKeyword('NOT')) {
      this.next();
      return { t: 'unary', op: 'not', arg: this.parseUnary() };
    }
    if (this.isOp('-')) {
      this.next();
      return { t: 'unary', op: 'neg', arg: this.parseUnary() };
    }
    if (this.isOp('+')) {
      this.next();
      return { t: 'unary', op: 'pos', arg: this.parseUnary() };
    }
    return this.parsePostfix();
  }

  private parsePostfix(): Node {
    let node = this.parsePrimary();
    while (this.isOp('.')) {
      this.next();
      const name = this.peek();
      if (name.type !== 'ident') throw new ParseError('Expected a property or function name after "."', name.pos);
      this.next();
      if (this.isOp('(')) {
        const args = this.parseArgs(name.value.toUpperCase());
        node = { t: 'call', name: name.value.toUpperCase(), raw: name.value, args: [node, ...args], pos: name.pos };
      } else {
        node = { t: 'prop', obj: node, name: name.value };
      }
    }
    return node;
  }

  /** Parses `( a, b; c )`. Arguments of higher-order functions that use `$` become lambdas. */
  private parseArgs(fnName: string): Node[] {
    this.expectOp('(');
    const args: Node[] = [];
    if (this.isOp(')')) {
      this.next();
      return args;
    }
    const wrap = HIGHER_ORDER.has(fnName);
    for (;;) {
      if (wrap) {
        this.dollarFrames.push(false);
        const arg = this.parseExpr();
        const used = this.dollarFrames.pop();
        args.push(used ? { t: 'lambda', params: ['$'], body: arg } : arg);
      } else {
        args.push(this.parseExpr());
      }
      if (this.isOp(',') || this.isOp(';')) {
        this.next();
        continue;
      }
      this.expectOp(')');
      return args;
    }
  }

  /** With the cursor on "(": does the parenthesis hold a top-level `,` or `;`? */
  private parenHasSeparator(): boolean {
    let depth = 0;
    for (let k = this.i; k < this.tokens.length; k++) {
      const t = this.tokens[k]!;
      if (t.type !== 'op') continue;
      if (t.value === '(' || t.value === '{') depth++;
      else if (t.value === ')' || t.value === '}') {
        depth--;
        if (depth === 0) return false;
      } else if ((t.value === ',' || t.value === ';') && depth === 1) return true;
    }
    return false;
  }

  /** With the cursor on "(": is this `(a, b) -> ...`? Returns the parameter names if so. */
  private lambdaParams(): string[] | null {
    const params: string[] = [];
    let k = this.i + 1;
    if (this.tokens[k]?.type === 'op' && this.tokens[k]!.value === ')') {
      k++;
    } else {
      for (;;) {
        const t = this.tokens[k];
        if (!t || t.type !== 'ident') return null;
        params.push(t.value);
        k++;
        const sep = this.tokens[k];
        if (!sep || sep.type !== 'op') return null;
        if (sep.value === ',' || sep.value === ';') {
          k++;
          continue;
        }
        if (sep.value === ')') {
          k++;
          break;
        }
        return null;
      }
    }
    const arrow = this.tokens[k];
    if (!arrow || arrow.type !== 'op' || arrow.value !== '->') return null;
    this.i = k + 1;
    return params;
  }

  private parsePrimary(): Node {
    const t = this.peek();
    switch (t.type) {
      case 'num':
        this.next();
        return { t: 'num', v: Number(t.value) };
      case 'str':
        this.next();
        return { t: 'str', v: t.value };
      case 'snippet':
        this.next();
        return this.parseSnippet(t.value, t.pos);
      case 'query':
        this.next();
        return { t: 'query', kind: t.kind!, text: t.value };
      case 'op':
        if (t.value === '(') {
          const params = this.lambdaParams();
          if (params) return { t: 'lambda', params: params.map(normalizeName), body: this.parseExpr() };
          this.next();
          const inner = this.parseExpr();
          this.expectOp(')');
          return inner;
        }
        if (t.value === '$') {
          this.next();
          if (this.dollarFrames.length === 0) {
            throw new ParseError('"$" can only be used inside FILTER, MAP and similar functions', t.pos);
          }
          this.dollarFrames[this.dollarFrames.length - 1] = true;
          return { t: 'dollar', pos: t.pos };
        }
        throw new ParseError(`Unexpected "${t.value}"`, t.pos);
      case 'ident':
        return this.parseIdentifier();
      default:
        throw new ParseError('Unexpected end of formula', t.pos);
    }
  }

  private parseIdentifier(): Node {
    const t = this.next();
    const upper = t.value.toUpperCase();

    if (upper === 'UNDEFINED') return { t: 'undef' };
    if (upper === 'WITH') return this.parseWith();
    if (upper === 'IF') {
      if (this.isOp('(') && this.parenHasSeparator()) {
        return { t: 'call', name: 'IF', raw: t.value, args: this.parseArgs('IF'), pos: t.pos };
      }
      return this.parseIf();
    }
    if (upper === 'CONCAT' && this.isOp('(')) {
      return { t: 'call', name: 'CONCAT', raw: t.value, args: this.parseArgs('CONCAT'), pos: t.pos };
    }
    if (KEYWORDS.has(upper)) throw new ParseError(`Unexpected "${t.value}"`, t.pos);

    if (this.isOp('->')) {
      this.next();
      return { t: 'lambda', params: [normalizeName(t.value)], body: this.parseExpr() };
    }
    if (this.isOp('(')) {
      return { t: 'call', name: upper, raw: t.value, args: this.parseArgs(upper), pos: t.pos };
    }
    if (this.isOp('#') || this.isOp('{')) return this.parseAggregate(t);
    return { t: 'ident', name: normalizeName(t.value), raw: t.value, pos: t.pos };
  }

  private parseIf(): Node {
    const cond = this.parseExpr();
    this.expectOp(':');
    const then = this.parseExpr();
    if (this.isKeyword('ELSE')) {
      this.next();
      if (this.isOp(':')) this.next();
      return { t: 'if', cond, then, else: this.parseExpr() };
    }
    return { t: 'if', cond, then };
  }

  private parseWith(): Node {
    const nameTok = this.peek();
    if (nameTok.type !== 'ident' || KEYWORDS.has(nameTok.value.toUpperCase())) {
      throw new ParseError('Expected a name after WITH', nameTok.pos);
    }
    this.next();
    let params: string[] | undefined;
    if (this.isOp('(')) {
      this.next();
      params = [];
      while (!this.isOp(')')) {
        const p = this.peek();
        if (p.type !== 'ident') throw new ParseError('Expected a parameter name', p.pos);
        this.next();
        params.push(normalizeName(p.value));
        if (this.isOp(',') || this.isOp(';')) this.next();
        else if (!this.isOp(')')) throw new ParseError('Expected "," or ")"', this.peek().pos);
      }
      this.next();
    }
    this.expectOp('=');
    const value = this.parseExpr();
    this.expectOp(':');
    const body = this.parseExpr();
    const node: Node = { t: 'with', name: normalizeName(nameTok.value), value, body };
    if (params) node.params = params;
    return node;
  }

  private parseAggregate(nameTok: Token): Node {
    const name = nameTok.value.toUpperCase();
    if (!AGGREGATES.has(name)) {
      throw new ParseError(`"${nameTok.value}" is not an aggregate function`, nameTok.pos);
    }
    const mods: Record<string, ModValue> = {};
    while (this.isOp('#')) {
      this.next();
      const mod = this.peek();
      if (mod.type !== 'ident') throw new ParseError('Expected a modifier name after "#"', mod.pos);
      this.next();
      let value: ModValue = true;
      if (this.isOp('=')) {
        this.next();
        let sign = 1;
        if (this.isOp('-')) {
          this.next();
          sign = -1;
        } else if (this.isOp('+')) this.next();
        const v = this.next();
        if (v.type === 'num') value = sign * Number(v.value);
        else if (v.type === 'str' || v.type === 'ident') value = v.value;
        else throw new ParseError(`Expected a value for modifier "${mod.value}"`, v.pos);
      }
      mods[mod.value.toLowerCase()] = value;
    }
    this.expectOp('{');
    const body = this.parseExpr();
    this.expectOp('}');
    return { t: 'agg', name, mods, body, pos: nameTok.pos };
  }

  /** `"""Total: ${a + b} for $assignee"""` becomes a concatenation of literal and computed parts. */
  private parseSnippet(text: string, pos: number): Node {
    const parts: Node[] = [];
    let literal = '';
    const flush = () => {
      if (literal) parts.push({ t: 'str', v: literal });
      literal = '';
    };
    let i = 0;
    while (i < text.length) {
      const c = text[i]!;
      if (c === '\\' && i + 1 < text.length) {
        literal += unescape(text[i + 1]!);
        i += 2;
      } else if (c === '$' && text[i + 1] === '{') {
        const close = matchingBrace(text, i + 1);
        if (close < 0) throw new ParseError('Unterminated "${" in text snippet', pos + i);
        flush();
        parts.push(new Parser(text.slice(i + 2, close), pos + i + 2, this.dollarFrames).parseAll());
        i = close + 1;
      } else if (c === '$' && i + 1 < text.length && isIdentStart(text[i + 1]!)) {
        let j = i + 1;
        while (j < text.length && isIdentPart(text[j]!)) j++;
        flush();
        const raw = text.slice(i + 1, j);
        parts.push({ t: 'ident', name: normalizeName(raw), raw, pos: pos + i + 1 });
        i = j;
      } else {
        literal += c;
        i++;
      }
    }
    flush();
    return { t: 'concat', parts };
  }
}

export function parse(source: string): Node {
  return new Parser(source).parseAll();
}

// ---------------------------------------------------------------------------
// Name resolution
// ---------------------------------------------------------------------------

interface Binding {
  name: string;
  kind: 'var' | 'fn';
  pure?: boolean;
  /** Nesting depth of aggregate bodies at the point of declaration. */
  aggLevel: number;
  /** Position in the scope stack. */
  index: number;
}

interface FnFrame {
  base: number;
  self: Binding;
  impure: boolean;
}

export interface Resolution {
  variables: string[];
  jql: string[];
  sjql: string[];
}

/**
 * Marks locals, collects free variables and embedded queries, and rejects unknown functions.
 *
 * Locals do not cross an aggregate's `{}`: inside it, a name from outside is a
 * free variable again. The one exception is a user function that uses nothing
 * but its own parameters ("pure"), which stays callable inside aggregates.
 */
export function resolve(root: Node, isBuiltin: (name: string) => boolean): Resolution {
  const scope: Binding[] = [];
  const frames: FnFrame[] = [];
  const variables = new Set<string>();
  const jql = new Set<string>();
  const sjql = new Set<string>();
  let aggLevel = 0;

  const declare = (name: string, kind: 'var' | 'fn'): Binding => {
    const b: Binding = { name, kind, aggLevel, index: scope.length };
    scope.push(b);
    return b;
  };

  const lookup = (name: string): Binding | undefined => {
    for (let k = scope.length - 1; k >= 0; k--) {
      const b = scope[k]!;
      if (b.name !== name) continue;
      const hoistable = b.kind === 'fn' && b.pure === true;
      if (b.aggLevel < aggLevel && !hoistable) continue;
      for (const f of frames) {
        if (b.index < f.base && b !== f.self && !hoistable) f.impure = true;
      }
      return b;
    }
    return undefined;
  };

  const visit = (node: Node): void => {
    switch (node.t) {
      case 'num':
      case 'str':
      case 'undef':
        return;
      case 'ident':
        if (lookup(node.name)) node.local = true;
        else variables.add(node.name);
        return;
      case 'dollar':
        if (!lookup('$')) throw new ParseError('"$" is not available here', node.pos);
        return;
      case 'unary':
        visit(node.arg);
        return;
      case 'binary':
        visit(node.l);
        visit(node.r);
        return;
      case 'prop':
        visit(node.obj);
        return;
      case 'call':
        for (const arg of node.args) visit(arg);
        if (lookup(normalizeName(node.raw))) node.local = true;
        else if (!isBuiltin(node.name)) throw new ParseError(`Unknown function "${node.raw}"`, node.pos);
        return;
      case 'if':
        visit(node.cond);
        visit(node.then);
        if (node.else) visit(node.else);
        return;
      case 'with': {
        if (node.params) {
          const self = declare(node.name, 'fn');
          const frame: FnFrame = { base: scope.length, self, impure: false };
          frames.push(frame);
          for (const p of node.params) declare(p, 'var');
          visit(node.value);
          scope.length = frame.base;
          frames.pop();
          self.pure = !frame.impure;
          node.pure = self.pure;
          visit(node.body);
          scope.length = self.index;
        } else {
          visit(node.value);
          const b = declare(node.name, 'var');
          visit(node.body);
          scope.length = b.index;
        }
        return;
      }
      case 'lambda': {
        const base = scope.length;
        for (const p of node.params) declare(p, 'var');
        visit(node.body);
        scope.length = base;
        return;
      }
      case 'agg':
        aggLevel++;
        visit(node.body);
        aggLevel--;
        return;
      case 'query':
        (node.kind === 'jql' ? jql : sjql).add(node.text);
        return;
      case 'concat':
        for (const p of node.parts) visit(p);
        return;
    }
  };

  visit(root);
  return { variables: [...variables], jql: [...jql], sjql: [...sjql] };
}
