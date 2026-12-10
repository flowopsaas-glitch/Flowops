#!/usr/bin/env node
/**
 * Migration rehearsal against a disposable clone of an existing database.
 *
 * A clean disposable database proves a migration is syntactically valid; it does
 * not prove the migration is safe for a database that already holds data. This
 * tool answers the questions that decision actually needs:
 *
 *   1. what does the existing database contain (tables, enums, indexes,
 *      constraints, ledger, objects the tool cannot model)?
 *   2. how does it differ from the migration history — missing objects, extra
 *      objects, columns, indexes, foreign keys and primary keys that changed?
 *   3. are the data-preserving steps safe — would the unique indexes, foreign
 *      keys, primary keys or NOT NULL columns the history expects be rejected by
 *      the rows that actually exist?
 *   4. is the migration ledger holding evidence that must be resolved first?
 *
 * INSPECT ONLY. This tool never executes migration SQL. It opens one
 * REPEATABLE READ, READ ONLY snapshot, verifies the connected identity, reads the
 * catalog, runs read-only checks and always rolls back. It prints no migration
 * command: applying anything is a reviewed, separate decision.
 *
 * `--migration` is the pending migration under review; its SHA-256 must be passed in,
 * so the inspected bytes are the reviewed bytes. `--migrations-dir` supplies the
 * history: every migration up to and including the pending one, applied in order.
 * Without it, only the single file is compared.
 *
 * Exit codes: 0 = inspection completed (whatever the verdict), 1 = could not run,
 * or `--fail-on-blocking` and a blocking or unverifiable finding exists.
 */

import { canonicalExpression, canonicalIdentifier } from './rehearsal-expression.mjs';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BACKEND_ROOT = path.resolve(HERE, '..');

/** Database names this tool will ever touch. */
const DISPOSABLE_SUFFIXES = ['_clone', '_rehearsal', '_test', '_ci', '_ephemeral', '_shadow'];
/**
 * `.local` is deliberately NOT here. A `.local` name is a mDNS convention, not
 * proof that the host is this machine; it needs the same explicit clone assertion
 * as any other remote host.
 */
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '::1'];
/** Connection-string options the tool accepts. Anything else can change the session. */
const ALLOWED_CONNECTION_OPTIONS = ['host', 'sslmode', 'sslrootcert'];

/** Prisma's own ledger is bookkeeping, not application schema. */
export const LEDGER_TABLE = '_prisma_migrations';

const SAVEPOINT = 'rehearsal_check';

/** The identity the inspector must see before it reads anything. */
export const IDENTITY_QUERY = `SELECT current_database() AS database,
       current_user::text AS role,
       session_user::text AS session_role,
       current_setting('transaction_read_only') AS read_only,
       current_setting('transaction_isolation') AS isolation,
       current_setting('row_security') AS row_security,
       current_setting('search_path') AS search_path,
       current_setting('server_version') AS server_version,
       inet_server_addr()::text AS server_address`;

// ─────────────────────────────────────────────────────────────────────────────
// Normalisation
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Canonical form for a column type, so a migration's `TIMESTAMP(3)` and
 * PostgreSQL's `timestamp without time zone` + precision 3 compare equal.
 */
export function normalizeType(raw) {
  const type = String(raw).trim().replace(/\s+/g, ' ');
  if (type.endsWith('[]')) return `${normalizeType(type.slice(0, -2))}[]`;
  const enumMatch = /^"([^"]+)"$/.exec(type);
  if (enumMatch) return enumMatch[1];

  const upper = type.toUpperCase();
  let match;
  if ((match = /^VARCHAR\((\d+)\)$/.exec(upper))) return `varchar(${match[1]})`;
  if ((match = /^DECIMAL\((\d+),(\d+)\)$/.exec(upper))) return `decimal(${match[1]},${match[2]})`;
  if ((match = /^NUMERIC\((\d+),(\d+)\)$/.exec(upper))) return `decimal(${match[1]},${match[2]})`;
  if ((match = /^TIMESTAMP\((\d)\)$/.exec(upper))) return `timestamp(${match[1]})`;
  if ((match = /^TIMESTAMPTZ\((\d)\)$/.exec(upper))) return `timestamptz(${match[1]})`;
  // PostgreSQL omits a default precision of 6 and the zone words in format_type, so
  // the bare and the spelled-out forms must meet the same canonical text.
  if ((match = /^TIMESTAMP(?:\((\d)\))? WITH TIME ZONE$/.exec(upper))) return `timestamptz(${match[1] ?? 6})`;
  if ((match = /^TIMESTAMP(?:\((\d)\))?(?: WITHOUT TIME ZONE)?$/.exec(upper))) return `timestamp(${match[1] ?? 6})`;
  if (upper === 'TIMESTAMPTZ') return 'timestamptz(6)';
  if (upper === 'TEXT') return 'text';
  if (upper === 'DOUBLE PRECISION') return 'double precision';
  if (upper === 'INTEGER' || upper === 'INT' || upper === 'INT4') return 'integer';
  if (upper === 'BIGINT' || upper === 'INT8') return 'bigint';
  if (upper === 'BOOLEAN' || upper === 'BOOL') return 'boolean';
  if (upper === 'JSONB') return 'jsonb';
  if (upper === 'UUID') return 'uuid';
  if (upper === 'DATE') return 'date';
  return upper.toLowerCase();
}

/**
 * Normalise `format_type()` output (what pg_catalog hands back) into the same
 * spellings the migration uses. `format_type` is the canonical DDL text, so this
 * needs fewer special cases than information_schema.
 */
export function normalizeFormattedType(formatted) {
  // format_type() schema-qualifies a type that is not on the caller's search path.
  const raw = String(formatted).trim().replace(/\s+/g, ' ').replace(/^public\./, '');
  const arrayMatch = /^(.*)\[\]$/.exec(raw);
  if (arrayMatch) return `${normalizeFormattedType(arrayMatch[1])}[]`;
  let match;
  if ((match = /^timestamp\((\d+)\) without time zone$/.exec(raw))) return `timestamp(${match[1]})`;
  if ((match = /^timestamp\((\d+)\) with time zone$/.exec(raw))) return `timestamptz(${match[1]})`;
  if (raw === 'timestamp without time zone') return 'timestamp(6)';
  if (raw === 'timestamp with time zone') return 'timestamptz(6)';
  if ((match = /^character varying\((\d+)\)$/.exec(raw))) return `varchar(${match[1]})`;
  if (raw === 'character varying') return 'varchar';
  if ((match = /^character\((\d+)\)$/.exec(raw))) return `char(${match[1]})`;
  if ((match = /^numeric\((\d+),(\d+)\)$/.exec(raw))) return `decimal(${match[1]},${match[2]})`;
  return normalizeType(raw);
}

/** Index of the parenthesis that closes the one at `start`, skipping string literals. */
function closingIndex(value, start) {
  let depth = 0;
  let quoted = false;
  for (let index = start; index < value.length; index += 1) {
    const char = value[index];
    if (char === "'") {
      quoted = !quoted;
    } else if (!quoted && char === '(') {
      depth += 1;
    } else if (!quoted && char === ')') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

/**
 * Reduce a column default to a comparable string.
 *
 * What is normalised: a cast after a string literal is dropped (`'PENDING'::"S"`
 * is `'PENDING'`); redundant outer parentheses are dropped; `now()` and
 * `CURRENT_TIMESTAMP` both become `current_timestamp`; an empty array becomes
 * `array[]`; integral numerics lose trailing zeros.
 *
 * What is NOT normalised: the content of a string literal. Its case, spacing and
 * doubled quotes are data. `'ABC'` and `'abc'` are different defaults, and a
 * function name is compared as written.
 */
export function normalizeDefault(raw) {
  if (raw === null || raw === undefined) return null;
  let value = String(raw).trim();
  if (value === '') return null;
  while (value.startsWith('(') && closingIndex(value, 0) === value.length - 1) {
    value = value.slice(1, -1).trim();
  }

  // A string literal, with an optional cast. The literal is returned verbatim.
  const literal =
    /^('(?:[^']|'')*')(?:\s*::\s*(?:"[^"]+"|[A-Za-z_][\w ]*?)(?:\s*\(\s*\d+(?:\s*,\s*\d+)?\s*\))?(?:\s*\[\])*)?$/.exec(
      value,
    );
  if (literal) return literal[1];

  // Prisma writes `ARRAY[]::TEXT[]`; PostgreSQL stores it as `ARRAY[]::text[]`.
  if (/^ARRAY\[\]\s*::/i.test(value)) return 'array[]';

  const number = /^(-?\d+(?:\.\d+)?)(?:\s*::\s*[A-Za-z_][\w ]*)?$/.exec(value);
  if (number) {
    return number[1].replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
  }

  const keyword = /^(true|false|null)(?:\s*::\s*\w+)?$/i.exec(value);
  if (keyword) return keyword[1].toLowerCase();

  if (/^(current_timestamp|now\(\))$/i.test(value)) return 'current_timestamp';

  return value.replace(/\s+/g, ' ');
}

/**
 * Whether a normalised default is one this tool can reason about: a string
 * literal, a number, a boolean, NULL, `current_timestamp` or `array[]`. Anything
 * else (a function call, an expression) is unsupported, and whether it backfills
 * existing rows cannot be checked here.
 */
export function isSupportedDefault(normalized) {
  if (normalized === null || normalized === undefined) return true;
  return (
    /^'(?:[^']|'')*'$/.test(normalized) ||
    /^-?\d+(\.\d+)?$/.test(normalized) ||
    /^(true|false|null)$/.test(normalized) ||
    normalized === 'current_timestamp' ||
    normalized === 'array[]'
  );
}

/**
 * Canonical form of a foreign key's referential actions and deferral. Every
 * clause is written out, so an omitted clause (which PostgreSQL defaults) and an
 * explicit default compare equal, while CASCADE vs RESTRICT, DEFERRABLE, and
 * MATCH SIMPLE/FULL never do.
 */
export function normalizeForeignKeyActions(raw = '') {
  const text = String(raw ?? '').replace(/\s+/g, ' ').trim();
  const action = (event) => {
    const match = new RegExp(
      `ON ${event} (NO ACTION|RESTRICT|CASCADE|SET NULL|SET DEFAULT)(?: \\(([^)]*)\\))?`,
      'i',
    ).exec(text);
    if (!match) return 'NO ACTION';
    const keyword = match[1].toUpperCase();
    if (match[2] === undefined) return keyword;
    return `${keyword} (${match[2].split(',').map((column) => column.trim()).join(', ')})`;
  };
  const deferrable = !/\bNOT\s+DEFERRABLE\b/i.test(text) && /\bDEFERRABLE\b/i.test(text);
  const initially = /INITIALLY\s+DEFERRED/i.test(text) ? 'DEFERRED' : 'IMMEDIATE';
  const match = /\bMATCH\s+(FULL|PARTIAL|SIMPLE)\b/i.exec(text);
  return [
    `ON DELETE ${action('DELETE')}`,
    `ON UPDATE ${action('UPDATE')}`,
    deferrable ? `DEFERRABLE INITIALLY ${initially}` : 'NOT DEFERRABLE',
    `MATCH ${match ? match[1].toUpperCase() : 'SIMPLE'}`,
  ].join(' ');
}

/**
 * The comparable form of a partial-index predicate or policy expression. The
 * predicate is parsed into a tree and printed, so the database's deparsed text and
 * the migration's spelling of the same predicate compare equal, while a difference
 * in precedence or in a literal does not. A predicate outside the grammar keeps its
 * raw text, which can only match an identical raw text; the caller also reports it
 * as unsupported.
 */
export function normalizePredicate(predicate) {
  if (!predicate) return null;
  return canonicalExpression(predicate) ?? `UNPARSEABLE:${String(predicate).replace(/\s+/g, ' ').trim()}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// Parsing the migration history
// ─────────────────────────────────────────────────────────────────────────────

const splitColumns = (list) =>
  list
    .split(',')
    .map((part) => part.trim().replace(/^"|"$/g, '').replace(/ (ASC|DESC)$/i, ''))
    .filter(Boolean);

const splitLabels = (list) =>
  [...list.matchAll(/'((?:[^']|'')*)'/g)].map((match) => match[1].replace(/''/g, "'"));

/**
 * A column definition as Prisma writes it inside a CREATE TABLE body, or the tail
 * of an `ADD COLUMN` clause: `"name" TYPE [NOT NULL] [DEFAULT ...]`.
 */
export function parseColumnDefinition(name, rest) {
  let remainder = rest.trim().replace(/,$/, '').trim();
  let columnDefault = null;
  const defaultIndex = remainder.indexOf(' DEFAULT ');
  if (defaultIndex !== -1) {
    columnDefault = normalizeDefault(remainder.slice(defaultIndex + ' DEFAULT '.length));
    remainder = remainder.slice(0, defaultIndex);
  }
  let notNull = false;
  if (/ NOT NULL$/.test(remainder)) {
    notNull = true;
    remainder = remainder.slice(0, -' NOT NULL'.length);
  }
  return { name, type: normalizeType(remainder), notNull, default: columnDefault };
}

/**
 * Split a SQL script into statements. Honours single- and double-quoted text,
 * dollar quoting and `--` comments, so a semicolon inside a literal or a DO block
 * does not end a statement early.
 */
export function splitStatements(sql) {
  const statements = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let inDollar = false;
  for (let index = 0; index < sql.length; index += 1) {
    const char = sql[index];
    const next = sql[index + 1];
    if (!inSingle && !inDouble) {
      if (!inDollar && char === '-' && next === '-') {
        while (index < sql.length && sql[index] !== '\n') index += 1;
        current += '\n';
        continue;
      }
      if (char === '$' && next === '$') {
        inDollar = !inDollar;
        current += '$$';
        index += 1;
        continue;
      }
    }
    if (!inDollar) {
      if (char === "'" && !inDouble) inSingle = !inSingle;
      else if (char === '"' && !inSingle) inDouble = !inDouble;
      else if (char === ';' && !inSingle && !inDouble) {
        statements.push(current.trim());
        current = '';
        continue;
      }
    }
    current += char;
  }
  if (current.trim()) statements.push(current.trim());
  return statements.filter(Boolean);
}

const INDEX_STATEMENT =
  /^CREATE\s+(UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?"([^"]+)"\s+ON\s+"([^"]+)"(?:\s+USING\s+(\w+))?\s*\(([^)]*)\)([\s\S]*)$/i;

const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * `ALTER TABLE "t" ADD COLUMN a ..., ADD COLUMN b ...` is one statement with several
 * clauses. Split it at its top-level commas (outside parentheses and quotes) and
 * return one `ALTER TABLE "t" <clause>` statement per clause, so none is lost.
 */
export function splitTopLevelCommas(body) {
  const parts = [];
  let depth = 0;
  let quote = null;
  let start = 0;
  for (let index = 0; index < body.length; index += 1) {
    const ch = body[index];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    else if (ch === ',' && depth === 0) {
      parts.push(body.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(body.slice(start));
  return parts;
}

/** Collapse runs of whitespace outside string literals; literal text is kept byte for byte. */
export function collapseWhitespace(text) {
  let out = '';
  let quote = null;
  let pendingSpace = false;
  for (const ch of text) {
    if (quote) {
      out += ch;
      if (ch === quote) quote = null;
    } else if (/\s/.test(ch)) {
      pendingSpace = true;
    } else {
      if (pendingSpace && out !== '') out += ' ';
      pendingSpace = false;
      out += ch;
      if (ch === '"' || ch === "'") quote = ch;
    }
  }
  return out;
}

export function expandAlterClauses(statement) {
  const head = /^(ALTER\s+TABLE\s+"[^"]+")\s+([\s\S]+)$/i.exec(statement.trim());
  if (!head) return [statement];
  const clauses = splitTopLevelCommas(head[2]).map((clause) => collapseWhitespace(clause).trim());
  if (clauses.length === 1) return [statement];
  return clauses.map((clause) => `${head[1]} ${clause}`);
}

// ─────────────────────────────────────────────────────────────────────────────
// Statement model
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Data-modifying keywords. `ON UPDATE CASCADE` and `ON DELETE SET NULL` are
 * referential actions, not statements, so an UPDATE or DELETE directly after ON
 * does not count.
 */
const DML_WORD = /(?<!\bON\s)\b(?:UPDATE|INSERT|DELETE)\b/i;
const STATEMENT_DML = /^(?:UPDATE|INSERT|DELETE)\b/i;
const DDL_WORD = /\b(?:ALTER|CREATE|DROP|TRUNCATE|GRANT|REVOKE|COMMENT)\b/i;
/**
 * Anything here can change the database in a way this model does not follow, so
 * a DO block that uses it is unsupported, even when it contains no DDL.
 */
const OPAQUE_WORD =
  /\b(?:PERFORM|CALL|EXECUTE|LOCK|COPY|VACUUM|REFRESH|REINDEX|CLUSTER|ANALYZE|SET|RESET|COMMIT|ROLLBACK|SAVEPOINT)\b/i;

/** Functions a DO check block may call: aggregates and pure scalar functions, none of which write. */
const PURE_CHECK_CALLS = new Set(['count', 'sum', 'min', 'max', 'avg', 'coalesce', 'nullif', 'length', 'lower', 'upper', 'format', 'now', 'to_char', 'bool_or', 'exists']);
/** Keywords followed by a parenthesis, which are not calls. */
const CHECK_KEYWORDS = new Set(['if', 'in', 'and', 'or', 'not', 'then', 'when', 'on', 'from', 'where', 'select', 'values', 'as', 'using', 'elsif', 'end', 'case', 'having', 'over', 'partition', 'by', 'order', 'group', 'declare', 'begin']);

/** Remove string literals and quoted identifiers so keywords inside them are not read as SQL. */
const withoutQuoted = (text) => text.replace(/'(?:[^']|'')*'/g, "''").replace(/"(?:[^"]|"")*"/g, '""');

/** A stored name (already unquoted) as the canonical form used for comparison. */
const canonicalName = (name) =>
  canonicalIdentifier({ type: 'qid', value: `"${String(name).replace(/"/g, '""')}"` });

/**
 * Column list of an index as plain names, or `null` when any column is an
 * expression, carries DESC / NULLS / COLLATE / an operator class, or cannot be
 * read. Each of those changes the index, so none may be silently reduced to a name.
 */
export function plainIndexColumns(list) {
  const names = [];
  for (const part of String(list).split(',').map((item) => item.trim())) {
    const quoted = /^"([^"]+)"$/.exec(part);
    if (quoted) names.push(quoted[1]);
    else if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(part)) names.push(part);
    else return null;
  }
  return names.length > 0 ? names : null;
}

/** Split a `TO a, "B"` role list into canonical names; `null` if an item is not a plain name. */
function parseRoleList(text) {
  const roles = [];
  for (const item of text.split(',').map((part) => part.trim())) {
    if (/^"[^"]+"$/.test(item)) roles.push(canonicalIdentifier({ type: 'qid', value: item }));
    else if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(item)) roles.push(canonicalIdentifier({ type: 'id', value: item }));
    else return null;
  }
  return roles.length > 0 ? roles.sort() : null;
}

/** `CREATE POLICY "n" ON "t" [AS ..] [FOR ..] [TO ..] [USING (..)] [WITH CHECK (..)]`, or `null`. */
function parsePolicy(text) {
  const head = /^CREATE\s+POLICY\s+"([^"]+)"\s+ON\s+"([^"]+)"([\s\S]*)$/i.exec(text);
  if (!head) return null;
  let rest = head[3].trim();
  const policy = {
    name: head[1],
    table: head[2],
    permissive: 'PERMISSIVE',
    command: 'ALL',
    roles: ['public'],
    using: null,
    check: null,
  };
  let match;
  if ((match = /^AS\s+(PERMISSIVE|RESTRICTIVE)\b/i.exec(rest))) {
    policy.permissive = match[1].toUpperCase();
    rest = rest.slice(match[0].length).trim();
  }
  if ((match = /^FOR\s+(ALL|SELECT|INSERT|UPDATE|DELETE)\b/i.exec(rest))) {
    policy.command = match[1].toUpperCase();
    rest = rest.slice(match[0].length).trim();
  }
  if (/^TO\b/i.test(rest)) {
    const cut = rest.search(/\s+(?:USING|WITH\s+CHECK)\b/i);
    const roles = parseRoleList(rest.slice(2, cut === -1 ? undefined : cut).trim());
    if (!roles) return null;
    policy.roles = roles;
    rest = cut === -1 ? '' : rest.slice(cut).trim();
  }
  if ((match = /^USING\s*\(/i.exec(rest))) {
    const open = match[0].length - 1;
    const close = closingIndex(rest, open);
    if (close === -1) return null;
    policy.using = rest.slice(open + 1, close);
    rest = rest.slice(close + 1).trim();
  }
  if ((match = /^WITH\s+CHECK\s*\(/i.exec(rest))) {
    const open = match[0].length - 1;
    const close = closingIndex(rest, open);
    if (close === -1) return null;
    policy.check = rest.slice(open + 1, close);
    rest = rest.slice(close + 1).trim();
  }
  if (rest !== '') return null;
  return policy;
}

// ─────────────────────────────────────────────────────────────────────────────
// Functions
// ─────────────────────────────────────────────────────────────────────────────

/** Attributes the model follows. Anything else in a function header is unsupported. */
const FUNCTION_ATTRIBUTE =
  /^(STABLE|IMMUTABLE|VOLATILE|STRICT|CALLED\s+ON\s+NULL\s+INPUT|RETURNS\s+NULL\s+ON\s+NULL\s+INPUT|SECURITY\s+(?:DEFINER|INVOKER)|LANGUAGE\s+[A-Za-z_][A-Za-z0-9_]*|PARALLEL\s+(?:SAFE|UNSAFE|RESTRICTED)|NOT\s+LEAKPROOF|LEAKPROOF)(?=\s|$)/i;

/** Where the attribute list begins after the return type. */
const FUNCTION_ATTRIBUTE_BOUNDARY =
  /\s(?:STABLE|IMMUTABLE|VOLATILE|STRICT|CALLED|RETURNS\s+NULL|SECURITY|LANGUAGE|PARALLEL|NOT\s+LEAKPROOF|LEAKPROOF|COST|ROWS|SET|WINDOW|SUPPORT|TRANSFORM)\b/i;

/** Each attribute belongs to one family; a family given twice is a definition error. */
function functionAttributeFamily(word) {
  if (/^(STABLE|IMMUTABLE|VOLATILE)$/.test(word)) return 'volatility';
  if (/^(STRICT|CALLED|RETURNS)\b/.test(word)) return 'strict';
  if (word.startsWith('SECURITY')) return 'security';
  if (word.startsWith('LANGUAGE')) return 'language';
  if (word.startsWith('PARALLEL')) return 'parallel';
  return 'leakproof';
}

/** The identity of a function for comparison: its name and the types of its arguments. */
export const functionKey = (fn) => `${fn.name}(${fn.argumentTypes.join(', ')})`;

/**
 * Parse `CREATE [OR REPLACE] FUNCTION` with named arguments, a RETURNS type, the
 * modelled attributes, and an `AS $$ ... $$` body. Returns `{ fn }` or `{ error }`.
 *
 * The body is compared as text with whitespace collapsed outside literals. That
 * is exactly what PostgreSQL stores in pg_proc.prosrc, so an unchanged body
 * matches and any textual change is drift. Anything the header model does not
 * follow (argument modes, defaults, SET, COST, string bodies) is an error, never
 * a silent omission.
 */
export function parseFunctionStatement(text) {
  const head = /^CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+("(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)\s*\(([^()]*)\)\s+RETURNS\s+([\s\S]*)$/i.exec(
    text.trim(),
  );
  if (!head) return { error: 'the header is not one of the modelled forms' };
  const body = /\s+AS\s+\$\$([\s\S]*)\$\$\s*$/i.exec(head[3]);
  if (!body) return { error: 'only the AS $$ ... $$ body form is modelled' };

  const middle = head[3].slice(0, body.index).trim();
  const boundary = FUNCTION_ATTRIBUTE_BOUNDARY.exec(middle);
  const returns = boundary ? middle.slice(0, boundary.index).trim() : middle;
  let attributes = boundary ? middle.slice(boundary.index).trim() : '';
  if (returns === '') return { error: 'RETURNS has no type' };
  // pg_proc keeps only the element type for a set, so SETOF and TABLE cannot be compared as written.
  if (/^(SETOF|TABLE)\b/i.test(returns)) return { error: 'set-returning functions are not modelled' };

  const argumentTypes = [];
  if (head[2].trim() !== '') {
    for (const raw of head[2].split(',')) {
      const arg = raw.trim();
      if (/^(IN|OUT|INOUT|VARIADIC)\b/i.test(arg)) return { error: 'argument modes are not modelled' };
      if (/\bDEFAULT\b/i.test(arg)) return { error: 'argument defaults are not modelled' };
      const named = /^("(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)\s+(\S[\s\S]*)$/.exec(arg);
      if (!named) return { error: 'every argument must be named' };
      argumentTypes.push(normalizeType(named[2]));
    }
  }

  const fn = { volatility: 'v', strict: false, securityDefiner: false, leakproof: false, parallel: 'u' };
  const seen = new Set();
  let language = null;
  while (attributes !== '') {
    const match = FUNCTION_ATTRIBUTE.exec(attributes);
    if (!match) return { error: `attribute not modelled: ${attributes.slice(0, 40)}` };
    const word = match[1].replace(/\s+/g, ' ').toUpperCase();
    const family = functionAttributeFamily(word);
    if (seen.has(family)) return { error: `${family} is given more than once` };
    seen.add(family);
    switch (family) {
      case 'volatility':
        fn.volatility = { STABLE: 's', IMMUTABLE: 'i', VOLATILE: 'v' }[word];
        break;
      case 'strict':
        fn.strict = word !== 'CALLED ON NULL INPUT';
        break;
      case 'security':
        fn.securityDefiner = word === 'SECURITY DEFINER';
        break;
      case 'language':
        language = word.slice('LANGUAGE '.length).toLowerCase();
        break;
      case 'parallel':
        fn.parallel = { SAFE: 's', UNSAFE: 'u', RESTRICTED: 'r' }[word.split(' ')[1]];
        break;
      default:
        fn.leakproof = word === 'LEAKPROOF';
    }
    attributes = attributes.slice(match[0].length).trim();
  }
  if (!language) return { error: 'LANGUAGE is required' };

  const rawName = head[1];
  const name = rawName.startsWith('"') ? rawName.slice(1, -1).replace(/""/g, '"') : rawName.toLowerCase();
  return {
    fn: {
      name,
      argumentTypes,
      returns: normalizeType(returns),
      language,
      ...fn,
      config: null,
      body: collapseWhitespace(body[1]).trim(),
    },
  };
}

/**
 * The statement engine. Every statement is applied to one sequential state, in
 * application order, so ALTER TYPE RENAME and DROP TYPE mean what they do in the
 * database. Each statement is either understood, or recorded in `unsupported`.
 * Nothing is skipped silently.
 *
 * `ctx.guarded` is set while a statement runs inside a guard that makes it apply
 * only when the database lacks the object (`IF NOT EXISTS ... THEN`).
 */
/**
 * Records that existing rows of `table.column` may hold a value. The record is keyed by name,
 * not by column object: a later CREATE TABLE IF NOT EXISTS on an external table replaces the
 * column objects, and an object-keyed record would be lost. Sticky by name is conservative.
 */
function markMayHoldValues(state, table, column) {
  state.mayHoldValues.add(JSON.stringify([pgIdentifier(table), pgIdentifier(column)]));
}

function applyStatement(state, ctx, rawText) {
  const text = rawText.trim();
  const unsupported = (message) => state.unsupported.push(message);
  const findTable = (name) => state.tables.find((table) => table.name === name);
  const ensureTable = (name) => {
    let table = findTable(name);
    if (!table) {
      table = { name, columns: [], primaryKey: undefined, external: true };
      state.tables.push(table);
    }
    return table;
  };
  const rowSecurityOf = (table) => {
    if (!state.rowSecurity.has(table)) state.rowSecurity.set(table, { enabled: false, forced: false });
    return state.rowSecurity.get(table);
  };
  const addForeignKey = (foreignKey) => {
    const existing = state.foreignKeys.find((candidate) => candidate.name === foreignKey.name);
    if (!existing) state.foreignKeys.push(foreignKey);
    else if (!sameJson(existing, foreignKey)) {
      unsupported(`Duplicate foreign key "${foreignKey.name}" is declared more than once with different definitions`);
    }
  };
  let match;

  if ((match = /^CREATE\s+TYPE\s+(?:IF\s+NOT\s+EXISTS\s+)?"([^"]+)"\s+AS\s+ENUM\s*\(([\s\S]*)\)$/i.exec(text))) {
    const entry = { name: match[1], values: splitLabels(match[2]) };
    const existing = state.enums.find((candidate) => candidate.name === entry.name);
    if (!existing) state.enums.push(entry);
    else if (!sameJson(existing, entry)) {
      unsupported(`Duplicate enum "${entry.name}" is declared more than once with different values`);
    }
    return;
  }

  if ((match = /^ALTER\s+TYPE\s+"([^"]+)"\s+ADD\s+VALUE\s+(IF\s+NOT\s+EXISTS\s+)?'((?:[^']|'')*)'(?:\s+(BEFORE|AFTER)\s+'((?:[^']|'')*)')?$/i.exec(text))) {
    const enumEntry = state.enums.find((candidate) => candidate.name === match[1]);
    const value = match[3].replace(/''/g, "'");
    if (!enumEntry) {
      unsupported(`ALTER TYPE on an enum the history does not declare: "${match[1]}"`);
      return;
    }
    if (enumEntry.values.includes(value)) {
      // IF NOT EXISTS, or a guard that the database already satisfied.
      if (!match[2] && !ctx.guarded) unsupported(`ALTER TYPE adds "${value}", which "${match[1]}" already holds`);
      return;
    }
    if (match[4]) {
      const anchor = match[5].replace(/''/g, "'");
      const position = enumEntry.values.indexOf(anchor);
      if (position === -1) {
        unsupported(`ALTER TYPE "${match[1]}" positions a value relative to "${anchor}", which it does not hold`);
        return;
      }
      enumEntry.values.splice(match[4].toUpperCase() === 'BEFORE' ? position : position + 1, 0, value);
    } else {
      enumEntry.values.push(value);
    }
    return;
  }

  if ((match = /^ALTER\s+TYPE\s+"([^"]+)"\s+RENAME\s+TO\s+"([^"]+)"$/i.exec(text))) {
    const enumEntry = state.enums.find((candidate) => candidate.name === match[1]);
    if (!enumEntry || state.enums.some((candidate) => candidate.name === match[2])) {
      unsupported(`ALTER TYPE RENAME "${match[1]}" TO "${match[2]}" cannot be applied to the modelled enums`);
      return;
    }
    enumEntry.name = match[2];
    return;
  }

  if ((match = /^DROP\s+TYPE\s+(IF\s+EXISTS\s+)?"([^"]+)"$/i.exec(text))) {
    const position = state.enums.findIndex((candidate) => candidate.name === match[2]);
    if (position !== -1) state.enums.splice(position, 1);
    else if (!match[1]) unsupported(`DROP TYPE "${match[2]}" names an enum the history does not hold`);
    return;
  }

  if ((match = /^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?"([^"]+)"\s*\(([\s\S]*)\)$/i.exec(text))) {
    const name = match[1];
    const table = { name, columns: [], primaryKey: undefined };
    // Elements are split at top-level commas, so a foreign key wrapped over two lines is one element.
    for (const element of splitTopLevelCommas(match[2]).map((part) => collapseWhitespace(part).trim())) {
      const line = element;
      if (!line) continue;
      const primaryKey = /^CONSTRAINT\s+"([^"]+)"\s+PRIMARY KEY\s+\(([^)]*)\)$/i.exec(line);
      if (primaryKey) {
        table.primaryKey = splitColumns(primaryKey[2]);
        table.primaryKeyName = primaryKey[1];
        continue;
      }
      const inlineForeignKey = /^CONSTRAINT\s+"([^"]+)"\s+FOREIGN\s+KEY\s*\(([^)]*)\)\s+REFERENCES\s+"([^"]+)"\s*\(([^)]*)\)([\s\S]*)$/i.exec(line);
      if (inlineForeignKey) {
        // Same shape as the ALTER TABLE ... ADD CONSTRAINT form, so both spellings compare equal.
        const foreignKey = {
          name: inlineForeignKey[1],
          table: name,
          columns: splitColumns(inlineForeignKey[2]),
          refTable: inlineForeignKey[3],
          refColumns: splitColumns(inlineForeignKey[4]),
        };
        const actions = inlineForeignKey[5].trim();
        if (actions) foreignKey.actions = actions;
        addForeignKey(foreignKey);
        continue;
      }
      const column = /^"([^"]+)"\s+(.+)$/.exec(line);
      if (column) {
        table.columns.push(parseColumnDefinition(column[1], column[2]));
        continue;
      }
      unsupported(`Unsupported element in CREATE TABLE "${name}": ${line.slice(0, 100)}`);
    }
    for (const column of table.columns) {
      if (!isSupportedDefault(column.default)) {
        unsupported(`Unsupported default for "${name}"."${column.name}": ${column.default}`);
      }
    }
    const existing = findTable(name);
    if (existing && !existing.external) {
      if (!sameJson({ c: existing.columns, p: existing.primaryKey }, { c: table.columns, p: table.primaryKey })) {
        unsupported(`Duplicate table "${name}" is declared more than once with different columns`);
      }
    } else {
      if (existing) state.tables.splice(state.tables.indexOf(existing), 1);
      state.tables.push(table);
    }
    return;
  }

  if ((match = INDEX_STATEMENT.exec(text))) {
    let trailing = (match[6] ?? '').trim();
    const columns = plainIndexColumns(match[5] ?? '');
    if (!columns) {
      unsupported(`Unsupported index "${match[2]}" on "${match[3]}": an expression, ordering or collation is not modelled`);
      return;
    }
    const index = { name: match[2], table: match[3], columns, unique: Boolean(match[1]), predicate: null };
    if (match[4]) index.method = match[4].toLowerCase();
    if (/^NULLS\s+NOT\s+DISTINCT\b/i.test(trailing)) {
      index.nullsNotDistinct = true;
      trailing = trailing.replace(/^NULLS\s+NOT\s+DISTINCT\b/i, '').trim();
    }
    if (trailing !== '') {
      const where = /^WHERE\s+([\s\S]+)$/i.exec(trailing);
      if (!where) {
        unsupported(`Unsupported clause on index "${index.name}": ${trailing.slice(0, 80)}`);
        return;
      }
      index.predicate = where[1].trim();
      if (canonicalExpression(index.predicate) === null) {
        unsupported(`Unsupported partial index "${index.name}" on "${index.table}": the predicate is outside the modelled expression grammar`);
        return;
      }
    }
    const existing = state.indexes.find((candidate) => candidate.name === index.name);
    if (!existing) state.indexes.push(index);
    else if (!sameJson(existing, index)) {
      unsupported(`Duplicate index "${index.name}" is declared more than once with different definitions`);
    }
    return;
  }

  if ((match = /^ALTER\s+TABLE\s+"([^"]+)"\s+ADD\s+COLUMN\s+(?:IF\s+NOT\s+EXISTS\s+)?"([^"]+)"\s+([\s\S]+)$/i.exec(text))) {
    const column = parseColumnDefinition(match[2], match[3]);
    if (column.default !== null && !isSupportedDefault(column.default)) {
      unsupported(`Unsupported default for "${match[1]}"."${column.name}": ${column.default}`);
    }
    if (column.default !== null) markMayHoldValues(state, match[1], column.name);
    // A generated column is computed for every existing row (GENERATED ALWAYS AS (...) STORED),
    // so it holds a value even though its default is null. Its NULLs cannot be assumed.
    if (/\bGENERATED\b/i.test(match[3])) markMayHoldValues(state, match[1], column.name);
    // SERIAL, BIGSERIAL and SMALLSERIAL carry an implicit nextval() default, so the column has values.
    if (/^(SMALL|BIG)?SERIAL$/i.test(column.type ?? '')) markMayHoldValues(state, match[1], column.name);
    // Positive record: the history itself adds this column NULL-only. The check needs this record
    // as well as the absence of a mark, so a column the history never adds cannot be certified.
    if (!state.mayHoldValues.has(JSON.stringify([pgIdentifier(match[1]), pgIdentifier(column.name)]))) {
      state.nullOnlyAdds.add(JSON.stringify([pgIdentifier(match[1]), pgIdentifier(column.name)]));
    }
    const table = ensureTable(match[1]);
    const existing = table.columns.findIndex((candidate) => candidate.name === column.name);
    if (existing !== -1) {
      // The column already exists in the modelled history. PostgreSQL keeps the existing column and
      // its values, so a repeated IF NOT EXISTS is a no-op and the existing object (with any
      // provenance it holds, such as a USING transform) stays. A plain ADD would fail on apply.
      if (/^ALTER\s+TABLE\s+"[^"]+"\s+ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\b/i.test(text)) return;
      unsupported(`ADD COLUMN on existing column "${match[1]}"."${column.name}" (PostgreSQL rejects it on apply)`);
      return;
    }
    table.columns.push(column);
    return;
  }

  if ((match = /^ALTER\s+TABLE\s+"([^"]+)"\s+ALTER\s+COLUMN\s+"([^"]+)"\s+([\s\S]+)$/i.exec(text))) {
    const table = ensureTable(match[1]);
    let column = table.columns.find((candidate) => candidate.name === match[2]);
    if (!column && table.external) {
      // The column's other attributes live in the database, not in this history.
      column = { name: match[2], type: undefined, notNull: undefined, default: undefined };
      table.columns.push(column);
    }
    const clause = match[3].trim();
    if (!column) {
      unsupported(`ALTER COLUMN on unknown column "${match[1]}"."${match[2]}"`);
    } else if (/^SET NOT NULL$/i.test(clause)) column.notNull = true;
    else if (/^DROP NOT NULL$/i.test(clause)) column.notNull = false;
    else if (/^DROP DEFAULT$/i.test(clause)) column.default = null;
    else if ((match = /^SET DEFAULT ([\s\S]+)$/i.exec(clause))) {
      column.default = normalizeDefault(match[1]);
      if (!isSupportedDefault(column.default)) {
        unsupported(`Unsupported default for "${table.name}"."${column.name}": ${column.default}`);
      }
    } else if ((match = /^TYPE ([\s\S]+?)(?: USING ([\s\S]*))?$/i.exec(clause))) {
      column.type = normalizeType(match[1]);
      // A USING expression is evaluated on every existing row, so it can turn a NULL into a value.
      if (match[2] !== undefined) markMayHoldValues(state, table.name, column.name);
    } else {
      unsupported(`Unsupported ALTER COLUMN clause on "${table.name}"."${column.name}": ${clause.slice(0, 80)}`);
    }
    return;
  }

  if ((match = /^ALTER\s+TABLE\s+"([^"]+)"\s+ADD\s+CONSTRAINT\s+"([^"]+)"\s+FOREIGN\s+KEY\s*\(([^)]*)\)\s+REFERENCES\s+"([^"]+)"\s*\(([^)]*)\)([\s\S]*)$/i.exec(text))) {
    const foreignKey = {
      name: match[2],
      table: match[1],
      columns: splitColumns(match[3]),
      refTable: match[4],
      refColumns: splitColumns(match[5]),
    };
    const actions = match[6].trim();
    // NOT VALID is not a referential action. It only defers checking existing rows,
    // which VALIDATE CONSTRAINT does below. Stripping it keeps the key comparable.
    const notValid = /\bNOT\s+VALID\b/i.test(actions);
    const referentialActions = actions.replace(/\bNOT\s+VALID\b/gi, '').trim();
    if (referentialActions) foreignKey.actions = referentialActions;
    addForeignKey(foreignKey);
    if (notValid) state.notValid.set(`${match[1]}.${match[2]}`, true);
    return;
  }

  // Validates a foreign key added NOT VALID. This is the step that checks existing
  // rows, under SHARE UPDATE EXCLUSIVE, so the rehearsal's existing-row check applies
  // to the key it names.
  if ((match = /^ALTER\s+TABLE\s+"([^"]+)"\s+VALIDATE\s+CONSTRAINT\s+"([^"]+)"$/i.exec(text))) {
    const key = `${match[1]}.${match[2]}`;
    if (!state.notValid.has(key)) {
      unsupported(`VALIDATE CONSTRAINT "${match[2]}" on "${match[1]}" does not follow a NOT VALID foreign key in the history`);
    } else state.notValid.delete(key);
    return;
  }

  if ((match = /^ALTER\s+TABLE\s+"([^"]+)"\s+(ENABLE|DISABLE)\s+ROW\s+LEVEL\s+SECURITY$/i.exec(text))) {
    rowSecurityOf(match[1]).enabled = match[2].toUpperCase() === 'ENABLE';
    return;
  }

  if ((match = /^ALTER\s+TABLE\s+"([^"]+)"\s+(FORCE|NO\s+FORCE)\s+ROW\s+LEVEL\s+SECURITY$/i.exec(text))) {
    rowSecurityOf(match[1]).forced = match[2].toUpperCase() === 'FORCE';
    return;
  }

  if ((match = /^CREATE\s+POLICY\b/i.exec(text))) {
    const policy = parsePolicy(text);
    if (!policy) {
      unsupported(`Unsupported policy: ${text.replace(/\s+/g, ' ').slice(0, 120)}`);
      return;
    }
    for (const clause of ['using', 'check']) {
      if (policy[clause] === null) continue;
      const canonical = canonicalExpression(policy[clause]);
      if (canonical === null) {
        unsupported(`Unsupported policy expression in "${policy.name}" on "${policy.table}" (${clause}): outside the modelled grammar`);
        return;
      }
      policy[clause] = canonical;
    }
    if (state.policies.some((candidate) => candidate.table === policy.table && candidate.name === policy.name)) {
      unsupported(`Policy "${policy.name}" on "${policy.table}" is created more than once`);
      return;
    }
    state.policies.push(policy);
    return;
  }

  if ((match = /^DROP\s+POLICY\s+(IF\s+EXISTS\s+)?"([^"]+)"\s+ON\s+"([^"]+)"$/i.exec(text))) {
    const position = state.policies.findIndex((candidate) => candidate.table === match[3] && candidate.name === match[2]);
    if (position !== -1) state.policies.splice(position, 1);
    else if (!match[1]) unsupported(`DROP POLICY "${match[2]}" on "${match[3]}" names a policy the history does not hold`);
    return;
  }

  if ((match = /^DROP\s+INDEX\s+(IF\s+EXISTS\s+)?"([^"]+)"$/i.exec(text))) {
    const position = state.indexes.findIndex((candidate) => candidate.name === match[2]);
    if (position !== -1) state.indexes.splice(position, 1);
    // Without IF EXISTS, PostgreSQL fails the migration when the index is absent. Silently
    // skipping it here would let the rehearsal pass a migration that cannot run.
    else if (!match[1]) unsupported(`DROP INDEX "${match[2]}" names an index the history does not hold`);
    return;
  }

  if ((match = /^DO\s+\$\$([\s\S]*)\$\$$/i.exec(text))) {
    applyDoBlock(state, match[1].trim(), text);
    return;
  }

  if (STATEMENT_DML.test(text) || (/^WITH\b/i.test(text) && DML_WORD.test(withoutQuoted(text)))) {
    if (ctx.recordedData) {
      // A released migration's data already ran wherever it was applied. It is recorded
      // as history, not replayed, and its checksum pin is what makes that safe.
      state.recordedData.push({ migration: ctx.migration, statement: text.replace(/\s+/g, ' ').slice(0, 160) });
      return;
    }
    unsupported(`Data statement, which the schema check cannot verify: ${text.replace(/\s+/g, ' ').slice(0, 160)}`);
    return;
  }

  if (/^DROP\s+FUNCTION\b/i.test(text)) {
    unsupported(`DROP FUNCTION is not modelled: ${text.replace(/\s+/g, ' ').slice(0, 120)}`);
    return;
  }

  if (/^CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\b/i.test(text)) {
    const parsedFunction = parseFunctionStatement(text);
    if (parsedFunction.error) {
      unsupported(`Function definition not modelled (${parsedFunction.error}): ${text.replace(/\s+/g, ' ').slice(0, 120)}`);
      return;
    }
    const fn = parsedFunction.fn;
    const key = functionKey(fn);
    if (state.functions.has(key) && !/^CREATE\s+OR\s+REPLACE\b/i.test(text)) {
      unsupported(`Function ${key} is declared more than once without OR REPLACE`);
      return;
    }
    state.functions.set(key, fn);
    return;
  }

  unsupported(`Unsupported statement: ${text.replace(/\s+/g, ' ').slice(0, 120)}`);
}

const GUARD_CONSTRAINT_HEAD =
  /^IF\s+NOT\s+EXISTS\s*\(\s*SELECT\s+1\s+FROM\s+pg_constraint\s+WHERE\s+conname\s*=\s*'((?:[^']|'')+)'\s*\)\s+THEN\s+/i;
const GUARD_ENUM_HEAD =
  /^IF\s+NOT\s+EXISTS\s*\(\s*SELECT\s+1\s+FROM\s+pg_enum\s+e\s+JOIN\s+pg_type\s+t\s+ON\s+t\.oid\s*=\s*e\.enumtypid\s+WHERE\s+t\.typname\s*=\s*'((?:[^']|'')+)'\s+AND\s+e\.enumlabel\s*=\s*'((?:[^']|'')+)'\s*\)\s+THEN\s+/i;
const GUARD_END = /;\s*END\s+IF\s*;\s*/i;

/**
 * A guard block: `BEGIN` followed by one or more `IF NOT EXISTS (<catalog check>)
 * THEN <one statement>; END IF;`, then `END`. Returns the guarded statements with
 * the object each guard names, or `null` if the body is not that shape.
 */
function parseGuardBlock(body) {
  let rest = body.trim();
  if (!/^BEGIN\b/i.test(rest) || !/\bEND$/i.test(rest)) return null;
  rest = rest.replace(/^BEGIN\b/i, '').replace(/\bEND$/i, '').trim();
  const guarded = [];
  while (rest !== '') {
    const constraint = GUARD_CONSTRAINT_HEAD.exec(rest);
    const enumValue = constraint ? null : GUARD_ENUM_HEAD.exec(rest);
    const head = constraint ?? enumValue;
    if (!head) return null;
    const after = rest.slice(head[0].length);
    const end = GUARD_END.exec(after);
    if (!end) return null;
    const inner = after.slice(0, end.index).trim();
    if (splitStatements(inner).length !== 1) return null;
    guarded.push({
      inner,
      guard: constraint
        ? { kind: 'constraint', name: constraint[1].replace(/''/g, "'") }
        : { kind: 'enum', type: enumValue[1].replace(/''/g, "'"), label: enumValue[2].replace(/''/g, "'") },
    });
    rest = after.slice(end.index + end[0].length).trim();
  }
  return guarded.length > 0 ? guarded : null;
}

/** Does the guarded statement create the object its guard names? A mismatch is unsupported. */
function guardNamesStatement(guard, inner) {
  if (guard.kind === 'constraint') {
    return /^ALTER\s+TABLE\b/i.test(inner) && inner.includes(`CONSTRAINT "${guard.name}"`);
  }
  const add = /^ALTER\s+TYPE\s+"([^"]+)"\s+ADD\s+VALUE\s+(?:IF\s+NOT\s+EXISTS\s+)?'((?:[^']|'')*)'\s*$/i.exec(inner);
  return Boolean(add && add[1] === guard.type && add[2].replace(/''/g, "'") === guard.label);
}

/**
 * A DO block is one of three things, and anything else is unsupported:
 *  - a guard block (see parseGuardBlock): the guarded DDL is applied as declared,
 *    because the migration's intent is that the object exists afterwards;
 *  - a check block: no DDL, no data change and no opaque call, only RAISE and
 *    SELECT. It cannot change the schema, so it contributes nothing to the model;
 *  - anything else (DDL outside a guard, data change, EXECUTE, PERFORM, ...).
 */
function applyDoBlock(state, body, text) {
  const unsupported = (message) => state.unsupported.push(message);
  const short = text.replace(/\s+/g, ' ').slice(0, 120);
  const guarded = parseGuardBlock(body);
  if (guarded) {
    for (const { inner, guard } of guarded) {
      if (!guardNamesStatement(guard, inner)) {
        unsupported(`Unsupported DO block: the guard does not name the object it creates: ${short}`);
        return;
      }
      applyStatement(state, { guarded: true }, inner);
    }
    return;
  }
  const stripped = withoutQuoted(body);
  if (DML_WORD.test(stripped)) {
    unsupported(`Data change inside a DO block, which the schema check cannot verify: ${short}`);
    return;
  }
  if (DDL_WORD.test(stripped) || OPAQUE_WORD.test(stripped)) {
    unsupported(`Unsupported DO block: ${short}`);
    return;
  }
  // A check block may only raise or read. A SELECT can still call a function that
  // writes, so every call must be on the pure list; any other call is unsupported.
  const calls = [...stripped.matchAll(/\b([A-Za-z_][A-Za-z0-9_$]*)\s*\(/g)].map((m) => m[1].toLowerCase());
  const impure = [...new Set(calls.filter((name) => !PURE_CHECK_CALLS.has(name) && !CHECK_KEYWORDS.has(name)))];
  if (impure.length > 0) {
    unsupported(`Unsupported DO block: calls ${impure.join(', ')}, which the check cannot verify: ${short}`);
    return;
  }
  // Otherwise it is a check block: it can only raise or read, so it adds nothing to the model.
}

/**
 * Parse a migration history into the objects it declares. `entries` is an ordered
 * list of `{ name, sql }`. Returns the declared objects, plus `unsupported`: every
 * statement the model cannot follow. Any entry in `unsupported` makes the verdict
 * `unknown`.
 */
export function parseHistory(entries, options = {}) {
  const recordData = options.recordData ?? new Set();
  const state = {
    recordedData: [],
    enums: [],
    tables: [],
    indexes: [],
    foreignKeys: [],
    rowSecurity: new Map(),
    policies: [],
    functions: new Map(),
    unsupported: [],
    // `table.constraint` for each foreign key added NOT VALID and not yet validated.
    notValid: new Map(),
    // Keys of columns whose existing rows may hold a value (see markMayHoldValues).
    mayHoldValues: new Set(),
    // Keys of columns this history adds with no DEFAULT, no generated expression and no SERIAL.
    nullOnlyAdds: new Set(),
  };
  for (const entry of entries) {
    // Only a released, pinned migration may have its data statements recorded. The
    // migration under review never may, even if it is named in the set.
    const recorded = recordData.has(entry.name) && entry.name !== options.pendingName;
    for (const statement of splitStatements(entry.sql).flatMap(expandAlterClauses)) {
      applyStatement(state, { guarded: false, migration: entry.name, recordedData: recorded }, statement);
    }
  }
  return truncateIdentifiers({
    enums: state.enums,
    tables: state.tables,
    indexes: state.indexes,
    foreignKeys: state.foreignKeys,
    rowSecurity: [...state.rowSecurity.entries()]
      .filter(([, value]) => value.enabled || value.forced)
      .map(([table, value]) => ({ table, enabled: value.enabled, forced: value.forced })),
    policies: state.policies,
    functions: [...state.functions.values()],
    recordedData: state.recordedData,
    unsupported: [
      ...state.unsupported,
      // A NOT VALID key that is never validated is not known to hold for existing rows.
      ...[...state.notValid.keys()].map(
        (key) => `Foreign key ${key} is added NOT VALID and the history never validates it`,
      ),
    ],
    mayHoldValues: [...state.mayHoldValues],
    nullOnlyAdds: [...state.nullOnlyAdds],
  });
}

/** One migration's SQL, parsed as a single file. */
export function parseMigration(sql) {
  return parseHistory([{ name: '', sql }]);
}

/**
 * PostgreSQL keeps at most 63 bytes of an identifier (NAMEDATALEN - 1) and truncates
 * the rest silently. The database therefore holds the truncated name, and so must the
 * migration side, or a long index name reads as a rename.
 */
export function pgIdentifier(name) {
  const bytes = Buffer.from(String(name), 'utf8');
  if (bytes.length <= 63) return String(name);
  let end = 63;
  // Never cut inside a multi-byte character: back up over continuation bytes.
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end).toString('utf8');
}

function truncateIdentifiers(parsed) {
  const id = (value) => (typeof value === 'string' ? pgIdentifier(value) : value);
  const list = (values) => (Array.isArray(values) ? values.map(id) : values);
  for (const table of parsed.tables) {
    table.name = id(table.name);
    for (const column of table.columns) column.name = id(column.name);
    if (table.primaryKey) table.primaryKey = list(table.primaryKey);
    if (table.primaryKeyName) table.primaryKeyName = id(table.primaryKeyName);
  }
  for (const index of parsed.indexes) {
    index.name = id(index.name);
    index.table = id(index.table);
    index.columns = list(index.columns);
  }
  for (const foreignKey of parsed.foreignKeys) {
    foreignKey.name = id(foreignKey.name);
    foreignKey.table = id(foreignKey.table);
    foreignKey.columns = list(foreignKey.columns);
    foreignKey.refTable = id(foreignKey.refTable);
    foreignKey.refColumns = list(foreignKey.refColumns);
  }
  for (const entry of parsed.enums) entry.name = id(entry.name);
  for (const entry of parsed.rowSecurity) entry.table = id(entry.table);
  for (const policy of parsed.policies) {
    policy.table = id(policy.table);
    policy.name = id(policy.name);
  }
  for (const fn of parsed.functions) fn.name = id(fn.name);
  return parsed;
}

/** `PRIMARY KEY (a, b)` -> ['a', 'b']. */
export function parsePrimaryKeyDef(definition) {
  const match = /^PRIMARY KEY \(([^)]*)\)$/.exec(definition.trim());
  return match ? splitColumns(match[1]) : undefined;
}

/** Parse a PostgreSQL index definition into the same shape as the migration's. */
export function parseIndexDef(indexdef) {
  // The column list stops at the FIRST closing bracket; anything after it may
  // include NULLS NOT DISTINCT and/or a partial predicate.
  const match =
    /^CREATE (UNIQUE )?INDEX (\S+) ON (?:(\w+)\.)?(\S+) USING (\w+) \((.*?)\)(?:\s+(NULLS NOT DISTINCT))?(?:\s+WHERE\s+(.*))?$/.exec(
      indexdef.trim(),
    );
  if (!match) return undefined;
  return {
    // pg_indexes.indexdef quotes both the index and the table.
    name: match[2].replace(/"/g, ''),
    table: match[4].replace(/"/g, ''),
    unique: Boolean(match[1]),
    method: match[5],
    columns: splitColumns(match[6]),
    ...(match[7] ? { nullsNotDistinct: true } : {}),
    predicate: match[8] ? match[8] : null,
  };
}

/** `FOREIGN KEY ("a") REFERENCES t("b") ON DELETE ...` into the same shape. */
export function parseConstraintDef(definition) {
  const match = /^FOREIGN KEY \(([^)]*)\) REFERENCES ([^()]+)\(([^)]*)\)(.*)$/.exec(definition.trim());
  if (!match) return undefined;
  return {
    columns: splitColumns(match[1]),
    refTable: match[2].trim().replace(/"/g, '').replace(/^public\./, ''),
    refColumns: splitColumns(match[3]),
    actions: match[4].trim(),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Introspection
// ─────────────────────────────────────────────────────────────────────────────

export const QUERIES = {
  // pg_catalog, not information_schema: information_schema only shows objects the
  // connecting role has privileges on, which turns a limited role into a bogus
  // "empty database" reading.
  tables: `SELECT c.relname AS table_name
             FROM pg_class c
             JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
            ORDER BY c.relname`,
  columns: `SELECT c.relname AS table_name,
                   a.attname AS column_name,
                   format_type(a.atttypid, a.atttypmod) AS formatted_type,
                   a.attnotnull AS not_null,
                   pg_get_expr(d.adbin, d.adrelid) AS column_default
              FROM pg_attribute a
              JOIN pg_class c ON c.oid = a.attrelid
              JOIN pg_namespace n ON n.oid = c.relnamespace
              LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
             WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
               AND a.attnum > 0 AND NOT a.attisdropped
             ORDER BY c.relname, a.attnum`,
  enums: `SELECT t.typname AS name, e.enumlabel AS label
          FROM pg_type t
          JOIN pg_enum e ON e.enumtypid = t.oid
          JOIN pg_namespace n ON n.oid = t.typnamespace
          WHERE n.nspname = 'public'
          ORDER BY t.typname, e.enumsortorder`,
  indexes: `SELECT i.indexname, i.indexdef
            FROM pg_indexes i
            LEFT JOIN pg_class ic
              ON ic.relname = i.indexname
             AND ic.relnamespace = (SELECT oid FROM pg_namespace WHERE nspname = 'public')
            -- Only indexes that BACK a primary key, unique or exclusion constraint are
            -- excluded (they are reported via constraints). A foreign key also sets
            -- conindid, to the REFERENCED unique index; excluding on any constraint hid
            -- those indexes, so the inspector reported real indexes as missing.
            LEFT JOIN pg_constraint con ON con.conindid = ic.oid AND con.contype IN ('p', 'u', 'x')
            WHERE i.schemaname = 'public' AND con.oid IS NULL
            ORDER BY i.indexname`,
  constraints: `SELECT c.conname AS name, c.contype AS type, rel.relname AS table_name,
                       c.convalidated AS validated, pg_get_constraintdef(c.oid) AS definition
                FROM pg_constraint c
                JOIN pg_class rel ON rel.oid = c.conrelid
                JOIN pg_namespace n ON n.oid = rel.relnamespace
                WHERE n.nspname = 'public' AND c.contype IN ('p', 'f', 'u')
                ORDER BY rel.relname, c.conname`,
  rowEstimates: `SELECT c.relname AS name, c.reltuples AS rows
                   FROM pg_class c
                   JOIN pg_namespace n ON n.oid = c.relnamespace
                  WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
                  ORDER BY c.relname`,
  views: `SELECT c.relname AS name
            FROM pg_class c
            JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'public' AND c.relkind IN ('v', 'm')
           ORDER BY c.relname`,
  rowSecurity: `SELECT c.relname AS name, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced
                  FROM pg_class c
                  JOIN pg_namespace n ON n.oid = c.relnamespace
                 WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
                   AND (c.relrowsecurity OR c.relforcerowsecurity)
                 ORDER BY c.relname`,
  // Read from the catalog, not from the flag alone: a table can have a policy that
  // is not visible through the flag, and the policy text is what must match.
  policies: `SELECT tablename, policyname, permissive, cmd,
                    ARRAY(SELECT r::text FROM unnest(roles) AS r) AS roles,
                    qual, with_check
               FROM pg_policies
              WHERE schemaname = 'public'
              ORDER BY tablename, policyname`,
  // Functions in public, excluding those an extension owns (they are not part of
  // the history). The argument types are read with format_type, the same
  // spelling a column type uses, so both sides normalise together.
  functions: `SELECT p.proname AS name,
                   p.prokind::text AS kind,
                   ARRAY(SELECT format_type(a.t, NULL)
                           FROM unnest(p.proargtypes::oid[]) WITH ORDINALITY AS a(t, n)
                          ORDER BY a.n) AS argument_types,
                   format_type(p.prorettype, NULL) AS return_type,
                   l.lanname AS language,
                   p.provolatile::text AS volatility,
                   p.proisstrict AS strict,
                   p.prosecdef AS security_definer,
                   p.proleakproof AS leakproof,
                   p.proparallel::text AS parallel,
                   p.proconfig::text AS config,
                   p.proretset AS returns_set,
                   p.prosrc AS body
              FROM pg_proc p
              JOIN pg_namespace n ON n.oid = p.pronamespace
              JOIN pg_language l ON l.oid = p.prolang
             WHERE n.nspname = 'public'
               AND NOT EXISTS (SELECT 1 FROM pg_depend d
                                WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
             ORDER BY p.proname, p.oid`,
  migrationBookkeeping: `SELECT to_regclass('public._prisma_migrations') IS NOT NULL AS present`,
  appliedMigrations: `SELECT migration_name, checksum, finished_at, rolled_back_at, applied_steps_count
                        FROM _prisma_migrations
                       ORDER BY started_at`,
};

/**
 * Run one read-only check inside a savepoint. A failure rolls back to the
 * savepoint, so the snapshot stays usable for the checks that follow.
 */
export async function checkedQuery(client, sql) {
  await client.query(`SAVEPOINT ${SAVEPOINT}`);
  try {
    const result = await client.query(sql);
    await client.query(`RELEASE SAVEPOINT ${SAVEPOINT}`);
    return result.rows;
  } catch (error) {
    await client.query(`ROLLBACK TO SAVEPOINT ${SAVEPOINT}`);
    await client.query(`RELEASE SAVEPOINT ${SAVEPOINT}`);
    throw error;
  }
}

const indexSignature = (index) =>
  `${index.table}(${index.columns.join(',')})` +
  `|${index.unique ? 'unique' : 'plain'}` +
  `|${index.method ?? 'btree'}` +
  `|${index.nullsNotDistinct ? 'nulls-not-distinct' : 'nulls-distinct'}` +
  `|${index.predicate ? normalizePredicate(index.predicate) : '-'}`;

/** Read what the database holds. Only SELECTs; the caller owns the transaction. */
export async function readInventory(client) {
  const rows = async (sql) => (await client.query(sql)).rows;
  const tables = await rows(QUERIES.tables);
  const columns = await rows(QUERIES.columns);
  const enums = await rows(QUERIES.enums);
  const indexRows = await rows(QUERIES.indexes);
  const constraints = await rows(QUERIES.constraints);
  const estimates = await rows(QUERIES.rowEstimates);
  const views = await rows(QUERIES.views);
  const secured = await rows(QUERIES.rowSecurity);
  const policyRows = await rows(QUERIES.policies);
  const routineRows = await rows(QUERIES.functions);
  const bookkeeping = await rows(QUERIES.migrationBookkeeping);

  const unsupported = views.map((row) => ({ kind: 'view', name: row.name }));

  // A policy whose expression the grammar cannot read cannot be compared, so it is
  // unsupported rather than matched by its raw text.
  const policies = [];
  for (const row of policyRows) {
    const using = row.qual === null ? null : canonicalExpression(row.qual);
    const check = row.with_check === null ? null : canonicalExpression(row.with_check);
    if ((row.qual !== null && using === null) || (row.with_check !== null && check === null)) {
      unsupported.push({ kind: 'policy-expression', name: `${row.tablename}.${row.policyname}`, reason: 'expression is outside the modelled grammar' });
    }
    policies.push({
      table: row.tablename,
      name: row.policyname,
      permissive: String(row.permissive).toUpperCase(),
      command: String(row.cmd).toUpperCase(),
      roles: [...row.roles].map(canonicalName).sort(),
      using,
      check,
    });
  }

  // Only plain functions are modelled. Procedures, aggregates and window functions
  // are unsupported, so they cannot read as matching.
  const functions = [];
  for (const row of routineRows) {
    if (row.kind !== 'f') {
      unsupported.push({ kind: 'routine', name: row.name, reason: `prokind ${row.kind} is not modelled` });
      continue;
    }
    if (row.returns_set === true) {
      unsupported.push({ kind: 'routine', name: row.name, reason: 'set-returning function is not modelled' });
      continue;
    }
    functions.push({
      name: row.name,
      argumentTypes: [...row.argument_types].map(normalizeFormattedType),
      returns: normalizeFormattedType(row.return_type),
      language: row.language,
      volatility: row.volatility,
      strict: row.strict === true,
      securityDefiner: row.security_definer === true,
      leakproof: row.leakproof === true,
      parallel: row.parallel,
      config: row.config ?? null,
      body: collapseWhitespace(row.body ?? '').trim(),
    });
  }

  const estimateByName = new Map(
    estimates.map((row) => [row.name, Number(row.rows) < 0 ? null : Number(row.rows)]),
  );
  const enumMap = new Map();
  for (const row of enums) {
    if (!enumMap.has(row.name)) enumMap.set(row.name, []);
    enumMap.get(row.name).push(row.label);
  }

  const indexes = [];
  for (const row of indexRows) {
    const parsed = parseIndexDef(row.indexdef);
    if (!parsed) {
      // Kept as unsupported rather than silently filtered: an index the tool
      // cannot read is an index it cannot compare.
      unsupported.push({ kind: 'index-definition', name: row.indexname, reason: 'could not be parsed' });
      continue;
    }
    if (parsed.predicate && canonicalExpression(parsed.predicate) === null) {
      unsupported.push({ kind: 'index-definition', name: parsed.name, reason: 'partial index: predicate outside the modelled grammar' });
    }
    indexes.push(parsed);
  }
  const bySignature = new Map();
  for (const index of indexes) {
    const signature = indexSignature(index);
    if (!bySignature.has(signature)) bySignature.set(signature, []);
    bySignature.get(signature).push(index);
  }
  for (const group of bySignature.values()) {
    if (group.length > 1) {
      unsupported.push({
        kind: 'duplicate-index-signature',
        name: group.map((index) => index.name).join(', '),
        table: group[0].table,
        columns: group[0].columns,
      });
    }
  }

  const present = Boolean(bookkeeping[0]?.present);
  let records = [];
  let readable = true;
  if (present) {
    try {
      records = await checkedQuery(client, QUERIES.appliedMigrations);
    } catch {
      // The role can see that the ledger exists but cannot read it. Say so, rather
      // than claiming the migration was never applied.
      readable = false;
    }
  }

  return {
    tables: tables.map((row) => ({
      name: row.table_name,
      rowEstimate: estimateByName.get(row.table_name) ?? null,
      columns: columns
        .filter((column) => column.table_name === row.table_name)
        .map((column) => ({
          name: column.column_name,
          type: normalizeFormattedType(column.formatted_type),
          notNull: column.not_null === true || column.not_null === 't',
          default: normalizeDefault(column.column_default),
        })),
    })),
    enums: [...enumMap.entries()].map(([name, values]) => ({ name, values })),
    indexes,
    rowSecurity: secured.map((row) => ({
      table: row.name,
      enabled: row.enabled === true,
      forced: row.forced === true,
    })),
    policies,
    functions,
    foreignKeys: constraints
      .filter((row) => row.type === 'f')
      // `validated` is false while a key is NOT VALID: its existing rows are not known to satisfy it.
      .map((row) => ({
        name: row.name,
        table: row.table_name,
        validated: row.validated !== false,
        ...parseConstraintDef(row.definition),
      }))
      .filter((fk) => fk.columns),
    primaryKeys: constraints
      .filter((row) => row.type === 'p')
      .map((row) => ({ name: row.name, table: row.table_name, columns: parsePrimaryKeyDef(row.definition) }))
      .filter((pk) => pk.columns),
    migrationBookkeeping: {
      present,
      readable,
      records: records.map((row) => ({
        migration_name: row.migration_name,
        checksum: row.checksum,
        finished_at: row.finished_at,
        rolled_back_at: row.rolled_back_at,
        applied_steps_count: row.applied_steps_count,
      })),
      applied: records.map((row) => row.migration_name),
    },
    unsupported,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Comparison
// ─────────────────────────────────────────────────────────────────────────────

const ledgerSucceeded = (record) => record.finished_at != null && record.rolled_back_at == null;

/**
 * Prisma accepts a migration's checksum with its line endings either as written or
 * swapped (schema-engine checksum.rs), because git can change them. The same three
 * forms are accepted here, so a migration applied from a CRLF checkout is not reported
 * as changed. Returns every accepted SHA-256 hex digest.
 */
export function ledgerChecksumsFor(bytes) {
  const buffer = Buffer.from(bytes);
  const text = buffer.toString('utf8');
  // The bytes as written come first: that is the digest the CLI pins with --migration-sha256.
  const scripts = [buffer, text, text.replace(/\r\n/g, '\n'), text.replace(/\n/g, '\r\n')];
  const digests = new Set();
  for (const script of scripts) {
    const digest = createHash('sha256').update(script).digest();
    digests.add(digest.toString('hex'));
    // Prisma also accepts checksums written before zero-padding was fixed: each byte
    // unpadded, so a leading zero nibble shortens the string (format_checksum_old, prisma-engines#1887).
    digests.add([...digest].map((byte) => byte.toString(16)).join(''));
  }
  return [...digests];
}

/**
 * Evidence in the ledger that must be resolved before anyone trusts a verdict.
 * Returns an array of `migration-ledger` findings; empty means the ledger holds
 * nothing against the history.
 *
 * HOLD cases: unreadable, unfinished, rolled back, duplicate successes, missing
 * metadata, a checksum that does not match (for every migration in the history), and a
 * migration in the history with no ledger row (except the migration under review, which may be pending).
 * Only the LATEST record per name is judged, so an earlier rolled-back attempt
 * followed by a completed success is not evidence against it.
 */
export function ledgerFindings(migration, inventory) {
  const ledger = inventory.migrationBookkeeping;
  if (!ledger?.present) return [];
  const finding = (target, detail) => ({ severity: 'unknown', kind: 'migration-ledger', target, detail });
  if (ledger.readable === false) {
    return [
      finding(
        LEDGER_TABLE,
        'the migration ledger exists but this role cannot read it, so whether the migration is recorded is unknown.',
      ),
    ];
  }

  const thisName = path.basename(path.dirname(migration.path ?? ''));
  const groups = new Map();
  for (const record of ledger.records ?? []) {
    if (!groups.has(record.migration_name)) groups.set(record.migration_name, []);
    groups.get(record.migration_name).push(record);
  }

  const findings = [];
  for (const [name, records] of groups) {
    const last = records[records.length - 1];
    const successes = records.filter(ledgerSucceeded);
    if (successes.length > 1) {
      findings.push(finding(name, `${successes.length} completed records exist for one migration.`));
    }
    if (last.finished_at == null) {
      findings.push(finding(name, 'the latest ledger record never finished.'));
    } else if (last.rolled_back_at != null) {
      findings.push(finding(name, 'the latest ledger record was rolled back.'));
    }
    if (last.applied_steps_count === undefined || last.applied_steps_count === null) {
      findings.push(finding(name, 'the ledger record is missing applied_steps_count.'));
    }
    // Own properties only: a ledger name such as "constructor" must not reach Object.prototype.
    const known = migration.checksumsByName ?? {};
    const expected = Object.hasOwn(known, name)
      ? known[name]
      : name === thisName && migration.sha256
        ? [migration.sha256]
        : null;
    if (expected && !expected.includes(last.checksum)) {
      findings.push(
        finding(
          name,
          name === thisName
            ? 'the ledger checksum does not match the migration file under review.'
            : 'the ledger checksum does not match the migration file in the history: the file changed after it was applied.',
        ),
      );
    }
  }
  // A migration in the history with no ledger row is not recorded as applied: `migrate deploy`
  // would run it again. Every migration under review is exempt, because it may still be
  // pending. That is the file named by --migration plus any later migration after the
  // released boundary. Naming only the last file here treated the earlier pending migrations
  // as released, which failed CI with three migrations under review.
  const underReview = new Set(migration.underReviewNames ?? []);
  for (const name of Object.keys(migration.checksumsByName ?? {})) {
    if (name === thisName || underReview.has(name) || groups.has(name)) continue;
    findings.push(
      finding(name, 'the migration is in the history but has no ledger row, so migrate deploy would run it again.'),
    );
  }
  return findings;
}

/**
 * Compare what the history declares with what the database holds. Differences are
 * reported both ways: objects only in the history are work to do, objects only in
 * the database are schema the history does not declare.
 */
export function compareInventory(migration, inventory) {
  const isLedger = (name) => name === LEDGER_TABLE;

  const migrationTables = new Map(migration.tables.map((table) => [table.name, table]));
  const dbTables = new Map(
    inventory.tables.filter((table) => !isLedger(table.name)).map((table) => [table.name, table]),
  );

  const tablesOnlyInMigration = [...migrationTables.keys()].filter((name) => !dbTables.has(name));
  const tablesOnlyInDb = [...dbTables.keys()].filter((name) => !migrationTables.has(name));

  const columnsOnlyInMigration = [];
  const columnsOnlyInDb = [];
  const columnTypeDiffs = [];
  const columnNullabilityDiffs = [];
  const columnDefaultDiffs = [];

  for (const [name, table] of migrationTables) {
    const dbTable = dbTables.get(name);
    if (!dbTable) continue;
    const dbColumns = new Map(dbTable.columns.map((column) => [column.name, column]));
    for (const column of table.columns) {
      const dbColumn = dbColumns.get(column.name);
      if (!dbColumn) {
        columnsOnlyInMigration.push({ table: name, column: column.name, type: column.type });
        continue;
      }
      // An external table's undeclared attributes are unknown, not different.
      if (column.type !== undefined && dbColumn.type !== column.type) {
        columnTypeDiffs.push({ table: name, column: column.name, db: dbColumn.type, migration: column.type });
      }
      if (column.notNull !== undefined && dbColumn.notNull !== column.notNull) {
        columnNullabilityDiffs.push({ table: name, column: column.name, db: dbColumn.notNull, migration: column.notNull });
      }
      if (column.default !== undefined && (dbColumn.default ?? null) !== (column.default ?? null)) {
        columnDefaultDiffs.push({ table: name, column: column.name, db: dbColumn.default, migration: column.default });
      }
    }
    if (!table.external) {
      for (const column of dbTable.columns) {
        if (!table.columns.some((candidate) => candidate.name === column.name)) {
          columnsOnlyInDb.push({ table: name, column: column.name, type: column.type });
        }
      }
    }
  }

  const enumsByName = (list) => new Map(list.map((entry) => [entry.name, entry]));
  const migrationEnums = enumsByName(migration.enums);
  const dbEnums = enumsByName(inventory.enums);
  const enumsOnlyInMigration = [...migrationEnums.keys()].filter((name) => !dbEnums.has(name));
  const enumsOnlyInDb = [...dbEnums.keys()].filter((name) => !migrationEnums.has(name));
  const enumValueDiffs = [];
  for (const [name, entry] of migrationEnums) {
    const dbEntry = dbEnums.get(name);
    if (!dbEntry) continue;
    const onlyInDb = dbEntry.values.filter((value) => !entry.values.includes(value));
    const onlyInMigration = entry.values.filter((value) => !dbEntry.values.includes(value));
    // Enum order is part of the type: ORDER BY and comparisons depend on it.
    const orderDiffers =
      onlyInDb.length === 0 &&
      onlyInMigration.length === 0 &&
      entry.values.join('\u0000') !== dbEntry.values.join('\u0000');
    if (onlyInDb.length || onlyInMigration.length || orderDiffers) {
      enumValueDiffs.push({ name, onlyInDb, onlyInMigration, orderDiffers });
    }
  }

  // Row-level security: the enable and force flags per table.
  const rlsOf = (list) => new Map((list ?? []).filter((entry) => !isLedger(entry.table)).map((entry) => [entry.table, entry]));
  const migrationRls = rlsOf(migration.rowSecurity);
  const dbRls = rlsOf(inventory.rowSecurity);
  const rowSecurityDiffs = [];
  for (const table of new Set([...migrationRls.keys(), ...dbRls.keys()])) {
    const want = migrationRls.get(table) ?? { enabled: false, forced: false };
    const have = dbRls.get(table) ?? { enabled: false, forced: false };
    if (want.enabled !== have.enabled || want.forced !== have.forced) {
      rowSecurityDiffs.push({
        table,
        migration: { enabled: want.enabled, forced: want.forced },
        db: { enabled: have.enabled, forced: have.forced },
      });
    }
  }

  // Policies are identified by table and name. The signature is everything that
  // changes what the policy admits: the mode, the command, the roles and both
  // expressions. Expressions are compared in canonical form.
  const policyKey = (policy) => `${policy.table}|${policy.name}`;
  const policySignature = (policy) =>
    `${policy.permissive}|${policy.command}|${policy.roles.join(',')}|USING ${policy.using ?? '-'}|CHECK ${policy.check ?? '-'}`;
  const migrationPolicies = new Map((migration.policies ?? []).map((policy) => [policyKey(policy), policy]));
  const dbPolicies = new Map(
    (inventory.policies ?? []).filter((policy) => !isLedger(policy.table)).map((policy) => [policyKey(policy), policy]),
  );
  const policiesOnlyInMigration = [...migrationPolicies.entries()]
    .filter(([key]) => !dbPolicies.has(key))
    .map(([, policy]) => policy);
  const policiesOnlyInDb = [...dbPolicies.entries()].filter(([key]) => !migrationPolicies.has(key)).map(([, policy]) => policy);
  const policyDiffs = [...migrationPolicies.entries()]
    .filter(([key, policy]) => dbPolicies.has(key) && policySignature(policy) !== policySignature(dbPolicies.get(key)))
    .map(([key, policy]) => ({
      table: policy.table,
      name: policy.name,
      migration: policySignature(policy),
      db: policySignature(dbPolicies.get(key)),
    }));

  // The access method, uniqueness, NULL semantics and predicate are part of an
  // index's identity. The name is compared separately, so a rename is reported as
  // a rename rather than as two unrelated indexes.
  const migrationIndexes = new Map(migration.indexes.map((index) => [indexSignature(index), index]));
  const dbIndexes = new Map(
    inventory.indexes.filter((index) => !isLedger(index.table)).map((index) => [indexSignature(index), index]),
  );
  const indexesOnlyInMigration = [...migrationIndexes.entries()]
    .filter(([signature]) => !dbIndexes.has(signature))
    .map(([, index]) => index);
  const indexesOnlyInDb = [...dbIndexes.entries()]
    .filter(([signature]) => !migrationIndexes.has(signature))
    .map(([, index]) => index);
  const indexNameDiffs = [...migrationIndexes.entries()]
    .filter(([signature, index]) => dbIndexes.has(signature) && dbIndexes.get(signature).name !== index.name)
    .map(([signature, index]) => ({
      table: index.table,
      columns: index.columns,
      migration: index.name,
      db: dbIndexes.get(signature).name,
    }));

  // Foreign keys: name, columns, target and referential actions are all identity.
  const fkKey = (fk) =>
    `${fk.name}|${fk.table}(${fk.columns.join(',')})->${fk.refTable}(${fk.refColumns.join(',')})` +
    `|${normalizeForeignKeyActions(fk.actions)}`;
  const migrationFks = new Map(migration.foreignKeys.map((fk) => [fkKey(fk), fk]));
  const dbFks = new Map(
    inventory.foreignKeys
      .filter((fk) => !isLedger(fk.table) && !isLedger(fk.refTable))
      .map((fk) => [fkKey(fk), fk]),
  );
  const foreignKeysOnlyInMigration = [...migrationFks.entries()]
    .filter(([key]) => !dbFks.has(key))
    .map(([, fk]) => fk);
  const foreignKeysOnlyInDb = [...dbFks.entries()].filter(([key]) => !migrationFks.has(key)).map(([, fk]) => fk);

  const pkKey = (pk) => `${pk.name ?? ''}|${pk.table}(${pk.columns.join(',')})`;
  const migrationPks = migration.tables
    .filter((table) => table.primaryKey)
    .map((table) => ({ name: table.primaryKeyName ?? '', table: table.name, columns: table.primaryKey }));
  const dbPks = inventory.primaryKeys
    .filter((pk) => !isLedger(pk.table))
    .filter((pk) => !migrationTables.get(pk.table)?.external);
  const migrationPkKeys = new Map(migrationPks.map((pk) => [pkKey(pk), pk]));
  const dbPkKeys = new Map(dbPks.map((pk) => [pkKey(pk), pk]));
  const primaryKeysOnlyInMigration = [...migrationPkKeys.entries()]
    .filter(([key]) => !dbPkKeys.has(key))
    .map(([, pk]) => pk);
  const primaryKeysOnlyInDb = [...dbPkKeys.entries()].filter(([key]) => !migrationPkKeys.has(key)).map(([, pk]) => pk);

  // Functions: identity is the name and the argument types, as PostgreSQL overloads
  // them. The signature is everything that changes what a call does or admits.
  const functionFields = (fn) => ({
    returns: fn.returns,
    language: fn.language,
    volatility: fn.volatility,
    strict: String(fn.strict),
    securityDefiner: String(fn.securityDefiner),
    leakproof: String(fn.leakproof),
    parallel: fn.parallel,
    config: fn.config ?? '-',
    body: fn.body,
  });
  const migrationFunctions = new Map((migration.functions ?? []).map((fn) => [functionKey(fn), fn]));
  const dbFunctions = new Map((inventory.functions ?? []).map((fn) => [functionKey(fn), fn]));
  const functionsOnlyInMigration = [...migrationFunctions.entries()]
    .filter(([key]) => !dbFunctions.has(key))
    .map(([, fn]) => fn);
  const functionsOnlyInDb = [...dbFunctions.entries()].filter(([key]) => !migrationFunctions.has(key)).map(([, fn]) => fn);
  const functionDiffs = [];
  for (const [key, fn] of migrationFunctions) {
    if (!dbFunctions.has(key)) continue;
    const want = functionFields(fn);
    const have = functionFields(dbFunctions.get(key));
    const fields = Object.keys(want).filter((field) => want[field] !== have[field]);
    if (fields.length > 0) functionDiffs.push({ name: key, fields });
  }

  const identical =
    tablesOnlyInMigration.length === 0 &&
    tablesOnlyInDb.length === 0 &&
    columnsOnlyInMigration.length === 0 &&
    columnsOnlyInDb.length === 0 &&
    columnTypeDiffs.length === 0 &&
    columnNullabilityDiffs.length === 0 &&
    columnDefaultDiffs.length === 0 &&
    enumsOnlyInMigration.length === 0 &&
    enumsOnlyInDb.length === 0 &&
    enumValueDiffs.length === 0 &&
    indexesOnlyInMigration.length === 0 &&
    indexesOnlyInDb.length === 0 &&
    indexNameDiffs.length === 0 &&
    foreignKeysOnlyInMigration.length === 0 &&
    foreignKeysOnlyInDb.length === 0 &&
    primaryKeysOnlyInMigration.length === 0 &&
    primaryKeysOnlyInDb.length === 0 &&
    rowSecurityDiffs.length === 0 &&
    policiesOnlyInMigration.length === 0 &&
    policiesOnlyInDb.length === 0 &&
    policyDiffs.length === 0 &&
    functionsOnlyInMigration.length === 0 &&
    functionsOnlyInDb.length === 0 &&
    functionDiffs.length === 0;

  return {
    identical,
    functionsOnlyInMigration,
    functionsOnlyInDb,
    functionDiffs,
    rowSecurityDiffs,
    policiesOnlyInMigration,
    policiesOnlyInDb,
    policyDiffs,
    tablesOnlyInMigration,
    tablesOnlyInDb,
    columnsOnlyInMigration,
    columnsOnlyInDb,
    columnTypeDiffs,
    columnNullabilityDiffs,
    columnDefaultDiffs,
    enumsOnlyInMigration,
    enumsOnlyInDb,
    enumValueDiffs,
    indexesOnlyInMigration,
    indexesOnlyInDb,
    indexNameDiffs,
    foreignKeysOnlyInMigration,
    foreignKeysOnlyInDb,
    primaryKeysOnlyInMigration,
    primaryKeysOnlyInDb,
  };
}

/** Objects the tool could not model, from both the history and the database. */
export function unsupportedItems(migration, inventory) {
  const fromMigration = (migration.unsupported ?? []).map((text) => ({ source: 'migration', text }));
  const fromDatabase = (inventory.unsupported ?? []).map((item) => ({
    source: 'database',
    text: `${item.kind}: ${item.name}${item.reason ? ` (${item.reason})` : ''}`,
  }));
  return [...fromMigration, ...fromDatabase];
}

/**
 * The inspection's verdict. Unsupported objects and ledger evidence are checked
 * first, so nothing can read as `clean` or `already-applied` while either is open.
 *
 * `commands` is always empty. This tool prints no migration command: whichever
 * action follows is a reviewed decision, not something the report recommends.
 */
export function decide(migration, inventory, comparison) {
  // Any object the model compares makes the target non-empty. A target with only a
  // function or a policy is not "empty", so it cannot read as clean.
  // The ledger is bookkeeping, not schema, but its presence makes the target non-empty: a
  // database holding only ledger rows must not read as "creates everything from scratch"
  // (clean). Removing this line would turn such a database into a false clean.
  const hasObjects =
    inventory.migrationBookkeeping?.present === true ||
    inventory.tables.length > 0 ||
    inventory.enums.length > 0 ||
    (inventory.functions ?? []).length > 0 ||
    (inventory.policies ?? []).length > 0 ||
    (inventory.rowSecurity ?? []).length > 0 ||
    inventory.indexes.length > 0 ||
    inventory.foreignKeys.length > 0 ||
    inventory.primaryKeys.length > 0;
  const names = migration.appliedNames ?? [path.basename(path.dirname(migration.path ?? ''))];
  const unsupported = unsupportedItems(migration, inventory);
  const ledger = ledgerFindings(migration, inventory);

  if (unsupported.length > 0) {
    return {
      verdict: 'unknown',
      summary:
        `${unsupported.length} object(s) or statement(s) could not be modelled, so this inspection cannot ` +
        'verify the database against the history. They are listed under "Unsupported". Until they are ' +
        'reviewed, no verdict of clean, already-applied or baseline is possible.',
      commands: [],
    };
  }

  if (ledger.length > 0) {
    return {
      verdict: 'unknown',
      summary:
        `The migration ledger holds ${ledger.length} item(s) that must be resolved before this ` +
        'inspection can be trusted (see the migration-ledger findings).',
      commands: [],
    };
  }

  if (!hasObjects) {
    return {
      verdict: 'clean',
      summary: 'The target is empty: the history creates everything from scratch.',
      commands: [],
    };
  }

  const successNames = new Set(
    (inventory.migrationBookkeeping.records ?? []).filter(ledgerSucceeded).map((record) => record.migration_name),
  );
  for (const name of inventory.migrationBookkeeping.applied ?? []) successNames.add(name);
  const recorded = names.every((name) => successNames.has(name));
  const isSet = names.length > 1;

  if (comparison.identical && recorded) {
    return {
      verdict: 'already-applied',
      summary: isSet
        ? `The ledger already records all ${names.length} migrations, and the database matches them.`
        : `The ledger already records ${names[0]}, and the database matches it.`,
      commands: [],
    };
  }

  const ledgerUnknown =
    inventory.migrationBookkeeping.present && inventory.migrationBookkeeping.readable === false
      ? ' Note: the migration ledger exists but this role cannot read it, so whether the migration is ' +
        'recorded is unknown.'
      : '';

  if (comparison.identical) {
    return {
      verdict: 'baseline',
      summary:
        `The database already matches the ${isSet ? 'whole history' : 'migration'} exactly (typical of an ` +
        'environment maintained with `prisma db push`). Running the SQL would fail on existing objects, so ' +
        'the migration would have to be recorded as applied instead. NOTE: on a rehearsal clone, identical ' +
        'can also mean the migrations under review change nothing structural. Confirm why the histories ' +
        'match before acting.' +
        ledgerUnknown,
      commands: [],
    };
  }

  // "Additive" means: the database is behind, but holds nothing the history does
  // not know about, and nothing differs in place.
  const additive =
    comparison.tablesOnlyInDb.length === 0 &&
    comparison.columnsOnlyInDb.length === 0 &&
    comparison.enumsOnlyInDb.length === 0 &&
    comparison.indexesOnlyInDb.length === 0 &&
    comparison.foreignKeysOnlyInDb.length === 0 &&
    comparison.primaryKeysOnlyInDb.length === 0 &&
    comparison.columnTypeDiffs.length === 0 &&
    comparison.columnNullabilityDiffs.length === 0 &&
    comparison.columnDefaultDiffs.length === 0 &&
    comparison.enumValueDiffs.length === 0 &&
    comparison.indexNameDiffs.length === 0 &&
    comparison.rowSecurityDiffs.length === 0 &&
    comparison.policiesOnlyInDb.length === 0 &&
    comparison.policyDiffs.length === 0 &&
    comparison.functionsOnlyInDb.length === 0 &&
    comparison.functionDiffs.length === 0;

  return {
    verdict: 'drift',
    additive,
    summary: recorded
      ? `The ledger records ${isSet ? `all ${names.length} migrations` : names[0]}, but the database does ` +
        'not match them: the ledger and the schema disagree. Investigate before resolving anything; a ' +
        'migration must never be marked applied on a database it did not build.'
      : additive
        ? 'The database is behind the history but holds no objects the history does not know about. ' +
          'This is the additive case: the missing objects are listed under "work to do".'
        : 'The database and the history disagree in both directions, or in type, nullability or default. ' +
          'This needs a reviewed plan before anything is applied.' +
          ledgerUnknown,
    commands: [],
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Data-level checks
// ─────────────────────────────────────────────────────────────────────────────

const quoteIdent = (identifier) => `"${String(identifier).replace(/"/g, '""')}"`;
const qualified = (table) => `"public".${quoteIdent(table)}`;

const FIXTURE_GAP =
  'the rehearsal fixture has no applicable row for this constraint, so the check would be vacuous. ' +
  'Seed a representative row before treating this migration as verified.';

function failureDetail(error) {
  if (error?.code === '42501') {
    return 'permission denied: this role cannot read the rows this check needs. No database values are included.';
  }
  // A driver message can quote row values. Only the SQLSTATE class is kept.
  return `the check could not complete (${error?.code ?? 'error'}); the message is withheld because it can contain database values.`;
}

/**
 * Can the constraints the history adds be added to the rows that exist?
 *
 * Every check runs inside a savepoint and records exactly one outcome: a blocking
 * finding, an unknown finding (the check could not run or had nothing to test),
 * or nothing (verified safe). A check that fails never counts as passed.
 *
 * `checks`, if supplied, receives one entry per check started, so a caller can
 * prove that every check ran.
 */
/**
 * Columns whose EXISTING rows may hold a value, so they cannot be assumed NULL:
 *  - added to an existing table WITH a DEFAULT. PostgreSQL writes that default into
 *    every existing row. A later DROP DEFAULT changes nothing already written.
 *  - retyped with `ALTER COLUMN ... TYPE ... USING <expr>`. The expression runs on
 *    every existing row, so a NULL can become a value (`USING 'missing'`).
 * Keyed on the column object, which truncateIdentifiers keeps (it renames in place).
 */

/**
 * True when the foreign key cannot be violated by existing rows because they hold NULL in
 * its key, so the existing-row check can be recorded as performed without a clone query.
 *
 * - MATCH SIMPLE (the default, and what Prisma writes): a row with ANY NULL key column is
 *   not checked, so one key column that this migration adds with no DEFAULT is enough.
 * - MATCH FULL: a row with SOME NULL key columns is a violation, so every key column must
 *   be a new column with no DEFAULT. Otherwise the query runs and decides.
 */
function newColumnHoldsOnlyNulls(table, column, migration, comparison) {
  const added = comparison.columnsOnlyInMigration.some(
    (candidate) => candidate.table === table && candidate.column === column,
  );
  if (!added) return false;
  const declared = migration.tables
    .find((candidate) => candidate.name === table)
    ?.columns.find((candidate) => candidate.name === column);
  // The history must positively record a NULL-preserving ADD COLUMN, and no later statement may
  // have given the column values. A history without either record cannot prove it, so the query runs.
  if (!Array.isArray(migration.nullOnlyAdds) || !Array.isArray(migration.mayHoldValues)) return false;
  const key = JSON.stringify([pgIdentifier(table), pgIdentifier(column)]);
  return (
    declared !== undefined &&
    migration.nullOnlyAdds.includes(key) &&
    !migration.mayHoldValues.includes(key)
  );
}

function newColumnLeavesKeyNull(fk, migration, comparison) {
  const leavesNull = (column) => newColumnHoldsOnlyNulls(fk.table, column, migration, comparison);
  const matchFull = /\bMATCH\s+FULL\b/i.test(fk.actions ?? '');
  return matchFull ? fk.columns.every(leavesNull) : fk.columns.some(leavesNull);
}

export async function safetyChecks(client, migration, rawComparison, inventory, checks = []) {
  // A caller may supply a partial comparison; an absent list means "nothing of that kind".
  const comparison = {
    indexesOnlyInMigration: [],
    foreignKeysOnlyInMigration: [],
    columnsOnlyInMigration: [],
    primaryKeysOnlyInMigration: [],
    columnNullabilityDiffs: [],
    ...rawComparison,
  };
  const findings = [...ledgerFindings(migration, inventory)];
  const dbTables = new Set(inventory.tables.map((table) => table.name));

  const count = async (sql) => {
    const rows = await checkedQuery(client, sql);
    const value = rows[0]?.count;
    if (value === undefined || value === null) throw new Error('count query returned no value');
    return BigInt(value);
  };
  const fixtureGap = (kind, target) =>
    findings.push({ severity: 'unknown', kind, target, detail: FIXTURE_GAP });
  const run = async (kind, target, body) => {
    checks.push({ kind, target });
    try {
      await body();
    } catch (error) {
      findings.push({ severity: 'unknown', kind, target, detail: failureDetail(error) });
    }
  };

  // 1. Unique indexes the history expects, against the rows that exist.
  for (const index of comparison.indexesOnlyInMigration) {
    if (!index.unique || !dbTables.has(index.table)) continue;
    const target = `${index.table}(${index.columns.join(', ')})`;
    // A key with one column this migration adds (no DEFAULT) holds NULL in every existing
    // row. A UNIQUE index with the default NULLS DISTINCT admits any number of NULLs, so it
    // cannot fail on existing rows. The query would also throw: the column is not in the
    // clone until the migration applies. So the check is recorded as performed, as for the
    // MATCH SIMPLE foreign key above. NULLS NOT DISTINCT is excluded, since NULLs collide
    // there. A column with a DEFAULT is excluded, because existing rows hold that value.
    if (
      !index.nullsNotDistinct &&
      index.columns.some((column) => newColumnHoldsOnlyNulls(index.table, column, migration, comparison))
    ) {
      await run('unique-index', target, async () => {});
      continue;
    }
    await run('unique-index', target, async () => {
      // PostgreSQL's UNIQUE allows many NULLs, and a partial unique index only
      // constrains rows matching its predicate. Count exactly the rows it indexes.
      const predicates = [];
      if (index.predicate) predicates.push(`(${index.predicate})`);
      if (!index.nullsNotDistinct) {
        predicates.push(...index.columns.map((column) => `${quoteIdent(column)} IS NOT NULL`));
      }
      const where = predicates.length ? ` WHERE ${predicates.join(' AND ')}` : '';
      const columns = index.columns.map(quoteIdent).join(', ');
      const duplicateSql =
        `SELECT COALESCE(SUM(duplicates), 0)::text AS count FROM (` +
        `SELECT COUNT(*) AS duplicates FROM ${qualified(index.table)}${where} ` +
        `GROUP BY ${columns} HAVING COUNT(*) > 1) grouped`;
      const duplicates = await count(duplicateSql);
      if (duplicates > 0n) {
        findings.push({
          severity: 'blocking',
          kind: 'unique-index',
          target,
          detail: `${duplicates} row(s) share a key with another row, so CREATE UNIQUE INDEX "${index.name}" would fail. Resolve the duplicates first.`,
          sql: duplicateSql,
        });
        return;
      }
      const applicable = await count(`SELECT COUNT(*)::text AS count FROM ${qualified(index.table)}${where}`);
      if (applicable === 0n) fixtureGap('unique-index', target);
    });
  }

  // 2. Foreign keys the history expects. MATCH SIMPLE (the default) skips any key
  //    with a NULL column, so only tuples with every child column present count.
  //    A key the clone already holds NOT VALID is not known to hold for existing rows, and
  //    the history's VALIDATE CONSTRAINT will check them. So it is checked here too, rather
  //    than skipped because it is not "only in the migration".
  const keyId = (fk) =>
    `${fk.name}|${fk.table}(${fk.columns.join(',')})->${fk.refTable}(${fk.refColumns.join(',')})` +
    `|${normalizeForeignKeyActions(fk.actions)}`;
  const notValidInClone = new Set(
    (inventory.foreignKeys ?? []).filter((fk) => fk.validated === false).map(keyId),
  );
  const foreignKeysToCheck = [
    ...comparison.foreignKeysOnlyInMigration,
    ...(migration.foreignKeys ?? []).filter(
      (fk) => notValidInClone.has(keyId(fk)) && !comparison.foreignKeysOnlyInMigration.some((other) => keyId(other) === keyId(fk)),
    ),
  ];
  for (const fk of foreignKeysToCheck) {
    if (!dbTables.has(fk.table)) continue;
    const target = `${fk.table}(${fk.columns.join(', ')}) → ${fk.refTable}`;
    // A key on a column this migration adds cannot be queried in the clone: the column
    // is not there yet, so the query fails and would be reported as unverifiable. But
    // ADD COLUMN with no DEFAULT leaves NULL in every existing row, and MATCH SIMPLE
    // (the default; Prisma never writes MATCH FULL) does not check a row with a NULL
    // key column. So existing rows satisfy the key by construction. A DEFAULT would be
    // written into every existing row, so that case still runs the query. Any data
    // statement in the migration is already an unsupported item, so this cannot hide
    // a backfill.
    if (newColumnLeavesKeyNull(fk, migration, comparison)) {
      await run('foreign-key', target, async () => {});
      continue;
    }
    await run('foreign-key', target, async () => {
      const child = `${qualified(fk.table)} child`;
      const matchable = fk.columns.map((column) => `child.${quoteIdent(column)} IS NOT NULL`).join(' AND ');
      const complete = `SELECT COUNT(*)::text AS count FROM ${child} WHERE ${matchable}`;

      // MATCH FULL rejects a row where SOME key columns are NULL and others are not. MATCH SIMPLE
      // skips such a row, so the NULL exclusion below is correct only for SIMPLE. Under FULL the
      // partial row is a violation that makes the constraint fail, so it is blocking. A row with
      // every key column NULL is fine under FULL, and a complete tuple is checked below.
      if (/\bMATCH\s+FULL\b/i.test(fk.actions ?? '')) {
        const anyNull = fk.columns.map((column) => `child.${quoteIdent(column)} IS NULL`).join(' OR ');
        const anyValue = fk.columns.map((column) => `child.${quoteIdent(column)} IS NOT NULL`).join(' OR ');
        const partialSql = `SELECT COUNT(*)::text AS count FROM ${child} WHERE (${anyNull}) AND (${anyValue})`;
        const partial = await count(partialSql);
        if (partial > 0n) {
          findings.push({
            severity: 'blocking',
            kind: 'foreign-key',
            target,
            detail: `${partial} row(s) have some but not all of the key columns NULL. MATCH FULL rejects such a row, so adding \"${fk.name}\" would fail.`,
            sql: partialSql,
          });
        }
      }

      if (!dbTables.has(fk.refTable)) {
        // The parent is created empty by the history, so every complete key is an orphan.
        const present = await count(complete);
        if (present > 0n) {
          findings.push({
            severity: 'blocking',
            kind: 'foreign-key',
            target,
            detail: `${present} row(s) carry a complete key, but \`${fk.refTable}\` does not exist yet. The history creates it empty, so adding "${fk.name}" would fail.`,
            sql: complete,
          });
        } else if (present === 0n) fixtureGap('foreign-key', target);
        return;
      }

      const pairs = fk.columns
        .map((column, position) => `child.${quoteIdent(column)} = parent.${quoteIdent(fk.refColumns[position])}`)
        .join(' AND ');
      const orphanSql =
        `SELECT COUNT(*)::text AS count FROM ${child} WHERE ${matchable} AND NOT EXISTS ` +
        `(SELECT 1 FROM ${qualified(fk.refTable)} parent WHERE ${pairs})`;
      const orphans = await count(orphanSql);
      if (orphans > 0n) {
        findings.push({
          severity: 'blocking',
          kind: 'foreign-key',
          target,
          detail: `${orphans} row(s) reference a parent that does not exist, so adding "${fk.name}" would fail.`,
          sql: orphanSql,
        });
        return;
      }
      if ((await count(complete)) === 0n) fixtureGap('foreign-key', target);
    });
  }

  // 3. NOT NULL columns the history adds to a table that already holds rows.
  for (const added of comparison.columnsOnlyInMigration) {
    const declared = migration.tables
      .find((table) => table.name === added.table)
      ?.columns.find((column) => column.name === added.column);
    if (!declared?.notNull || !dbTables.has(added.table)) continue;
    const column = { table: added.table, column: added.column, default: declared.default ?? null };
    const target = `${column.table}."${column.column}"`;
    const hasDefault = column.default !== null;
    if (hasDefault && !isSupportedDefault(column.default)) {
      findings.push({
        severity: 'unknown',
        kind: 'new-required-column-default',
        target,
        detail: `the new NOT NULL column has the default ${column.default}, which this tool cannot evaluate, so whether existing rows can be backfilled is unknown.`,
      });
      continue;
    }
    if (hasDefault) continue;
    await run('new-required-column', target, async () => {
      const sql = `SELECT COUNT(*)::text AS count FROM ${qualified(column.table)}`;
      const rows = await count(sql);
      if (rows > 0n) {
        findings.push({
          severity: 'blocking',
          kind: 'new-required-column',
          target,
          detail: `${rows} row(s) exist and the new NOT NULL column has no default, so adding it would fail.`,
          sql,
        });
      }
    });
  }

  // 4. Primary keys the history adds: duplicates and NULLs against existing rows.
  for (const pk of comparison.primaryKeysOnlyInMigration) {
    if (!dbTables.has(pk.table)) continue;
    const target = `${pk.table}(${pk.columns.join(', ')})`;
    const columns = pk.columns.map(quoteIdent).join(', ');
    await run('primary-key-duplicates', target, async () => {
      const sql =
        `SELECT COALESCE(SUM(duplicates), 0)::text AS count FROM (` +
        `SELECT COUNT(*) AS duplicates FROM ${qualified(pk.table)} GROUP BY ${columns} HAVING COUNT(*) > 1) grouped`;
      const duplicates = await count(sql);
      if (duplicates > 0n) {
        findings.push({
          severity: 'blocking',
          kind: 'primary-key-duplicates',
          target,
          detail: `${duplicates} row(s) share a primary key, so adding "${pk.name}" would fail.`,
          sql,
        });
      }
    });
    await run('primary-key-nulls', target, async () => {
      const sql = `SELECT COUNT(*)::text AS count FROM ${qualified(pk.table)} WHERE ${pk.columns
        .map((column) => `${quoteIdent(column)} IS NULL`)
        .join(' OR ')}`;
      const nulls = await count(sql);
      if (nulls > 0n) {
        findings.push({
          severity: 'blocking',
          kind: 'primary-key-nulls',
          target,
          detail: `${nulls} row(s) have a NULL in the primary key, so adding "${pk.name}" would fail.`,
          sql,
        });
      }
    });
  }

  // 5. Existing nullable columns the history makes NOT NULL.
  for (const diff of comparison.columnNullabilityDiffs) {
    if (diff.migration !== true || !dbTables.has(diff.table)) continue;
    const target = `${diff.table}."${diff.column}"`;
    await run('not-null', target, async () => {
      const total = await count(`SELECT COUNT(*)::text AS count FROM ${qualified(diff.table)}`);
      if (total === 0n) {
        fixtureGap('not-null', target);
        return;
      }
      const sql = `SELECT COUNT(*)::text AS count FROM ${qualified(diff.table)} WHERE ${quoteIdent(diff.column)} IS NULL`;
      const nulls = await count(sql);
      if (nulls > 0n) {
        findings.push({
          severity: 'blocking',
          kind: 'not-null',
          target,
          detail: `${nulls} row(s) are NULL, so setting NOT NULL would fail without a backfill.`,
          sql,
        });
      }
    });
  }

  // 6. Every table in the database is probed for visibility. A table this role
  //    cannot read makes every check about it unknown rather than safe.
  for (const table of inventory.tables) {
    if (table.name === LEDGER_TABLE) continue;
    await run('table-visibility', table.name, async () => {
      await checkedQuery(client, `SELECT 1 AS accessible FROM ${qualified(table.name)} LIMIT 0`);
    });
  }

  return findings;
}

// ─────────────────────────────────────────────────────────────────────────────
// Gating
// ─────────────────────────────────────────────────────────────────────────────

/** Blocking findings and unverifiable findings. Unverified is not the same as safe. */
export function gateFindings(findings = []) {
  const blocking = findings.filter((finding) => finding.severity === 'blocking');
  const unverifiable = findings.filter((finding) => finding.severity !== 'blocking');
  return {
    blocking,
    unverifiable,
    fails: blocking.length > 0 || unverifiable.length > 0,
  };
}

/** Whether a future apply step may proceed. This tool never applies, so this is advisory. */
export function applyRefusal({ verdict, findings = [] }) {
  if (verdict !== 'clean') return `the verdict is "${verdict}"`;
  const blocking = findings.filter((finding) => finding.severity === 'blocking');
  if (blocking.length > 0) {
    return `${blocking.length} blocking finding(s) must be resolved first`;
  }
  const unverifiable = findings.filter((finding) => finding.severity !== 'blocking');
  if (unverifiable.length > 0) {
    return (
      `${unverifiable.length} finding(s) could not be verified; resolve or explain them ` +
      'before applying'
    );
  }
  return null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Inspection and reporting
// ─────────────────────────────────────────────────────────────────────────────

const assertConnectedIdentity = (identity, target) => {
  const expected = {
    database: target.database,
    role: target.role,
    session_role: target.role,
    read_only: 'on',
    isolation: 'repeatable read',
    row_security: 'off',
    search_path: 'pg_catalog, public',
  };
  const mismatched = Object.keys(expected).filter((field) => identity[field] !== expected[field]);
  if (mismatched.length > 0) {
    // Field names only: the values are not echoed, so a wrong database or role is
    // not written into the report or the log.
    throw new Error(
      `Connected identity does not match the reviewed target (${mismatched.join(', ')}). ` +
        'Nothing was introspected and the snapshot was rolled back.',
    );
  }
};

/**
 * Inspect the database in one read-only snapshot. Always ends with ROLLBACK.
 * Returns the report object; `renderReport` and `writeReports` turn it into files.
 */
export async function inspectDatabase(client, migration, options) {
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  let report;
  try {
    await client.query('SET LOCAL row_security = off');
    await client.query('SET LOCAL search_path = pg_catalog, public');
    const identity = (await client.query(IDENTITY_QUERY)).rows[0] ?? {};
    assertConnectedIdentity(identity, options.target);

    const inventory = await readInventory(client);
    const comparison = compareInventory(migration, inventory);
    const decision = decide(migration, inventory, comparison);
    const checks = [];
    const findings = await safetyChecks(client, migration, comparison, inventory, checks);

    report = {
      schema: 'flowops.migration-rehearsal.inspect/v1',
      mode: 'inspect',
      status: 'REVIEW_REQUIRED',
      approval: 'NOT_GRANTED',
      generatedAt: new Date().toISOString(),
      target: {
        host: options.target.host,
        port: options.target.port ?? null,
        database: options.target.database,
        role: options.target.role,
      },
      server: { version: identity.server_version ?? null, address: identity.server_address ?? null },
      migration: {
        recordedData: (migration.recordedData ?? []).map((item) => ({ migration: item.migration, statement: item.statement })),
        path: options.migrationPath ?? migration.path ?? null,
        sha256: migration.sha256 ?? null,
        statements: migration.statementCount ?? null,
        names: migration.appliedNames ?? null,
        historySha256: migration.historySha256 ?? null,
        sourceRevision: options.sourceRevision ?? null,
        migrationRevision: options.migrationRevision ?? null,
      },
      cloneSource: {
        declared: options.cloneSource ?? null,
        independentlyVerifiedByTool: false,
      },
      inventory: {
        tables: inventory.tables.filter((table) => table.name !== LEDGER_TABLE).length,
        enums: inventory.enums.length,
        indexes: inventory.indexes.length,
        foreignKeys: inventory.foreignKeys.length,
        primaryKeys: inventory.primaryKeys.filter((pk) => pk.table !== LEDGER_TABLE).length,
        policies: inventory.policies?.length ?? 0,
        functions: inventory.functions?.length ?? 0,
        rowSecurityTables: inventory.rowSecurity?.length ?? 0,
        ledger: {
          present: inventory.migrationBookkeeping.present,
          readable: inventory.migrationBookkeeping.readable,
          records: inventory.migrationBookkeeping.records.length,
        },
      },
      unsupported: unsupportedItems(migration, inventory),
      comparison,
      decision: { ...decision, commands: [] },
      checksRun: checks.length,
      findings,
      postApplyVerification: { status: 'not-applicable' },
    };
  } finally {
    await client.query('ROLLBACK');
  }
  return report;
}

/** Render every finding and its SQL. Nothing is truncated: a reviewer sees the whole list. */
export function renderReport(report) {
  const { target, migration, decision, findings = [], comparison, unsupported = [], inventory } = report;
  const blocking = findings.filter((finding) => finding.severity === 'blocking');
  const unverifiable = findings.filter((finding) => finding.severity !== 'blocking');
  const list = (items, render) => (items.length === 0 ? '- none' : items.map((item) => `- ${render(item)}`).join('\n'));
  const findingLines = (items) =>
    items
      .map((finding) => {
        const sql = finding.sql ? `\n  \n  \`\`\`sql\n  ${finding.sql.replace(/\n/g, '\n  ')}\n  \`\`\`` : '';
        return `- **${finding.kind}** \`${finding.target}\` — ${finding.detail}${sql}`;
      })
      .join('\n');
  const section = (items, empty, render) => (items.length === 0 ? empty : render(items));

  const onlyInMigration = [
    ...comparison.tablesOnlyInMigration.map((name) => `table \`${name}\``),
    ...comparison.enumsOnlyInMigration.map((name) => `enum \`${name}\``),
    ...comparison.columnsOnlyInMigration.map((c) => `column \`${c.table}."${c.column}"\` (${c.type ?? 'type not declared'})`),
    ...comparison.indexesOnlyInMigration.map(
      (i) => `${i.unique ? 'unique ' : ''}index \`${i.name ?? '(unnamed)'}\` on \`${i.table}(${i.columns.join(', ')})\``,
    ),
    ...comparison.foreignKeysOnlyInMigration.map((fk) => `foreign key \`${fk.name}\` on \`${fk.table}\``),
    ...comparison.primaryKeysOnlyInMigration.map((pk) => `primary key \`${pk.name}\` on \`${pk.table}(${pk.columns.join(', ')})\``),
    ...comparison.policiesOnlyInMigration.map((p) => `policy \`${p.name}\` on \`${p.table}\``),
    ...comparison.functionsOnlyInMigration.map((fn) => `function \`${functionKey(fn)}\``),
  ];
  const onlyInDb = [
    ...comparison.tablesOnlyInDb.map((name) => `table \`${name}\``),
    ...comparison.enumsOnlyInDb.map((name) => `enum \`${name}\``),
    ...comparison.columnsOnlyInDb.map((c) => `column \`${c.table}."${c.column}"\``),
    ...comparison.indexesOnlyInDb.map(
      (i) => `${i.unique ? 'unique ' : ''}index \`${i.name}\` on \`${i.table}(${i.columns.join(', ')})\``,
    ),
    ...comparison.foreignKeysOnlyInDb.map((fk) => `foreign key \`${fk.name}\` on \`${fk.table}\``),
    ...comparison.primaryKeysOnlyInDb.map((pk) => `primary key \`${pk.name}\` on \`${pk.table}(${pk.columns.join(', ')})\``),
    ...comparison.policiesOnlyInDb.map((p) => `policy \`${p.name}\` on \`${p.table}\``),
    ...comparison.functionsOnlyInDb.map((fn) => `function \`${functionKey(fn)}\``),
  ];
  const changed = [
    ...comparison.columnTypeDiffs.map((d) => `\`${d.table}."${d.column}"\`: type ${d.db} → ${d.migration}`),
    ...comparison.columnNullabilityDiffs.map(
      (d) => `\`${d.table}."${d.column}"\`: ${d.db ? 'NOT NULL' : 'NULL'} → ${d.migration ? 'NOT NULL' : 'NULL'}`,
    ),
    ...comparison.columnDefaultDiffs.map(
      (d) => `\`${d.table}."${d.column}"\`: default ${d.db ?? '(none)'} → ${d.migration ?? '(none)'}`,
    ),
    ...comparison.enumValueDiffs.map((d) =>
      d.orderDiffers && d.onlyInDb.length === 0 && d.onlyInMigration.length === 0
        ? `enum \`${d.name}\`: same values in a different order`
        : `enum \`${d.name}\`: only in database ${JSON.stringify(d.onlyInDb)}, only in migration ${JSON.stringify(d.onlyInMigration)}`,
    ),
    ...comparison.rowSecurityDiffs.map(
      (d) =>
        `row-level security on \`${d.table}\`: database enable=${d.db.enabled}, force=${d.db.forced} → migration enable=${d.migration.enabled}, force=${d.migration.forced}`,
    ),
    ...comparison.policyDiffs.map(
      (d) => `policy \`${d.name}\` on \`${d.table}\`: database [${d.db}] → migration [${d.migration}]`,
    ),
    ...comparison.functionDiffs.map(
      (d) => `function \`${d.name}\`: differs in ${d.fields.join(', ')}`,
    ),
    ...comparison.indexNameDiffs.map(
      (d) => `index on \`${d.table}(${d.columns.join(', ')})\`: named \`${d.db}\` in the database but \`${d.migration}\` in the migration`,
    ),
  ];
  const unsupportedLines = unsupported.map((item) => `${item.source}: ${item.text}`);
  const recordedData = migration.recordedData ?? [];
  const recordedLine = recordedData.length === 0
    ? ''
    : `- **Released data statements recorded (pinned by SHA-256, not replayed):** ${recordedData.length} in ${new Set(recordedData.map((item) => item.migration)).size} migration(s)\n`;

  return `# Migration rehearsal report

- **Status:** ${report.status} · **Approval:** ${report.approval} · **Mode:** ${report.mode} (nothing was applied)
- **Target:** \`${target.host}${target.port ? `:${target.port}` : ''}/${target.database}\` as role \`${target.role}\` (disposable clone; ${report.cloneSource?.independentlyVerifiedByTool ? 'independently verified' : 'clone source declared, not verified by this tool'}: ${report.cloneSource?.declared ?? 'not stated'})
- **Server:** PostgreSQL ${report.server?.version ?? 'unknown'}
- **History under review:** \`${migration.path ?? 'unknown'}\` · sha256 \`${migration.sha256 ?? 'unknown'}\`${migration.names ? ` · ${migration.names.length} migration(s) in order, history sha256 \`${migration.historySha256 ?? 'unknown'}\`` : ''}
- **Source revision:** \`${migration.sourceRevision ?? 'unknown'}\` · **Migration revision:** \`${migration.migrationRevision ?? 'unknown'}\`
- **Checks run:** ${report.checksRun ?? 0}
${recordedLine}- **Tables:** ${inventory.tables} · **enums:** ${inventory.enums} · **indexes:** ${inventory.indexes} · **foreign keys:** ${inventory.foreignKeys} · **primary keys:** ${inventory.primaryKeys} · **policies:** ${inventory.policies ?? 0} · **row-level security tables:** ${inventory.rowSecurityTables ?? 0}
- **Ledger:** ${inventory.ledger.present ? `present, ${inventory.ledger.readable ? 'readable' : 'NOT readable'}, ${inventory.ledger.records} record(s)` : 'absent'}

## Verdict: ${decision.verdict}

${decision.summary}

## Unsupported (not verified)

${section(unsupportedLines, 'None: every object and statement was modelled.', (items) => list(items, (line) => line))}

## Differences from the history

### Only in the history (work to do)

${section(onlyInMigration, 'None.', (items) => list(items, (line) => line))}

### Only in the database (not declared by the history)

${section(onlyInDb, 'None.', (items) => list(items, (line) => line))}

### Changed in place

${section(changed, 'None.', (items) => list(items, (line) => line))}

## Can the constraints be added to the existing rows?

### Blocking findings

${blocking.length === 0 ? 'None: no existing row contradicts a unique index, foreign key, primary key or NOT NULL column the history adds.' : findingLines(blocking)}

### Could not be verified

${unverifiable.length === 0 ? 'None: every check ran against the target.' : findingLines(unverifiable)}
`;
}

/**
 * Read host, port, database and role from a connection string with the WHATWG URL
 * parser. Credentials are never returned; the role is only the user name.
 */
export function describeTarget(url) {
  const raw = String(url);
  const userinfo = /^postgres(?:ql)?:\/\/([^/?]*)@/.exec(raw)?.[1];
  let role = '';
  if (userinfo !== undefined) {
    try {
      role = decodeURIComponent(userinfo.split(':')[0]);
    } catch {
      role = 'unknown';
    }
  }
  let parsed;
  try {
    // Drop userinfo before parsing: WHATWG rejects `postgres:@/db`, and the
    // credentials have no business in this object.
    parsed = new URL(raw.replace(/^(postgres(?:ql)?:\/\/)[^/?]*@/, '$1'));
  } catch {
    return { host: 'unknown', port: null, database: 'unknown', role };
  }
  let database = 'unknown';
  try {
    database = decodeURIComponent(parsed.pathname.replace(/^\//, '')) || 'unknown';
  } catch {
    database = 'unknown';
  }
  let hostname = parsed.hostname;
  try {
    hostname = decodeURIComponent(hostname);
  } catch {
    hostname = 'unknown';
  }
  hostname = hostname.replace(/^\[|\]$/g, '');
  // `?host=` names a unix-socket directory or a host and takes precedence, as libpq does.
  const override = parsed.searchParams.get('host');
  return {
    host: override || hostname,
    port: override || !parsed.port ? null : Number(parsed.port),
    database,
    role,
  };
}

/** The bare host of a `describeTarget` host string: strips brackets and a port. */
export function hostnameOf(host) {
  if (host.startsWith('[')) return host.slice(1, host.indexOf(']'));
  // A single colon means host:port. Several colons mean a bare IPv6 literal.
  return host.split(':').length === 2 ? host.split(':')[0] : host;
}

/**
 * Refuse anything that is not unmistakably a disposable clone. Every refusal is
 * a fixed sentence with the host and database name at most, never the credentials.
 */
export function assertDisposableTarget(url, { allowRemote = false, expected } = {}) {
  const raw = String(url);
  let query;
  try {
    query = new URL(raw.replace(/^(postgres(?:ql)?:\/\/)[^/?]*@/, '$1')).searchParams;
  } catch {
    throw new Error('The connection string is not a valid PostgreSQL URL.');
  }
  for (const key of query.keys()) {
    if (!ALLOWED_CONNECTION_OPTIONS.includes(key)) {
      throw new Error(
        `Refusing: unsupported connection option "${key}". Only ${ALLOWED_CONNECTION_OPTIONS.join(', ')} are accepted, ` +
          'because any other option can change the session.',
      );
    }
  }

  const target = describeTarget(raw);
  const { host, database } = target;
  if (!database || database === 'unknown') {
    throw new Error('Could not read the database name from the connection string.');
  }
  if (/prod/i.test(database) || /prod/i.test(host)) {
    throw new Error(`Refusing to rehearse against "${host}/${database}": it names production.`);
  }
  if (!DISPOSABLE_SUFFIXES.some((suffix) => database.toLowerCase().endsWith(suffix))) {
    throw new Error(
      `Refusing to rehearse against "${database}": the name must end in one of ${DISPOSABLE_SUFFIXES.join(', ')} ` +
        'so it is unmistakably a disposable clone.',
    );
  }
  const local = host === '' || host.startsWith('/') || LOCAL_HOSTS.includes(host);
  if (!local && !allowRemote) {
    throw new Error(
      `Refusing to run against non-local host "${host}" without --i-have-a-clone. ` +
        'The target must be a disposable clone created for this rehearsal.',
    );
  }
  if (expected) {
    for (const field of ['host', 'database', 'role']) {
      if (expected[field] !== undefined && target[field] !== expected[field]) {
        throw new Error(
          `The connected ${field} does not match the expected ${field}. Refusing to continue; ` +
            'the connection string was not printed.',
        );
      }
    }
  }
  return { ...target, local };
}

// ─────────────────────────────────────────────────────────────────────────────
// Command line
// ─────────────────────────────────────────────────────────────────────────────

const VALUE_FLAGS = new Set([
  '--mode',
  '--baseline',
  '--migration',
  '--migration-sha256',
  '--migrations-dir',
  '--report',
  '--source-revision',
  '--migration-revision',
  '--expected-host',
  '--expected-database',
  '--expected-role',
  '--clone-source',
]);
const BOOLEAN_FLAGS = new Set(['--i-have-a-clone', '--fail-on-blocking']);

export const USAGE = `Inspect a disposable clone against a migration history (read-only, never applies).

Usage:
  REHEARSAL_DATABASE_URL=postgresql://... node scripts/migrate-rehearsal.mjs \\
    --mode inspect --i-have-a-clone \\
    --migration <history.sql> --migration-sha256 <64 hex> \\
    --report <report.md> \\
    --source-revision <40 hex> --migration-revision <40 hex> \\
    --expected-host <host> --expected-database <name> --expected-role <role> \\
    --clone-source "<where the clone came from>" [--migrations-dir <dir>] [--fail-on-blocking]

With --baseline (with --migrations-dir) the data statements of pinned, released migrations\nare recorded rather than replayed; every other data statement stays unsupported.\n\nWith --migrations-dir the whole history up to the pending migration is compared, so
objects the released migrations created are not reported as missing.

The connection string comes only from REHEARSAL_DATABASE_URL. It is never a
command-line argument. The database name must end in one of ${DISPOSABLE_SUFFIXES.join(', ')}.`;

/** Parse and validate the command line and environment. Refuses anything ambiguous. */
export function parseOptions(argv, env = {}) {
  const values = new Map();
  const flags = new Set();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (BOOLEAN_FLAGS.has(arg)) {
      if (flags.has(arg)) throw new Error(`${arg} may be given only once.`);
      flags.add(arg);
      continue;
    }
    if (VALUE_FLAGS.has(arg)) {
      if (values.has(arg)) throw new Error(`${arg} may be given only once.`);
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) throw new Error(`${arg} needs a value.`);
      values.set(arg, value);
      index += 1;
      continue;
    }
    // The flag name is echoed, never its value: `--url <secret>` must not print the secret.
    throw new Error(
      `Unknown or refused option "${arg}". The connection string comes only from REHEARSAL_DATABASE_URL, ` +
        'and this tool never applies a migration.',
    );
  }

  const mode = values.get('--mode') ?? 'inspect';
  if (mode !== 'inspect') {
    throw new Error('Only --mode inspect is supported. This tool never applies a migration.');
  }
  if (!flags.has('--i-have-a-clone')) {
    throw new Error(
      'Refusing to run without --i-have-a-clone: state that the target is a disposable clone created for this rehearsal.',
    );
  }
  for (const flag of ['--migration', '--migration-sha256', '--report', '--source-revision', '--migration-revision', '--expected-host', '--expected-database', '--expected-role', '--clone-source']) {
    if (!values.get(flag)?.trim()) throw new Error(`${flag} is required.`);
  }
  const migrationSha256 = values.get('--migration-sha256').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(migrationSha256)) {
    throw new Error('--migration-sha256 must be a SHA-256 hex digest (64 hexadecimal characters).');
  }
  for (const flag of ['--source-revision', '--migration-revision']) {
    if (!/^[0-9a-f]{40}$/.test(values.get(flag).trim().toLowerCase())) {
      throw new Error(`${flag} must be a full Git SHA (40 hexadecimal characters).`);
    }
  }
  const url = env.REHEARSAL_DATABASE_URL;
  if (!url) {
    throw new Error(
      'Inject REHEARSAL_DATABASE_URL into the environment. The connection string is never accepted as a command-line argument.',
    );
  }

  const expected = {
    host: values.get('--expected-host').trim(),
    database: values.get('--expected-database').trim(),
    role: values.get('--expected-role').trim(),
  };
  // The operator asserts the clone (--i-have-a-clone), so a remote host is allowed;
  // the expected host, database and role are then checked against the URL.
  const target = assertDisposableTarget(url, { allowRemote: true, expected });

  return {
    mode: 'inspect',
    target,
    expected,
    migrationPath: path.resolve(values.get('--migration')),
    migrationSha256,
    reportPath: path.resolve(values.get('--report')),
    sourceRevision: values.get('--source-revision').trim().toLowerCase(),
    migrationRevision: values.get('--migration-revision').trim().toLowerCase(),
    cloneSource: values.get('--clone-source').trim(),
    failOnBlocking: flags.has('--fail-on-blocking'),
    // Optional: the whole history, so the comparison sees every released object.
    migrationsDir: values.has('--migrations-dir') ? path.resolve(values.get('--migrations-dir')) : null,
    baselinePath: values.has('--baseline') ? path.resolve(values.get('--baseline')) : null,
  };
}

/**
 * The history as one SQL text. Every file is closed by a `;` on its own line, so a file
 * without a final semicolon cannot fuse with the next one (the parser would otherwise
 * read two statements as one and report nothing).
 */
export function composeHistory(entries) {
  return entries.map((entry) => `${entry.bytes.toString('utf8').trimEnd()}\n;`).join('\n');
}

/**
 * The migration history up to and including the pending migration, oldest first.
 * Each entry is a folder under `migrationsDir` holding a `migration.sql`. Prisma's
 * folder names are timestamps, so lexical order is application order.
 *
 * The pending file passed with --migration must be the same bytes as its copy in
 * the directory; otherwise the history would not be the one the operator approved.
 */
export function loadHistory(migrationsDir, pendingPath, pendingBytes) {
  const pendingName = path.basename(path.dirname(pendingPath));
  const names = readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(path.join(migrationsDir, entry.name, 'migration.sql')))
    .map((entry) => entry.name)
    .sort();
  const last = names.indexOf(pendingName);
  if (last === -1) {
    throw new Error(`The pending migration ${pendingName} is not a folder in --migrations-dir.`);
  }
  const history = names.slice(0, last + 1).map((name) => ({
    name,
    bytes: readFileSync(path.join(migrationsDir, name, 'migration.sql')),
  }));
  if (!history[last].bytes.equals(pendingBytes)) {
    throw new Error(
      `${pendingName}/migration.sql in --migrations-dir differs from the file passed with --migration. ` +
        'Review both and pass the one that was approved.',
    );
  }
  return history;
}

/**
 * The baseline file says which migrations are live (`lastReleasedMigration`) and
 * pins the SHA-256 of each live migration whose data statements are recorded.
 */
export function readBaseline(file) {
  const baseline = JSON.parse(readFileSync(file, 'utf8'));
  if (typeof baseline.lastReleasedMigration !== 'string' || !baseline.lastReleasedMigration) {
    throw new Error(`${file} has no "lastReleasedMigration".`);
  }
  if (
    baseline.releasedDataSha256 !== undefined &&
    (baseline.releasedDataSha256 === null || typeof baseline.releasedDataSha256 !== 'object' || Array.isArray(baseline.releasedDataSha256))
  ) {
    throw new Error(`${file}: "releasedDataSha256" must be an object of migration name to SHA-256.`);
  }
  return baseline;
}

/**
 * The released migrations whose data statements may be recorded: at or before
 * `lastReleasedMigration`, not the migration under review, and pinned to exactly
 * the bytes the history holds. Anything else keeps its data statements unsupported.
 */
export function releasedDataNames(history, baseline) {
  const releasedThrough = baseline.lastReleasedMigration;
  if (!history.some((entry) => entry.name === releasedThrough)) {
    throw new Error(
      `The baseline names "${releasedThrough}", which is not in the history. The baseline is stale or the migration was renamed.`,
    );
  }
  const pendingName = history[history.length - 1].name;
  const pins = baseline.releasedDataSha256 ?? {};
  const names = new Set();
  for (const entry of history) {
    if (entry.name === pendingName || entry.name > releasedThrough) continue;
    const pin = pins[entry.name];
    if (typeof pin === 'string' && pin.toLowerCase() === createHash('sha256').update(entry.bytes).digest('hex')) {
      names.add(entry.name);
    }
  }
  return names;
}

/** The markdown report and its JSON sibling: `report.md` pairs with `report.json`. */
export function reportPathsFor(markdownPath) {
  return {
    markdownPath,
    jsonPath: path.join(
      path.dirname(markdownPath),
      `${path.basename(markdownPath, path.extname(markdownPath))}.json`,
    ),
  };
}

/**
 * The migration record an inspection runs against. Exported so the tests exercise the same
 * construction the CLI uses: `checksumsByName` feeds the ledger check for every migration.
 */
export function buildMigration({ parsed, migrationPath, sha256, sql, bytes, history, underReviewNames }) {
  return {
    ...parsed,
    path: migrationPath,
    sha256,
    underReviewNames: underReviewNames ?? [],
    checksumsByName: Object.fromEntries(
      (history ?? [{ name: path.basename(path.dirname(migrationPath)), bytes }]).map((entry) => [
        entry.name,
        ledgerChecksumsFor(entry.bytes),
      ]),
    ),
    statementCount: splitStatements(sql).length,
    ...(history
      ? {
          appliedNames: history.map((entry) => entry.name),
          historySha256: createHash('sha256').update(sql).digest('hex'),
        }
      : {}),
  };
}

/** Write the markdown and JSON reports, private and never overwriting. */
export function writeReports(report, markdownPath) {
  const { jsonPath } = reportPathsFor(markdownPath);
  for (const file of [markdownPath, jsonPath]) {
    if (existsSync(file)) {
      throw new Error(`${file} already exists; refusing to overwrite a rehearsal report.`);
    }
  }
  mkdirSync(path.dirname(markdownPath), { recursive: true });
  writeFileSync(markdownPath, renderReport(report), { flag: 'wx', mode: 0o600 });
  writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  chmodSync(markdownPath, 0o600);
  chmodSync(jsonPath, 0o600);
  return { markdownPath, jsonPath };
}

/**
 * Entry point. The migration checksum is verified BEFORE any connection, so an
 * unreviewed or changed file never reaches the database.
 */
export async function main(argv, env = process.env) {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(USAGE);
    return 0;
  }
  const options = parseOptions(argv, env);

  const bytes = readFileSync(options.migrationPath);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (sha256 !== options.migrationSha256) {
    throw new Error(
      `migration checksum mismatch: the file's SHA-256 is ${sha256}, but --migration-sha256 says ` +
        `${options.migrationSha256}. Review the file you approved, then pass its checksum.`,
    );
  }
  for (const file of Object.values(reportPathsFor(options.reportPath))) {
    if (existsSync(file)) throw new Error(`${file} already exists; refusing to overwrite a rehearsal report.`);
  }

  // With --migrations-dir the comparison covers every migration up to the pending one;
  // without it, the single file is all there is (the older, narrower behaviour).
  const history = options.migrationsDir ? loadHistory(options.migrationsDir, options.migrationPath, bytes) : null;
  const sql = history ? composeHistory(history) : bytes.toString('utf8');
  if (options.baselinePath && !history) {
    throw new Error('--baseline needs --migrations-dir: without the history there is no released migration to record.');
  }
  const baseline = options.baselinePath ? readBaseline(options.baselinePath) : null;
  // Each migration is parsed on its own, so the engine knows which file a statement is in.
  const parsed = history
    ? parseHistory(
        history.map((entry) => ({ name: entry.name, sql: entry.bytes.toString('utf8') })),
        {
          recordData: baseline ? releasedDataNames(history, baseline) : new Set(),
          pendingName: history[history.length - 1].name,
        },
      )
    : parseMigration(sql);
  // Under review: every history entry after the released boundary, not only the file named by
  // --migration. Without a baseline there is no boundary, so only that file is exempt, as before.
  const underReviewNames = history && baseline
    ? history.filter((entry) => entry.name > baseline.lastReleasedMigration).map((entry) => entry.name)
    : [];
  const migration = buildMigration({ parsed, migrationPath: options.migrationPath, sha256, sql, bytes, history, underReviewNames });

  // `pg` is CommonJS: accept either export shape.
  const pg = await import('pg');
  const Client = pg.Client ?? pg.default?.Client;
  if (typeof Client !== 'function') throw new Error('The `pg` package does not export Client.');
  const client = new Client({ connectionString: env.REHEARSAL_DATABASE_URL, connectionTimeoutMillis: 15000 });
  await client.connect();

  let report;
  try {
    report = await inspectDatabase(client, migration, options);
  } finally {
    await client.end();
  }

  writeReports(report, options.reportPath);
  console.log(renderReport(report));

  if (options.failOnBlocking) {
    const { blocking, unverifiable, fails } = gateFindings(report.findings);
    if (fails) {
      console.error(
        `::error::Migration rehearsal is not clean: ${blocking.length} blocking, ` +
          `${unverifiable.length} unverifiable finding(s). See ${options.reportPath}.`,
      );
      return 1;
    }
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2), process.env)
    .then((code) => process.exit(code))
    .catch((error) => {
      console.error(`::error::${error.message}`);
      process.exit(1);
    });
}
