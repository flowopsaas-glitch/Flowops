#!/usr/bin/env node
/**
 * Verify Prisma query field names against prisma/schema.prisma — by reading the
 * schema, not the generated client.
 *
 * Why this exists: the generated client is what normally catches a mistyped
 * field (`where.waybillID` instead of `where.waybillId`). When the client
 * cannot be generated — no reachable engine download — TypeScript falls back to
 * a loosely typed stub and those mistakes compile fine and then throw at
 * runtime, as a 500 on a read path. This script restores the check for the
 * subset that matters here: field names used in `where`, `orderBy` and
 * `select` inside the audit trail service.
 *
 * How: `where` objects are usually assembled in local variables and passed by
 * shorthand, so argument-literal parsing misses them. Instead this resolves
 * `where.<field> = ...` / `orderBy.<field> = ...` assignments and object-literal
 * keys within each function, and maps the function to the model its
 * `this.prisma.<model>` calls target. Nested objects belong to the parent
 * model's relation/operator space, which is not modelled — their keys are only
 * checked against the union of scalar fields and known Prisma operators, which
 * still catches typos.
 *
 * `data.<field> = ...` assignments are deliberately NOT checked: in this
 * codebase `data` is usually the inbound DTO parameter (`data.pickupLat ==
 * null`), not a Prisma argument, and checking it produced 17 false positives in
 * a single file. Object literals written to `data:` ARE checked, which is
 * where the defect that motivated this tool lived.
 *
 * Model attribution, in order of preference: (1) the declared type annotation
 * (`const where: Prisma.InventoryItemWhereInput`); failing that (2) the first
 * `this.prisma.<model>` call at or after the variable's declaration line;
 * failing that (3) the enclosing method's first call. Rule (2) matters: a
 * method that reads `cycleCount` and then queries `inventoryItem` used to have
 * its inventory filters checked against CycleCount.
 *
 * This is a guard-rail, not a type system. When real per-model types are
 * available, they supersede it.
 *
 * Usage: node scripts/check-prisma-query-keys.mjs [file ...]
 *
 * Importable: `checkKeys(targets, root)` returns
 * `{ problems, checked, findings }` where each finding is
 * `{ file, line, text }`. The CLI wrapper stays at the bottom so importing
 * this module does not exit the process.
 */
import { readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';

/**
 * Compound unique input names, e.g. `where: { companyId_period: { ... } }` for
 * `@@unique([companyId, period])`. Prisma generates these names from the
 * column list, so they are valid keys that appear nowhere as a field.
 */
function compoundKeys(schema) {
  const names = new Set();
  for (const m of schema.matchAll(/@@unique\(\[([^\]]+)\]/g)) {
    const parts = m[1].split(',').map((p) => p.trim().replace(/["']/g, ''));
    names.add(parts.join('_'));
  }
  for (const m of schema.matchAll(/@@id\(\[([^\]]+)\]/g)) {
    const parts = m[1].split(',').map((x) => x.trim().replace(/["']/g, ''));
    names.add(parts.join('_'));
  }
  return names;
}

const here = dirname(fileURLToPath(import.meta.url));
const backend = join(here, '..');

const targets = process.argv.slice(2).length
  ? process.argv.slice(2)
  : ['src/audit/audit-trail.service.ts'];

/** Prisma query keywords and filter operators — never field names. */
const OPERATORS = new Set([
  'where', 'orderBy', 'select', 'include', 'take', 'skip', 'cursor', 'distinct',
  'data', 'create', 'update', 'upsert', 'connect', 'connectOrCreate', 'disconnect',
  'delete', 'deleteMany', 'set', 'push', 'unset', 'increment', 'decrement',
  'multiply', 'divide', 'OR', 'AND', 'NOT', 'equals', 'in', 'notIn', 'not',
  'lt', 'lte', 'gt', 'gte', 'contains', 'startsWith', 'endsWith', 'search',
  'mode', 'has', 'hasEvery', 'hasSome', 'isEmpty', 'isSet', 'every', 'some',
  'none', 'by', 'having', '_count', '_avg', '_sum', '_min', '_max', '_all',
  'insensitive', 'default', 'asc', 'desc', 'nulls', 'first', 'last',
  // Relation filters: `invoiceItem: { is: null }` is an operator, not a column.
  'is', 'isNot',
]);

/** Parse `model Name { ... }` blocks into field-name sets (scalars + relations). */
function parseModels(schema) {
  const models = new Map();
  for (const match of schema.matchAll(/^model\s+(\w+)\s*\{([\s\S]*?)^\}/gm)) {
    const [, name, body] = match;
    const fields = new Set();
    for (const raw of body.split('\n')) {
      const line = raw.replace(/\/\/.*$/, '').trim();
      // `fieldName  Type` / `fieldName Type? @attr` — skip block attributes.
      const field = /^([A-Za-z_]\w*)\s+/.exec(line);
      if (field && !line.startsWith('@@')) fields.add(field[1]);
    }
    models.set(name, fields);
  }
  return models;
}

/**
 * Json columns hold free-form documents, so the keys inside their value are
 * application data, not schema fields — `metadata: { added: [...] }` is not a
 * mistyped `metadata.added` column.
 */
function parseJsonFields(schema) {
  const json = new Set();
  for (const match of schema.matchAll(/^model\s+\w+\s*\{([\s\S]*?)^\}/gm)) {
    for (const raw of match[1].split('\n')) {
      const field = /^\s*([A-Za-z_]\w*)\s+Json\??/.exec(raw);
      if (field) json.add(field[1]);
    }
  }
  return json;
}

const schema = readFileSync(join(backend, 'prisma', 'schema.prisma'), 'utf8');
const models = parseModels(schema);
const COMPOUND = compoundKeys(schema);
const jsonFields = parseJsonFields(schema);
const lowerModel = (name) => name.charAt(0).toLowerCase() + name.slice(1);
const modelByKey = new Map([...models.keys()].map((n) => [lowerModel(n), n]));

const allFields = new Set();
for (const fields of models.values()) for (const f of fields) allFields.add(f);

/**
 * @param {string[]} targets paths relative to `root`
 * @param {string} root defaults to the backend directory
 */
export function checkKeys(targets, root = backend) {
  let problems = 0;
  let checked = 0;
  const findings = [];

  /**
   * Line numbers that fall inside a `this.prisma.<model>.<op>(...)` argument.
   *
   * Without this the checker inspected every object literal in a method that
   * happened to contain a query, so response builders (`{ id, km, readings }`)
   * were reported as mistyped columns. Only the query's own argument is a query.
   * A small scanner skips string and template literals so a `)` inside a message
   * cannot close the call early.
   */
  function prismaArgumentLines(source) {
    const inside = new Set();
    const lineOf = (index) => source.slice(0, index).split('\n').length;

    for (const match of source.matchAll(/this\.prisma\.\w+\.\w+\(/g)) {
      let index = match.index + match[0].length;
      let depth = 1;
      let quote = null;
      let escaped = false;
      while (index < source.length && depth > 0) {
        const char = source[index];
        if (quote) {
          if (escaped) escaped = false;
          else if (char === '\\') escaped = true;
          else if (char === quote) quote = null;
        } else if (char === '"' || char === "'" || char === '`') {
          quote = char;
        } else if (char === '(') {
          depth += 1;
        } else if (char === ')') {
          depth -= 1;
        }
        index += 1;
      }
      const from = lineOf(match.index);
      const to = lineOf(index);
      for (let line = from; line <= to; line += 1) inside.add(line);
    }
    return inside;
  return { problems, checked, findings };
}


for (const relPath of targets) {
  // An absolute target (a test fixture outside the tree) is opened as given;
  // anything else is relative to `root`.
  const source = readFileSync(relPath.startsWith('/') ? relPath : join(root, relPath), 'utf8');
  const lines = source.split('\n');
  const queryLines = prismaArgumentLines(source);

  // Split into methods so `where` assignments can be tied to a model.
  const methodStarts = [];
  lines.forEach((line, i) => {
    const m = /^\s{2}(?:private\s+)?(?:async\s+)?(\w+)\s*(?:<[^>]*>)?\s*\(/.exec(line);
    if (m) methodStarts.push({ name: m[1], line: i });
  });

  const methodFor = (lineNo) => {
    let current = null;
    for (const start of methodStarts) if (start.line <= lineNo) current = start;
    return current;
  };

  /**
   * `const where: Prisma.RailScheduleRowWhereInput` names the model outright,
   * so it beats any guess. Without this the checker tied a `where` to the
   * FIRST `this.prisma.<model>` call in the enclosing method, which is wrong
   * for every method that touches two models - a method that reads
   * `cycleCount` and then queries `inventoryItem` had its inventory filters
   * checked against CycleCount, and reported as mistyped columns.
   */
  /**
   * name -> { model, line }. `model` is present only when the annotation names
   * a model; `line` is where the variable was declared, used to search forward
   * for the query it feeds.
   */
  const localDecls = new Map(); // name -> [{ model, line }], ascending by line
  for (const m of source.matchAll(
    /(?:const|let|var)\s+([A-Za-z_]\w*)\s*(?::\s*([^=;]+?))?\s*=/g,
  )) {
    const [, variable, annotation = ''] = m;
    const line = source.slice(0, m.index).split('\n').length - 1;
    const named = /(?:Prisma\.)?(\w+?)(?:Where|Create|Update|OrderBy|Select|Include|Unchecked)?(?:Many)?(?:Input|Relation)?\s*$/.exec(annotation.trim());
    const raw = named ? named[1] : '';
    const list = localDecls.get(variable) ?? [];
    list.push({ model: models.has(raw) ? raw : null, line });
    localDecls.set(variable, list);
  }

  /** The declaration in scope for `useLine`: the last one at or before it. */
  const declFor = (variable, useLine) => {
    const list = localDecls.get(variable);
    if (!list) return null;
    let current = null;
    for (const d of list) if (d.line <= useLine) current = d;
    return current;
  };

  const modelForMethod = (method) => {
    if (!method) return null;
    // First `this.prisma.<model>` call at or after the method's opening line.
    for (let i = method.line; i < Math.min(lines.length, method.line + 400); i += 1) {
      if (/^\s{2}(?:private\s+)?(?:async\s+)?\w+\s*[<(]/.test(lines[i]) && i !== method.line) break;
      const call = /this\.prisma\.(\w+)\.\w+\(/.exec(lines[i]);
      if (call) return modelByKey.get(call[1]) ?? null;
    }
    return null;
  };

  lines.forEach((line, i) => {
    const method = methodFor(i);
    const model = modelForMethod(method);
    const fields = model ? models.get(model) : null;

    // `where.someField = ...` and `orderBy.someField`
    for (const assign of line.matchAll(/\b([A-Za-z_]\w*)\.([A-Za-z_]\w*)\s*=/g)) {
      const [, variable, field] = assign;
      // Only `where.` and `orderBy.`. `data.` is deliberately excluded: in
      // this codebase `data` is usually the inbound DTO parameter
      // (`data.pickupLat == null`), not a Prisma argument, and including it
      // produced 17 false positives in one file alone. Object literals written
      // to `data:` are still checked below, which is where the real defect
      // lived (`data: { liveTrackingToken: token } as any`).
      if (variable !== 'where' && variable !== 'orderBy') continue;
      // The declared type wins when there is one. Otherwise the variable is
      // `any` (or untyped), and the model it belongs to is whichever query it
      // feeds - so search forward from the declaration for the first
      // `this.prisma.<model>` call at or after it, rather than assuming the
      // method's first call, which is wrong whenever a method touches two
      // models.
      const decl = declFor(variable, i);
      let localModel = decl?.model ?? null;
      if (!localModel && decl) {
        for (let j = decl.line; j < Math.min(lines.length, decl.line + 60); j += 1) {
          const call = /this\.prisma\.(\w+)\.\w+\(/.exec(lines[j]);
          if (call && modelByKey.get(call[1])) { localModel = modelByKey.get(call[1]); break; }
        }
      }
      const effective = localModel && models.get(localModel);
      const effectiveFields = effective ?? fields;
      const effectiveName = effective ? localModel : model;
      checked += 1;
      if (!effectiveFields || effectiveFields.has(field) || OPERATORS.has(field) || COMPOUND.has(field)) continue;
      problems += 1;
      findings.push({ file: relPath, line: i + 1, text: `${variable}.${field} is not a field of ${effectiveName}` });
    }

    // Where a Json column is given an object literal, everything nested inside
    // it is opaque payload.
    const jsonValueAt = (() => {
      for (const m of line.matchAll(/([A-Za-z_]\w*)\s*:\s*\{/g)) {
        // Index of the opening brace itself, which is where a nested key match starts.
        if (jsonFields.has(m[1])) return m.index + m[0].length - 1;
      }
      return Number.POSITIVE_INFINITY;
    })();

    // Object-literal keys, but only inside a query argument. (`return` here is
    // `continue` for a forEach callback.)
    if (!queryLines.has(i + 1)) return;
    for (const key of line.matchAll(/(?:^|[{,]\s*)([A-Za-z_]\w*)\s*:(\s*)(.*)$/g)) {
      const name = key[1];
      // Inside a Json column's value: free-form, so nothing to check.
      if (key.index >= jsonValueAt) continue;
      // Stop at the first argument/entry delimiter: the value of interest ends
      // there, and what follows (`, nextParam: Type`, `): ReturnType`) is a
      // different declaration.
      // A defaulted parameter (`query: ListClaimsQuery = {}`) is a declaration;
      // drop the default before deciding whether this is a type.
      const value = key[3].split(/[,;)]/)[0].split('=')[0].trim();
      if (OPERATORS.has(name) || allFields.has(name) || COMPOUND.has(name)) continue;
      if (/^[A-Z]/.test(name)) continue;
      // `{ query: TrailQuery }` and `(a: RawEvent, b: RawEvent)` are type
      // annotations, not object-literal keys. A type is a bare keyword or a
      // capitalised name, optionally arrayed — never a value expression like
      // `r.id`, `'waybill'` or `{ id: true }`.
      if (/^(?:string|number|boolean|any|unknown|Date|[A-Z]\w*(?:<[^>]*>)?)(?:\[\])?\s*$/.test(value)) continue;
      checked += 1;
      problems += 1;
      findings.push({ file: relPath, line: i + 1, text: `'${name}' is not a field of any model (or a Prisma operator)` });
    }
  });
  }

  return { problems, checked, findings };
}

const isCli = process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1]);
if (isCli) {
  const targets = process.argv.slice(2).length
    ? process.argv.slice(2)
    : ['src/audit/audit-trail.service.ts'];
  for (const f of checkKeys(targets).findings) {
    console.log(`${f.file}:${f.line}: ${f.text}`);
  }
  const { problems, checked } = checkKeys(targets);
  console.log(
    problems === 0
      ? `prisma query keys: ${checked} checked, no unknown keys`
      : `prisma query keys: ${problems} problem(s) in ${checked} checked`,
  );
  process.exit(problems === 0 ? 0 : 1);
}
