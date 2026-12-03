/**
 * Canonical form for the SQL expressions the migration rehearsal compares: RLS
 * policy predicates (USING / WITH CHECK) and partial-index predicates.
 *
 * Why this exists: PostgreSQL does not echo a migration's text back. It stores a
 * deparsed tree: every binary operation is parenthesised, string literals gain
 * `::text`-style casts, identifiers are quoted only when needed, and redundant
 * brackets appear. A text comparison therefore reports drift on objects that are
 * installed exactly as the history says. The opposite error is worse: a
 * normaliser that drops brackets can equate `a AND (b OR c)` with `a AND b OR c`
 * and report a changed predicate as unchanged.
 *
 * So the expression is parsed into a tree and the tree is printed. Precedence is
 * kept, redundant brackets are not significant, and AND/OR chains are flattened
 * (they are associative). Anything outside the grammar returns `null`, and the
 * caller reports the object as unsupported, which makes the verdict unknown.
 * Nothing here is guessed.
 *
 * Deliberately NOT normalised: string literal content (case, spacing and doubled
 * quotes are data), operator meaning, and function identity. Casts are dropped
 * only from a literal or NULL, which is what PostgreSQL adds when it deparses.
 */

const RESERVED = new Set([
  'and', 'or', 'not', 'is', 'in', 'as', 'on', 'from', 'where', 'select', 'case', 'when',
  'then', 'else', 'end', 'between', 'like', 'ilike', 'any', 'all', 'some', 'with', 'check',
  'using', 'to', 'for', 'distinct', 'group', 'order', 'having', 'limit', 'union', 'exists',
]);

// SQL value functions that are written without parentheses.
const VALUE_FUNCTIONS = new Set([
  'current_user', 'session_user', 'current_role', 'current_catalog', 'current_schema',
  'current_date', 'current_timestamp', 'localtime', 'localtimestamp', 'user',
]);

// Two-word type names that a `::` cast can spell (`::character varying`, `::double precision`).
const MULTI_WORD_TYPES = new Set(['double', 'character', 'timestamp', 'time', 'bit', 'interval']);

const TOKEN =
  /\s*(?:(\/\*|--)|('(?:[^']|'')*')|("(?:[^"]|"")*")|(::)|(<>|!=|<=|>=|\|\|)|([=<>+\-*/%(),.[\]]|\*)|([A-Za-z_][A-Za-z0-9_$]*)|(\d+(?:\.\d+)?))/y;

/** Split text into tokens. Returns null on anything the grammar cannot read (comments, `$$`, E'', ...). */
function tokenize(text) {
  const tokens = [];
  const source = String(text);
  const space = /\s*/y;
  let index = 0;
  for (;;) {
    space.lastIndex = index;
    space.exec(source);
    index = space.lastIndex;
    if (index >= source.length) break;
    TOKEN.lastIndex = index;
    const match = TOKEN.exec(source);
    if (!match) return null;
    index = TOKEN.lastIndex;
    if (match[1]) return null; // comments are not expression syntax here
    if (match[2] !== undefined) tokens.push({ type: 'str', value: match[2] });
    else if (match[3] !== undefined) tokens.push({ type: 'qid', value: match[3] });
    else if (match[4] !== undefined) tokens.push({ type: 'op', value: '::' });
    else if (match[5] !== undefined) tokens.push({ type: 'op', value: match[5] === '!=' ? '<>' : match[5] });
    else if (match[6] !== undefined) tokens.push({ type: 'op', value: match[6] });
    else if (match[7] !== undefined) tokens.push({ type: 'id', value: match[7] });
    else if (match[8] !== undefined) tokens.push({ type: 'num', value: match[8] });
  }
  return tokens;
}

/** Fold an identifier the way PostgreSQL does: unquoted is lower-cased, quoted is kept. */
export function canonicalIdentifier(token) {
  const name = token.type === 'qid' ? token.value.slice(1, -1).replace(/""/g, '"') : token.value.toLowerCase();
  return /^[a-z_][a-z0-9_$]*$/.test(name) ? name : `"${name.replace(/"/g, '""')}"`;
}

class Parser {
  constructor(tokens) {
    this.tokens = tokens;
    this.position = 0;
  }

  peek(offset = 0) {
    return this.tokens[this.position + offset];
  }

  isKeyword(word, offset = 0) {
    const token = this.peek(offset);
    return token?.type === 'id' && token.value.toLowerCase() === word;
  }

  isOp(value, offset = 0) {
    const token = this.peek(offset);
    return token?.type === 'op' && token.value === value;
  }

  take() {
    const token = this.tokens[this.position];
    this.position += 1;
    return token;
  }

  expectOp(value) {
    if (!this.isOp(value)) throw new Error(`expected ${value}`);
    this.take();
  }

  expectKeyword(word) {
    if (!this.isKeyword(word)) throw new Error(`expected ${word}`);
    this.take();
  }

  parseExpression() {
    return this.parseOr();
  }

  parseOr() {
    const args = [this.parseAnd()];
    while (this.isKeyword('or')) {
      this.take();
      args.push(this.parseAnd());
    }
    return args.length === 1 ? args[0] : { op: 'OR', args };
  }

  parseAnd() {
    const args = [this.parseNot()];
    while (this.isKeyword('and')) {
      this.take();
      args.push(this.parseNot());
    }
    return args.length === 1 ? args[0] : { op: 'AND', args };
  }

  parseNot() {
    if (this.isKeyword('not')) {
      this.take();
      return { op: 'NOT', arg: this.parseNot() };
    }
    return this.parseComparison();
  }

  parseComparison() {
    const left = this.parseConcat();
    const token = this.peek();
    if (token?.type === 'op' && ['=', '<>', '<', '>', '<=', '>='].includes(token.value)) {
      this.take();
      return { op: token.value, args: [left, this.parseConcat()] };
    }
    if (this.isKeyword('is')) {
      this.take();
      const negated = this.isKeyword('not') ? (this.take(), true) : false;
      const value = this.peek();
      if (value?.type !== 'id' || !['null', 'true', 'false'].includes(value.value.toLowerCase())) {
        throw new Error('unsupported IS form');
      }
      this.take();
      return { op: 'IS', negated, arg: left, value: value.value.toLowerCase() };
    }
    return left;
  }

  parseConcat() {
    const args = [this.parseAdditive()];
    while (this.isOp('||')) {
      this.take();
      args.push(this.parseAdditive());
    }
    return args.length === 1 ? args[0] : { op: '||', args };
  }

  parseAdditive() {
    let left = this.parseUnary();
    while (['+', '-', '*', '/', '%'].some((op) => this.isOp(op))) {
      const op = this.take().value;
      left = { op, args: [left, this.parseUnary()] };
    }
    return left;
  }

  parseUnary() {
    if (this.isOp('-')) {
      this.take();
      return { op: 'NEG', arg: this.parseUnary() };
    }
    return this.parseCast();
  }

  parseCast() {
    let node = this.parsePrimary();
    while (this.isOp('::')) {
      this.take();
      node = { op: 'CAST', arg: node, type: this.parseTypeName() };
    }
    return node;
  }

  parseTypeName() {
    const first = this.take();
    if (!first || (first.type !== 'id' && first.type !== 'qid')) throw new Error('expected a type name');
    const base = canonicalIdentifier(first);
    const words = [base];
    // Two-word names PostgreSQL spells in casts: double precision, character varying, bit varying.
    const second = { double: 'precision', character: 'varying', bit: 'varying' }[base];
    if (second && this.isKeyword(second)) {
      this.take();
      words[0] = `${base} ${second}`;
    }
    if (this.isOp('(')) {
      this.take();
      const sizes = [];
      while (!this.isOp(')')) {
        const size = this.take();
        if (size?.type !== 'num' && !(size?.type === 'op' && size.value === ',')) throw new Error('bad type modifier');
        sizes.push(size.value);
      }
      this.take();
      words.push(`(${sizes.join('')})`);
    }
    // timestamp(3) with time zone, time without time zone, and the like.
    if ((this.isKeyword('with') || this.isKeyword('without')) && this.isKeyword('time', 1) && this.isKeyword('zone', 2)) {
      const zone = this.take().value.toLowerCase();
      this.take();
      this.take();
      words.push(`${zone} time zone`);
    }
    if (this.isOp('[') && this.isOp(']', 1)) {
      this.take();
      this.take();
      words.push('[]');
    }
    return words.join(' ');
  }

  parsePrimary() {
    const token = this.peek();
    if (!token) throw new Error('unexpected end of expression');
    if (token.type === 'str') {
      this.take();
      return { lit: token.value };
    }
    if (token.type === 'num') {
      this.take();
      return { lit: token.value };
    }
    if (token.type === 'op' && token.value === '(') {
      this.take();
      if (this.isKeyword('select')) {
        const select = this.parseSelect();
        this.expectOp(')');
        return { op: 'SUBQUERY', select };
      }
      const inner = this.parseExpression();
      this.expectOp(')');
      return inner;
    }
    if (token.type === 'id') {
      const word = token.value.toLowerCase();
      if (word === 'true' || word === 'false' || word === 'null') {
        this.take();
        return { lit: word };
      }
      // SQL value functions take no parentheses and are keywords, not columns:
      // an unquoted current_user is never a column reference.
      if (VALUE_FUNCTIONS.has(word) && !this.isOp('(', 1)) {
        this.take();
        // Upper case: a column name is never upper case in canonical form, so the two cannot collide.
        return { keyword: word.toUpperCase() };
      }
      if (word === 'exists' && this.isOp('(', 1)) {
        this.take();
        this.take();
        const select = this.parseSelect();
        this.expectOp(')');
        return { op: 'EXISTS', select };
      }
      if (word === 'array' && this.isOp('[', 1)) {
        this.take();
        this.take();
        const items = [];
        while (!this.isOp(']')) {
          items.push(this.parseExpression());
          if (this.isOp(',')) this.take();
          else if (!this.isOp(']')) throw new Error('bad ARRAY');
        }
        this.take();
        return { op: 'ARRAY', items };
      }
      if (RESERVED.has(word)) throw new Error(`unsupported keyword ${word}`);
    }
    if (token.type !== 'id' && token.type !== 'qid') throw new Error('unexpected token');

    // A (possibly qualified) name, then an optional call.
    const parts = [this.take()];
    while (this.isOp('.') && (this.peek(1)?.type === 'id' || this.peek(1)?.type === 'qid')) {
      this.take();
      parts.push(this.take());
    }
    if (this.isOp('(')) {
      if (parts.length !== 1) throw new Error('qualified function names are not modelled');
      this.take();
      const args = [];
      if (this.isOp('*')) {
        this.take();
        args.push({ star: true });
      } else {
        while (!this.isOp(')')) {
          args.push(this.parseExpression());
          if (this.isOp(',')) this.take();
          else if (!this.isOp(')')) throw new Error('bad argument list');
        }
      }
      this.expectOp(')');
      return { op: 'CALL', name: canonicalIdentifier(parts[0]), args };
    }
    return { op: 'COLUMN', parts: parts.map(canonicalIdentifier) };
  }

  parseSelect() {
    this.expectKeyword('select');
    const items = [this.parseExpression()];
    while (this.isOp(',')) {
      this.take();
      items.push(this.parseExpression());
    }
    let from = null;
    if (this.isKeyword('from')) {
      this.take();
      const table = this.take();
      if (!table || (table.type !== 'id' && table.type !== 'qid') || RESERVED.has(String(table.value).toLowerCase())) {
        throw new Error('bad FROM');
      }
      let alias = null;
      const next = this.peek();
      if (this.isKeyword('as')) {
        this.take();
        alias = canonicalIdentifier(this.take());
      } else if (next && (next.type === 'id' || next.type === 'qid') && !RESERVED.has(next.value.toLowerCase())) {
        alias = canonicalIdentifier(this.take());
      }
      from = { table: canonicalIdentifier(table), alias };
    }
    let where = null;
    if (this.isKeyword('where')) {
      this.take();
      where = this.parseExpression();
    }
    return { items, from, where };
  }
}

function printNode(node) {
  if (node.lit !== undefined) return node.lit;
  if (node.keyword !== undefined) return node.keyword;
  if (node.parts) return node.parts.join('.');
  switch (node.op) {
    case 'CALL':
      return `${node.name}(${node.args.map((arg) => (arg.star ? '*' : printNode(arg))).join(', ')})`;
    case 'AND':
    case 'OR': {
      // Flatten nested chains of the same operator: AND and OR are associative.
      const parts = [];
      const collect = (child) => {
        if (child.op === node.op) child.args.forEach(collect);
        else parts.push(printNode(child));
      };
      node.args.forEach(collect);
      return `(${parts.join(` ${node.op} `)})`;
    }
    case 'NOT':
      return `(NOT ${printNode(node.arg)})`;
    case 'NEG':
      return `(-${printNode(node.arg)})`;
    case 'IS':
      return `(${printNode(node.arg)} IS ${node.negated ? 'NOT ' : ''}${node.value.toUpperCase()})`;
    case 'CAST':
      // PostgreSQL adds casts to literals when it deparses; those are not significant.
      if (node.arg.lit !== undefined) return printNode(node.arg);
      return `(${printNode(node.arg)})::${node.type}`;
    case 'EXISTS':
      return `EXISTS(${printSelect(node.select)})`;
    case 'SUBQUERY':
      return `(${printSelect(node.select)})`;
    case 'ARRAY':
      return `ARRAY[${node.items.map(printNode).join(', ')}]`;
    case '||':
      // Concatenation is associative and n-ary: every operand is significant, and a
      // parenthesised inner chain is the same chain, so it is flattened like AND and OR.
      {
        const operands = [];
        const gather = (child) => {
          if (child.op === '||') child.args.forEach(gather);
          else operands.push(printNode(child));
        };
        node.args.forEach(gather);
        return `(${operands.join(' || ')})`;
      }
    default:
      return `(${printNode(node.args[0])} ${node.op} ${printNode(node.args[1])})`;
  }
}

function printSelect(select) {
  const items = select.items.map(printNode).join(', ');
  const from = select.from ? ` FROM ${select.from.table}${select.from.alias ? ` ${select.from.alias}` : ''}` : '';
  const where = select.where ? ` WHERE ${printNode(select.where)}` : '';
  return `SELECT ${items}${from}${where}`;
}

/**
 * The canonical text of one SQL expression, or `null` if it is outside the grammar
 * (or is not a complete expression). The same expression, written as the history
 * writes it or as PostgreSQL deparses it, gives the same string.
 */
export function canonicalExpression(text) {
  if (text === null || text === undefined) return null;
  const tokens = tokenize(String(text).trim());
  if (!tokens || tokens.length === 0) return null;
  try {
    const parser = new Parser(tokens);
    const tree = parser.parseExpression();
    if (parser.position !== tokens.length) return null;
    return printNode(tree);
  } catch {
    return null;
  }
}
