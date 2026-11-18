#!/usr/bin/env node
/**
 * Tenant-scope audit — classifies every id-only database operation.
 *
 * A multi-tenant bug of this shape shipped once already: a tenant-scoped read
 * followed by an update keyed on id alone. This scanner finds every
 * update/delete/findUnique/findFirst whose arguments do not mention companyId,
 * and then decides WHY, because "no companyId" is not the same as "wrong".
 *
 * Classes, in the order they are decided:
 *   rls-protected   — the call sits inside a `withTenant(companyId, ...)` block,
 *                     so Postgres enforces the boundary regardless of the where
 *                     clause. Strictly stronger than an application filter.
 *   platform        — a file listed in the policy as cross-tenant by design
 *   reviewed        — a method listed in the policy, with the reason recorded
 *   platform-model — the table has no companyId column, so no tenant applies
 *   identity        — a lookup by email/token/reference, which is how the
 *                     tenant is discovered in the first place
 *   guarded-by-read — a preceding STATEMENT performs an actual DATABASE READ
 *                     naming both companyId and the identifier this write is
 *                     keyed on. The statement must really read: merely
 *                     mentioning companyId (a parameter list, a destructuring
 *                     line) is NOT a guard. See the note below.
 *   tenant-in-method — companyId exists in the method but no statement ties it
 *                     to this call. Suspicious; needs a human or a policy entry.
 *   unscoped        — no tenant anywhere in the enclosing method.
 *
 * The last two fail --check.
 *
 * WHY `guarded-by-read` DEMANDS A REAL READ
 * -----------------------------------------
 * The original rule accepted any earlier statement that merely MENTIONED
 * companyId alongside an identifier. In the real tree that was satisfied by the
 * method signature itself — `async updateThing(id: string, companyId: string)`
 * names both `id` and `companyId` and reads nothing — so 182 of 226
 * classifications were justified by a parameter list. The scanner reported
 * `unscoped: 0` while being unable to see a missing companyId filter. A guard
 * has to be a read: a statement that performs a query, or a call to a helper
 * that is handed companyId. Comments are stripped first, so a comment saying
 * "re-fetch with companyId" cannot act as the guard it only describes. Every exemption carries a written reason, and an
 * exemption that stops matching anything fails the build too, so the allowlist
 * cannot quietly rot into a place where bugs hide.
 *
 * Usage: node scripts/tenant-scope-audit.mjs [--format table|json|summary]
 *        [--root src] [--check]
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import {
  PLATFORM_SCOPE,
  METHOD_SCOPE,
  IDENTITY_FIELDS,
  PLATFORM_MODELS,
  callerTxIsTenantBound,
} from './tenant-scope-policy.mjs';

const ROOT = process.argv.includes('--root')
  ? process.argv[process.argv.indexOf('--root') + 1]
  : 'src';

// Every data operation the Prisma client offers, not just the reads.
//
// `count`, `create`, `createMany`, `upsert`, `groupBy` and `aggregate` used to
// be missing, and the effect was not "fewer warnings": an operation that is
// not in this list is never reported, so a `create` carrying another tenant's
// companyId was invisible however wrongly it was written. Adding them
// surfaced ten operations that had never been examined, three of them writes
// on tenant tables with no context at all.
//
// `findRaw`/`aggregateRaw`/`runCommandRaw` are deliberately absent — they take
// a raw query, which this scanner cannot parse and should not pretend to.
// `$executeRaw`/`$queryRaw` are handled separately.
const OPS = [
  'findUnique', 'findFirst', 'findMany',
  'create', 'createMany', 'update', 'updateMany', 'upsert',
  'delete', 'deleteMany',
  'count', 'aggregate', 'groupBy',
];
// The `(?:\s+as\s+any\s*\))?` alternatives match the cast form
// `(this.prisma.aiEvent as any).create(...)`, used wherever the generated
// client lacks a model or field. Without them those calls are invisible here:
// an id-only write on a tenant table went unreported because of how it was
// spelled, not because it was safe.
/**
 * Receivers are a placeholder here and substituted per file — see callFor().
 * An operation written through a `Prisma.TransactionClient` parameter called
 * anything but prisma/tx/db/trx was invisible to this scanner entirely: not
 * flagged, simply never matched. tenant-context-coverage.mjs had the same bug
 * and the same fix; a silent omission in one scanner is a silent omission in
 * the other.
 */
const CLIENT_TEMPLATE =
  `(?:this\\.)?(?:__RECEIVERS__)(?:\\s+as\\s+any\\s*\\))?\\.(\\w+)(?:\\s+as\\s+any\\s*\\))?\\.(${OPS.join('|')})\\s*\\(`;

const BASE_RECEIVERS = ['prisma', 'platform', 'platformPrisma', 'tx', 'db', 'trx'];

/** The call matcher for one file — see the note on CLIENT_TEMPLATE. */
function callFor(extraReceivers) {
  const names = [...BASE_RECEIVERS, ...extraReceivers]
    .filter((n) => /^[A-Za-z_$][\w$]*$/.test(n))
    .join('|');
  return new RegExp(CLIENT_TEMPLATE.replace('__RECEIVERS__', names), 'g');
}

const CALL = callFor([]);

/**
 * Identifiers declared as a transaction client in `source`, e.g.
 * `client: Prisma.TransactionClient`. In this codebase one is only ever
 * obtained from withTenant, so an op written through it is inside a tenant
 * context by contract rather than by anything visible at the call site.
 */
function txClientParams(source) {
  const names = new Set();
  for (const m of source.matchAll(/(\w+)\s*\??\s*:\s*(?:Prisma\.)?TransactionClient\b/g)) names.add(m[1]);
  return names;
}

// A two-space-indented member declaration — but NOT `if (`, `for (`, `while (`
// and friends, which match the same shape. Missing that truncates every method
// body at its first conditional, and every guard after an `if` goes unseen.
const CONTROL = '(?!if\\b|for\\b|while\\b|switch\\b|catch\\b|return\\b|else\\b|do\\b|function\\b)';
// ...and not a bare CALL. `    numberField('x', 'y');` has the same shape as a
// declaration once the indent is stripped; what distinguishes them is that a
// call ends in `;`. Letting calls through truncates a method at its first
// helper invocation and hides every guard before it.
const METHOD_START = new RegExp(
  `^(?!.*;\\s*$)(?: {2})(?!\\s)(?:private|public|protected|readonly|static|async|override|\\s)*${CONTROL}[\\w$]+\\s*(?:<[^>]*>)?\\s*\\(`,
);

function walk(dir) {
  const out = [];
  let stat;
  try {
    stat = statSync(dir);
  } catch {
    return out;
  }
  if (!stat.isDirectory()) return [dir];
  for (const entry of readdirSync(dir)) out.push(...walk(join(dir, entry)));
  return out;
}

/** Extract the argument text of a call, respecting nested brackets. */
function extractArgs(source, startIndex) {
  let depth = 0;
  const from = source.indexOf('(', startIndex);
  for (let i = from; i < source.length && i - from < 1200; i++) {
    const ch = source[i];
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return source.slice(from + 1, i);
    }
  }
  return source.slice(from + 1, from + 1200);
}

const stripStrings = (s) => s.replace(/'[^']*'|"[^"]*"|`[^`]*`/g, "''");

/**
 * The `where` clause of a Prisma argument object, and only the where clause.
 *
 * Slicing from `where:` to the end of the arguments also captured `select`,
 * `include`, `orderBy`, `take` and `data`. That made the "already scoped" test
 * below answer the wrong question: a query like
 *
 *     where: { mode: 'OCEAN' }, select: { id: true, companyId: true }
 *
 * was waved through as tenant-scoped because the word companyId appeared
 * somewhere in the arguments. It does not — selecting a column is not
 * filtering by it. That query reads across every tenant on the platform, and
 * the audit was reporting it as nothing at all.
 *
 * So: find the top-level `where:` key and take only its balanced object.
 */
/**
 * Index of the TOP-LEVEL `where:` key, or -1.
 *
 * A plain regex search for the first `where:` finds the first one ANYWHERE,
 * which for `findMany({ where, include: { jobs: { where: { status } } } })` is
 * the nested one inside `include`. That object is a filter on the joined rows,
 * not on the rows being fetched, so reading it answers a question nobody
 * asked — and reporting the top-level query as unscoped.
 */
function topLevelWhereKey(text) {
  const clean = stripStrings(text);
  let depth = 0;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (ch === '{' || ch === '[') depth++;
    else if (ch === '}' || ch === ']') depth--;
    else if (depth === 1 && /^where\s*:/.test(clean.slice(i))) return i;
  }
  return -1;
}

function whereClause(args, methodText = '') {
  const at = topLevelWhereKey(args);
  if (at >= 0) {
    const obj = balancedObjectFrom(args, at);
    // `where: { ...billableWhere, ... }` — the filter is assembled elsewhere,
    // so the names it spreads have to be resolved too.
    return `${obj}\n${variableDefinitions(spreadNames(obj), methodText)}`;
  }
  if (isShorthandWhere(args)) return variableDefinitions(['where'], methodText);
  return args;
}

/** `findMany({ where, orderBy })` — the filter arrives as a bare identifier. */
function isShorthandWhere(text) {
  const clean = stripStrings(text);
  let depth = 0;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (ch === '{' || ch === '[') depth++;
    else if (ch === '}' || ch === ']') depth--;
    else if (depth === 1 && /^where\s*[,}]/.test(clean.slice(i))) return true;
  }
  return false;
}

/** Take the balanced `{ … }` beginning at or after `from`. */
function balancedObjectFrom(text, from) {
  let i = text.indexOf('{', from);
  if (i < 0) return text.slice(from); // `where: someVariable` — keep the old behaviour
  let depth = 0;
  for (let j = i; j < text.length; j++) {
    const ch = text[j];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return text.slice(from, j + 1);
    }
  }
  return text.slice(from); // unbalanced: fall back rather than guess
}

const spreadNames = (text) => [...text.matchAll(/\.\.\.([A-Za-z_$][\w$]*)/g)].map((m) => m[1]);

/**
 * Every line of `methodText` that builds one of `names`: its declaration and
 * each later mutation.
 *
 * This is what makes the shorthand form legible. A list endpoint assembles its
 * filter over twenty lines and hands it over as `findMany({ where, take })`,
 * so the arguments contain no `where:` at all and there is nothing to read.
 * Taking the whole argument list does not help either — `orderBy`, `take` and
 * `include` say nothing about tenancy.
 *
 * Resolving the variable answers the actual question: is the object handed to
 * Prisma the one that names companyId?
 */
function variableDefinitions(names, methodText) {
  if (!names.length) return '';
  const lines = methodText.split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (!names.some((n) => declaresOrMutates(lines[i], n))) continue;
    // Extend to the end of the statement. `const where = {` on its own names
    // nothing — the filter is written over the lines that follow, and a
    // scanner that read only the declaration would report a correctly-scoped
    // query as unscoped.
    let j = i;
    let chunk = lines[i];
    let depth = bracketDepth(chunk);
    while (depth > 0 && j + 1 < lines.length) {
      j += 1;
      chunk += `\n${lines[j]}`;
      depth += bracketDepth(lines[j]);
    }
    out.push(chunk);
    i = j;
  }
  // One level of indirection: `const billableWhere = { ...base }`.
  const nested = spreadNames(out.join('\n')).filter((n) => !names.includes(n));
  return nested.length
    ? `${out.join('\n')}\n${variableDefinitions(nested, methodText)}`
    : out.join('\n');
}

/** Net bracket depth of a line, so a statement can be followed to its end. */
function bracketDepth(text) {
  const clean = stripStrings(text);
  let depth = 0;
  for (const ch of clean) {
    if (ch === '{' || ch === '[' || ch === '(') depth++;
    else if (ch === '}' || ch === ']' || ch === ')') depth--;
  }
  return depth;
}

/** True when `line` declares `name` (`const where = { … }`) or mutates it (`where.status = …`). */
function declaresOrMutates(line, name) {
  const trimmed = line.trimStart();
  if (trimmed.startsWith(`${name}.`) || trimmed.startsWith(`${name}[`)) return true;
  if (new RegExp('(?:const|let|var)\\s+' + name + '\\b').test(line)) return true;
  return new RegExp('\\b' + name + '\\s*=\\s*[{[]').test(line);
}

/** Identifiers in a `where` clause — the things a guarding statement could name. */
/**
 * Words that can appear in a resolved `where` expression but can never be the
 * name of a value read from the database.
 *
 * The Prisma operators and literals were the original list. The JavaScript
 * keywords are here because of what `guarded-by-read` actually does with this
 * set: it looks for a preceding STATEMENT that reads with `companyId` AND
 * mentions one of these identifiers, and reports that identifier as the thing
 * tying the write to the tenant.
 *
 * A shorthand `where` resolves to its whole assignment, `const` included. So
 * `const where = networkId ? {...} : {...}` contributed the identifier `const`
 * — and some statement somewhere in the method almost always declares a const,
 * so the guard matched on a keyword and reported a read-then-write chain that
 * did not exist. The classification was true by accident.
 *
 * Excluding them does not weaken the rule: a keyword cannot hold a row, so a
 * guard that only ever matched a keyword was never guarding anything.
 */
const NON_IDENTIFIERS = new Set([
  // Prisma operators, modifiers and literals
  'where', 'true', 'false', 'null', 'undefined', 'in', 'not', 'is', 'gt', 'lt',
  'gte', 'lte', 'contains', 'startsWith', 'endsWith', 'mode', 'select', 'data',
  'include', 'orderBy', 'take', 'skip', 'OR', 'AND', 'NOT',
  // JavaScript: declarations, control flow, operators
  'const', 'let', 'var', 'function', 'return', 'if', 'else', 'for', 'while',
  'switch', 'case', 'break', 'continue', 'new', 'typeof', 'instanceof', 'await',
  'async', 'class', 'extends', 'this', 'super', 'try', 'catch', 'finally',
  'throw', 'delete', 'void', 'do', 'yield', 'export', 'default', 'import',
  'from', 'of', 'static', 'get', 'set',
]);

function identifiersIn(whereText) {
  const text = stripStrings(whereText);
  const idents = new Set();
  const withoutKeys = text.replace(/([A-Za-z_$][\w$]*)\s*:/g, ' ');
  for (const m of withoutKeys.matchAll(/\b([A-Za-z_$][\w$]*)\b/g)) {
    const id = m[1];
    // `id` is deliberately NOT excluded: `where: { id }` is the most common
    // shape there is, and a guard naming both id and companyId is exactly the
    // read-then-write pattern we want to accept.
    if (NON_IDENTIFIERS.has(id)) continue;
    idents.add(id);
  }
  return idents;
}

/**
 * The enclosing method, as { start, end, text, offsetOf(charIndex) }.
 * NestJS services indent members by two spaces, which makes the method cheap
 * to find without parsing TypeScript — and knowing the method is what lets us
 * ask the useful question: does this function even HAVE a tenant to scope to?
 */
function enclosingMethod(lines, lineOffsets, lineNumber, charIndex) {
  const idx = lineNumber - 1;
  let start = 0;
  for (let i = idx; i >= 0; i--) {
    if (METHOD_START.test(lines[i]) && isDeclaration(lines[i])) {
      start = i;
      break;
    }
  }
  let end = lines.length;
  for (let i = idx + 1; i < lines.length; i++) {
    if ((METHOD_START.test(lines[i]) && isDeclaration(lines[i])) || /^\}/.test(lines[i])) {
      end = i;
      break;
    }
  }
  const text = lines.slice(start, end).join('\n');
  return { start, end, text, offsetIn: Math.max(0, charIndex - lineOffsets[start]) };
}

/**
 * A declaration's parentheses either stay open (multi-line signature, ends in
 * `(`) or close onto a body (`) {`). A call like `actorFrom(dto),` sitting in
 * an argument list has balanced parens and no `{`, so it is not a method.
 */
function isDeclaration(line) {
  if (/\{\s*$/.test(line)) return true;
  let depth = 0;
  for (const ch of line) {
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
  }
  return depth > 0;
}

const escapeId = (id) => id.replace(/\$/g, '\\$');

/**
 * Drop `//` and `/* *\/` comments. Without this, a comment that merely MENTIONS
 * companyId counts as "companyId is in scope" and upgrades a genuinely unscoped
 * call to `tenant-in-method`; worse, a comment could have satisfied the old
 * guarded-by-read rule outright.
 */
function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/[^\n]*/g, '$1 ');
}

// A read is either an inline Prisma query or a helper call handed companyId.
const CLIENT = '(?:this\\.)?(?:prisma|tx|db|trx|client)';
const READ_OPS =
  'findFirst|findUnique|findMany|findFirstOrThrow|findUniqueOrThrow|count|aggregate|groupBy';
const INLINE_READ = new RegExp(`${CLIENT}\\.[\\w$]+\\.(?:${READ_OPS})\\s*\\(`);
// `await this.getThing(id, companyId)` — the tenant check lives in the helper.
const HELPER_READ = /await[^\n]*this\.[A-Za-z_$][\w$]*\s*\([^)]*\bcompanyId\b/;

/**
 * True only when the statement actually fetches something tenant-scoped.
 * A parameter list, a destructuring line, an assignment or a comment does not
 * read, so it cannot protect the operation that follows it.
 */
function isReadStatement(stmt) {
  if (!/\bawait\b/.test(stmt)) return false;
  return INLINE_READ.test(stmt) || HELPER_READ.test(stmt);
}

/**
 * A write is protected when an earlier STATEMENT in the same method mentions
 * both companyId and an identifier this write is keyed on. Statement-level
 * rather than line-level because a Prisma `where` routinely spans lines:
 * `const waybill = await prisma.waybill.findFirst({\n  where: { trackingNumber, companyId },\n});`
 * feeds `update({ where: { id: waybill.id } })` three lines later.
 */
/**
 * Variables whose value carries companyId, resolved transitively.
 *
 * `const where: Prisma.XWhereInput = { companyId };` followed by
 * `findMany({ where })` is the common shape, and it hides the tenant from the
 * statement that does the reading: `companyId` appears two lines above the
 * query, not in it. A scanner that only looks at the query line sees an
 * unscoped read that is in fact scoped, and settles for a weaker explanation.
 */
function companyIdCarriers(text) {
  const carriers = new Set(['companyId']);
  const clean = stripComments(text);
  for (let pass = 0; pass < 3; pass++) {
    for (const m of clean.matchAll(/(?:const|let|var)\s+(\w+)\s*(?::[^=;]+)?=\s*([^;]*)/g)) {
      const name = m[1];
      if (carriers.has(name)) continue;
      for (const c of carriers) {
        if (new RegExp(`\\b${escapeId(c)}\\b`).test(m[2])) {
          carriers.add(name);
          break;
        }
      }
    }
  }
  return carriers;
}

/**
 * A call is tenant-guarded when the tenant reaches its arguments, either
 * literally or through a variable that carries companyId.
 *
 * The check is deliberately confined to the call's own text. A method
 * signature names companyId on the line above the query, so testing the whole
 * statement lets `async sweep(companyId: string) { const all = await …}`
 * qualify as a scoped read — it is not, and that is how `guardedNames` came to
 * contain an unscoped collection and then excused a per-row write over it.
 */
const CALL_ARGS = new RegExp(`\\.\\s*(?:${OPS.join('|')}|\\w+)\\s*\\(`);

function isGuardedCall(stmt, carriers) {
  const clean = stripComments(stmt);
  const at = clean.search(CALL_ARGS);
  const argText = at >= 0 ? clean.slice(at) : clean;
  if (/\bcompanyId\b/.test(argText)) return true;
  const whereValue = argText.match(/\bwhere\s*:\s*(\w+)/);
  const shorthand = /[{,]\s*where\s*[,}]/.test(argText);
  const whereCarrier = whereValue ? whereValue[1] : shorthand ? 'where' : null;
  return whereCarrier !== null && carriers.has(whereCarrier);
}

function guardedByRead(method, whereText) {
  const idents = identifiersIn(whereText);
  if (idents.size === 0) return null;
  const prefix = method.text.slice(0, method.offsetIn);
  const statements = prefix.split(';');
  const carriers = companyIdCarriers(prefix);
  const guardedNames = new Set();
  for (const stmt of statements) {
    const clean = stripComments(stmt);
    if (!isReadStatement(clean) || !isGuardedCall(stmt, carriers)) continue;
    for (const m of clean.matchAll(/(?:const|let|var)\s+(\w+)\s*(?::[^=;]+)?\s*=/g)) {
      guardedNames.add(m[1]);
    }
    for (const m of clean.matchAll(/(\w+)\s*=\s*(?:await\s+)?(?:this\.)?prisma/g)) {
      guardedNames.add(m[1]);
    }
  }

  for (let i = statements.length - 1; i >= 0; i--) {
    const stmt = statements[i];
    if (!isGuardedCall(stmt, carriers)) continue;
    // The statement must actually READ. A signature, a destructuring line or an
    // assignment can name companyId and the identifier while fetching nothing,
    // which is precisely how this rule used to be satisfied 182 times over.
    if (!isReadStatement(stripComments(stmt))) continue;
    for (const id of idents) {
      if (new RegExp(`\\b${escapeId(id)}\\b`).test(stmt)) return id;
    }
  }

  // Second hop: an identifier bound by iterating a collection that WAS read
  // scoped. `const reports = await …findMany({ where: { companyId } })` proves
  // ownership of `reports`; the per-row query that follows names `r.id`, not
  // `reports`, and without this hop the scanner cannot connect them.
  //
  // That matters more than tidiness: a rail-handshake count over `r.id` is
  // confined to a report this tenant owns, but the scanner was falling back to
  // "railHandshakeDeviation has no companyId column" — true, yet it is the
  // weakest explanation available, and unlike a proof it excuses every future
  // query on the model, including a genuinely unguarded one.
  if (guardedNames.size > 0) {
    const body = stripComments(prefix);
    const aliasOf = new Map();
    for (const name of guardedNames) {
      const n = escapeId(name);
      const iters = new RegExp(
        `\\b${n}\\s*\\.\\w+\\s*\\(\\s*(?:async\\s+)?(?:\\(\\s*)?(\\w+)`,
        'g',
      );
      for (const m of body.matchAll(iters)) aliasOf.set(m[1], name);
      const ofLoop = new RegExp(
        `for\\s*\\(\\s*(?:const|let|var)\\s+(\\w+)\\s+of\\s+${n}\\b`,
        'g',
      );
      for (const m of body.matchAll(ofLoop)) aliasOf.set(m[1], name);
    }
    for (const id of idents) {
      const src = aliasOf.get(id);
      if (src) return `${id} (a row of ${src}, read scoped by companyId)`;
    }
  }
  return null;
}

/** The method's own name, for policy keys and for readable output. */
function methodName(lines, start) {
  const m = lines[start].match(/([\w$]+)\s*(?:<[^>]*>)?\s*\(/);
  return m ? m[1] : '?';
}

const platformByFile = new Map(PLATFORM_SCOPE.map((p) => [p.file, p.reason]));
const reviewedByMethod = new Map(
  METHOD_SCOPE.map((p) => [`${p.file}#${p.method}`, p.reason]),
);

/**
 * Character ranges covered by `withTenant(companyId, (tx) => { ... })` and
 * `scoped(companyId, tx, (db) => { ... })` blocks.
 *
 * Inside one of these, app.company_id is set and Postgres RLS enforces the
 * tenant boundary even when the where clause omits companyId. That is a
 * stronger guarantee than an application filter, so the scanner must recognise
 * it rather than falling through to the weaker heuristics.
 *
 * WHY `scoped` COUNTS — AND WHY IT MATTERED THAT IT DIDN'T
 *
 * `scoped` is the tenant primitive for a helper that may or may not already be
 * inside a transaction: it joins the caller's `tx` when there is one and opens
 * a `withTenant` when there is not. Either way app.company_id is set, so its
 * body is in a tenant context by construction.
 *
 * Recognising only `withTenant` did not flag those operations as unsafe — it
 * skipped them. They carry an explicit `companyId` in the where clause, so the
 * `already scoped: nothing to decide` short-circuit discarded them before any
 * classification ran. The audit stayed green and the operations went
 * uncounted, which is the failure mode this file exists to prevent: not a
 * wrong answer, but no answer at all. `scoped` is the recommended pattern for
 * exactly the shared helpers this audit is most interested in, so the blind
 * spot was widening as more code adopted it.
 */
function withTenantRanges(source) {
  const ranges = [];
  const re = /\b(?:withTenant|scoped)\s*\(/g;
  let m;
  while ((m = re.exec(source)) !== null) {
    const open = source.indexOf('(', m.index);
    if (open < 0) continue;
    let depth = 0;
    let close = open;
    for (let i = open; i < source.length; i++) {
      const ch = source[i];
      if (ch === '(') depth++;
      else if (ch === ')') {
        depth--;
        if (depth === 0) {
          close = i;
          break;
        }
      }
    }
    ranges.push([m.index, close]);
  }
  return ranges;
}

/** The receiver a matched call was issued on: `db.foo.findMany` -> `db`. */
function receiverOf(callText) {
  const m = /^(?:this\.)?(\w+)\./.exec(callText);
  return m ? m[1] : '';
}

/**
 * Whether `receiver` is a transaction client HANDED TO the enclosing function,
 * rather than one that function opened itself.
 *
 * `PrismaService.withTenant` is the only thing in this codebase that produces a
 * transaction client carrying `app.company_id`. So a call made on such a
 * parameter runs inside the caller's tenant context — however indirectly it got
 * there.
 *
 * The shape this exists for is a DEFERRED WRITE: an arrow taking a transaction
 * client is pushed onto an array, and the array is drained inside
 * `withTenant(companyId, (tx) => Promise.all(chunk.map((w) => w(tx))))`. The
 * call site names no model and the enclosing callback contains no query, so a
 * scanner that only looks for calls lexically inside the withTenant block
 * reports the write as unprotected. It is not: it is the most protected write
 * in the file, running on the very client the context was opened on.
 *
 * The guards below are what keep that from being an excuse rather than a fact:
 *
 *  - `$transaction` disqualifies. It hands out a transaction client with NO
 *    app.company_id set, and there are real uses of it (auth, owner, fleet
 *    maintenance). A method that opens one could be holding either, and
 *    guessing which would be the same over-claim in the other direction.
 *  - THE RECEIVER MAY BE THE FALLBACK, NOT THE TRANSACTION.
 *    `const db = tx ?? this.prisma` is everywhere in this codebase, and it is
 *    the same trap as the helper-method form: `db` is typed a transaction
 *    client, and on one of its two branches it is nothing of the kind. It is
 *    `this.prisma`, on a connection with no app.company_id set.
 *    rail-network#rungs is exactly that shape —
 *    `tenant ? withTenant(tenant, (tx) => find(tx)) : find(this.prisma)` — and
 *    its no-tenant branch is the one the policy entry exists to describe: with
 *    no context, a tenant-owned network's escalation rungs are invisible and
 *    the caller degrades silently to the built-in Transnet ladder. Calling that
 *    branch "RLS-protected" would have erased the warning and made the report
 *    less true than the one it replaced.
 *    Two spellings: bound to it (`const db = ... : this.prisma`) or passed it
 *    (`find(this.prisma)`). A receiver that can reach the bare client is not
 *    evidence of anything, and this rule declines to judge it.
 *  - `withTenant` must actually appear in the enclosing method. A transaction
 *    client typed but never produced here has no tenant on it.
 */
function receiverIsCallerTransaction(source, receiver, methodText) {
  if (!txClientParams(source).has(receiver)) return false;
  // The three disqualifiers are shared with the coverage scanner, so the two
  // reports cannot disagree about the same call. Copying them here was how the
  // audit and the coverage number drifted apart in the first place.
  if (!callerTxIsTenantBound(receiver, methodText)) return false;
  return /(?:withTenant|scoped)\s*\(/.test(methodText);
}

/**
 * A parameter that can carry the tenant context into a method.
 *
 * `tx`, `db`, `client`, `trx` by name — this codebase writes
 * `const db = tx ?? this.prisma` often enough that the name alone is not
 * sufficient — or any parameter typed as a transaction client, whatever it is
 * called.
 */
const TX_PARAM = /\b(\w+)\s*\??\s*:\s*(?:Prisma\.)?TransactionClient\b/;
const TX_NAMES = ['tx', 'db', 'trx', 'client', 'conn'];

/** The parameter list of `name`'s declaration in this file, or null. */
function declaredParams(source, name) {
  const n = name.replace(/\$/g, '\\$');
  const re = new RegExp(
    `(?:^|\\n)(?: {2})?(?:private|public|protected|readonly|static|async|override|\\s)*${n}\\s*(?:<[^>]*>)?\\s*\\(([\\s\\S]*?)\\)`,
    'g',
  );
  const hits = [...source.matchAll(re)];
  return hits.length ? hits[hits.length - 1][1] : null;
}

function acceptsTransaction(source, name) {
  const params = declaredParams(source, name);
  if (params === null) return false;
  if (TX_PARAM.test(params)) return true;
  return TX_NAMES.some((t) => new RegExp(`\\b${t}\\b`).test(params));
}

/**
 * Names of methods that are INVOKED from inside a withTenant block, e.g.
 * `return this.prisma.withTenant(companyId, (tx) => this.ingestPointsIn(tx, ...))`.
 *
 * The whole body of such a method runs in the tenant context, but the method is
 * DEFINED elsewhere in the file, so a purely lexical range check cannot see it.
 * Without this, passing a method into withTenant — the tidiest way to reuse a
 * transaction body — reports the method's every query as unscoped.
 *
 * A method only inherits the caller's tenant context if it can RECEIVE it.
 *
 * The original rule added every method merely INVOKED from inside a withTenant
 * block, and then treated its whole body as tenant-bound. That is true for the
 * pattern it was written for —
 * `withTenant(companyId, (tx) => this.ingestPointsIn(tx, ...))` — because the
 * transaction is handed over. It is false for a helper that takes no
 * transaction at all: `this.corridors()` inside a withTenant callback does not
 * join that transaction, it goes back to `this.prisma`, which has no
 * app.company_id set. The scanner reported such a query as "inside withTenant;
 * Postgres RLS scopes it" while nothing of the kind was true, and a read of
 * every tenant's rows stayed green.
 *
 * Requiring a transaction parameter is the conservative answer: a method that
 * cannot take the transaction cannot be running inside it, whatever the call
 * site looks like.
 */
function tenantBoundMethods(source, ranges) {
  const candidates = new Set();
  for (const [a, b] of ranges) {
    const body = source.slice(a, b);
    for (const m of body.matchAll(/this\.([A-Za-z_$][\w$]*)\s*\(/g)) candidates.add(m[1]);
  }

  const names = new Set();
  for (const name of candidates) {
    if (!acceptsTransaction(source, name)) continue;
    names.add(name);
  }
  return names;
}

/**
 * Methods this script declined to judge, and why that does not make their
 * policy entries dead.
 *
 * The early exit below skips any operation outside a tenant context whose
 * where clause names `companyId` — on the assumption that the clause is doing
 * the scoping. That assumption does not hold for `companyId: null`: selecting
 * rows WITH companyId NULL is how a platform-owned row is read, and it scopes
 * nothing to a tenant. Such a method produces no finding here at all, so its
 * METHOD_SCOPE entry would look dead and get deleted — while
 * tenant-context-coverage.mjs, which does not make that assumption, still
 * reports the operation and still needs the entry to classify it.
 *
 * Recording the skip lets the dead-entry check tell the two apart, the same way
 * `filesOutsideScan` already does for whole files.
 */
const methodsNotJudged = new Set();

const allTsFiles = walk(ROOT);
const files = allTsFiles.filter((f) => /\.service\.ts$/.test(f));
// Files that exist but sit outside this script's scan set. A policy entry
// naming one of them is NOT dead: tenant-context-coverage.mjs walks every
// .ts file and may well be using it. Flagging it dead here invites deleting
// an exemption that is still doing work — which turns a legitimate
// cross-tenant sweep back into a bare operation in the other script.
const filesOutsideScan = new Set(
  allTsFiles
    .filter((f) => !files.includes(f))
    .map((f) => relative(process.cwd(), f).replace(/\\/g, '/')),
);
const findings = [];

for (const file of files) {
  const rel = relative(process.cwd(), file).replace(/\\/g, '/');
  const source = readFileSync(file, 'utf8');
  const lines = source.split('\n');
  const lineOffsets = [];
  {
    let o = 0;
    for (const l of lines) {
      lineOffsets.push(o);
      o += l.length + 1;
    }
  }
  const platformReason = platformByFile.get(rel);

  const receivers = txClientParams(source);
  const tenantRanges = withTenantRanges(source);
  const tenantBound = tenantBoundMethods(source, tenantRanges);

  for (const match of source.matchAll(callFor(receivers))) {
    const args = extractArgs(source, match.index);

    const model = match[1];
    const op = match[2];
    const line = source.slice(0, match.index).split('\n').length;
    const method = enclosingMethod(lines, lineOffsets, line, match.index);
    const name = methodName(lines, method.start);

    // Resolved after the method is known: the shorthand `{ where }` form can
    // only be understood by looking at where that variable came from.
    const where = whereClause(args, method.text);

    // RLS beats everything: inside withTenant the database enforces the boundary
    // whether or not the where clause repeats companyId. Checked BEFORE the
    // companyId early-exit so these operations are counted, not silently skipped.
    // `tenantBound` covers a method that was PASSED INTO withTenant, whose body
    // therefore runs in the tenant context although it is defined elsewhere.
    const inTenant =
      tenantRanges.some(([a, b]) => match.index >= a && match.index <= b) ||
      tenantBound.has(name);

    // A create has no `where` at all — its tenant lives in the `data` it
    // writes. `where` is undefined here, and `/companyId/.test()` would coerce
    // it to the string "undefined" and return false, so the `&&` is NOT the
    // fix for the blind spot (widening OPS was — mutation testing confirms it).
    // It keeps this rule honest about a call shape it was not written for, so
    // a future edit to the pattern cannot start matching the coercion.
    if (!inTenant && where && /companyId/.test(where)) {
      methodsNotJudged.add(`${rel}#${name}`);
      continue; // already scoped: nothing to decide
    }

    const reviewed = reviewedByMethod.get(`${rel}#${name}`);

    let cls = null;
    let detail = '';

    // The receiver, not the call site. A deferred write is passed the tenant's
    // own transaction client, so it runs in the context however far from the
    // withTenant block it was written.
    const callerTxReceiver = receiverOf(match[0]);
    const viaCallerTx = !inTenant && receiverIsCallerTransaction(source, callerTxReceiver, method.text);

    if (inTenant) {
      cls = 'rls-protected';
      detail = /companyId/.test(where)
        ? 'inside withTenant and the where clause also names companyId'
        : 'inside withTenant; Postgres RLS scopes it, so the where clause need not';
    } else if (viaCallerTx) {
      cls = 'rls-protected';
      detail = `runs on the caller's transaction client (\`${callerTxReceiver}\`); withTenant is the only source of one, and this method opens no $transaction`;
    } else if (platformReason) {
      cls = 'platform';
      detail = platformReason;
    } else if (reviewed) {
      cls = 'reviewed';
      detail = reviewed;
    } else {
      const identity = IDENTITY_FIELDS.find((f) => new RegExp(`\\b${f}\\b`).test(where));
      if (identity) {
        cls = 'identity';
        detail = `looked up by ${identity} before a tenant is known`;
      } else if (IDENTITY_FIELDS.some((f) => new RegExp(`\\b${f}\\s*:`).test(method.text))) {
        // The row was found earlier in this method by a secret (rating token,
        // device token, payment reference). Holding the secret is the
        // entitlement — there is no tenant JWT on a public rating link.
        cls = 'identity-derived';
        detail = 'row found in this method by a secret token; possession is the entitlement';
      } else {
        const guard = guardedByRead(method, where);
        if (guard) {
          cls = 'guarded-by-read';
          detail = `a scoped read names \`${guard}\` with companyId`;
        } else if (PLATFORM_MODELS.includes(model)) {
          // Checked AFTER guarded-by-read on purpose.
          //
          // "This table has no companyId" is a structural excuse, and it is
          // true — but it is the weakest of the explanations, so it must not
          // preempt a stronger one. Two rail-handshake writes on
          // railHandshakeDeviation prove tenancy through a scoped read on
          // report.companyId; classifying them as platform-model would have
          // discarded that evidence and made the report worse, not better.
          cls = 'platform-model';
          detail = `${model} has no companyId column, so there is no tenant to scope to`;
        } else if (/\bcompanyId\b/.test(stripComments(method.text))) {
          cls = 'tenant-in-method';
          detail = 'method has companyId in scope but no read ties it to this call';
        } else {
          cls = 'unscoped';
          detail = 'no companyId anywhere in the enclosing method';
        }
      }
    }

    findings.push({
      file: rel,
      line,
      method: name,
      model,
      op,
      class: cls ?? 'unscoped',
      detail,
      snippet: (lines[line - 1] || '').trim().slice(0, 110),
    });
  }
}

const byClass = (c) => findings.filter((f) => f.class === c).length;
const summary = {
  serviceFiles: files.length,
  findings: findings.length,
  rlsProtected: byClass('rls-protected'),
  platform: byClass('platform'),
  reviewed: byClass('reviewed'),
  'platform-model': byClass('platform-model'),
  identity: byClass('identity'),
  identityDerived: byClass('identity-derived'),
  guardedByRead: byClass('guarded-by-read'),
  tenantInMethod: byClass('tenant-in-method'),
  unscoped: byClass('unscoped'),
};

const usedPlatform = new Set(findings.filter((f) => f.class === 'platform').map((f) => f.file));
const usedMethods = new Set(
  findings.filter((f) => f.class === 'reviewed').map((f) => `${f.file}#${f.method}`),
);
const deadEntries = [
  ...PLATFORM_SCOPE.filter((p) => !usedPlatform.has(p.file) && !filesOutsideScan.has(p.file)).map(
    (p) => `file ${p.file}`,
  ),
  ...METHOD_SCOPE.filter(
    (p) =>
      !usedMethods.has(`${p.file}#${p.method}`) &&
      !filesOutsideScan.has(p.file) &&
      !methodsNotJudged.has(`${p.file}#${p.method}`),
  ).map((p) => `method ${p.file}#${p.method}`),
];

// Entries this script cannot see but that may still be live elsewhere. Shown
// so the two scripts stay in agreement, but never reported as removable.
const outOfScopeEntries = [
  ...PLATFORM_SCOPE.filter((p) => filesOutsideScan.has(p.file)).map((p) => `file ${p.file}`),
  ...METHOD_SCOPE.filter((p) => filesOutsideScan.has(p.file)).map(
    (p) => `method ${p.file}#${p.method}`,
  ),
];

const format = process.argv.includes('--format')
  ? process.argv[process.argv.indexOf('--format') + 1]
  : 'table';

if (format === 'json') {
  console.log(JSON.stringify({ summary, deadEntries, findings }, null, 2));
} else if (format === 'summary') {
  console.log({ ...summary, deadEntries });
} else if (!(process.argv.includes('--check') && !process.argv.includes('--format'))) {
  // --check is quiet unless a format was asked for; a gate should not dump 400
  // rows at you on success.
  console.log('Tenant-scope audit — every id-only operation, classified.\n');
  console.log('File:line'.padEnd(52) + 'Method'.padEnd(26) + 'Class');
  console.log('─'.repeat(104));
  for (const f of findings) {
    console.log(
      `${`${f.file}:${f.line}`.padEnd(52)}${`${f.method}.${f.model}.${f.op}`.padEnd(26)}${f.class}`,
    );
  }
  console.log('─'.repeat(104));
  console.log(summary);
  if (deadEntries.length) console.log('DEAD POLICY ENTRIES:', deadEntries);
  if (outOfScopeEntries.length) {
    console.log('OUTSIDE THIS SCAN (not dead — coverage walks every .ts file):', outOfScopeEntries);
  }
}

if (process.argv.includes('--check')) {
  // rls-protected passes: the database enforces the boundary, which is stronger
  // than the application filter this scanner was originally written to demand.
  const unreviewed = findings.filter((f) => f.class === 'unscoped' || f.class === 'tenant-in-method');
  const problems = [];
  if (unreviewed.length) {
    problems.push(
      `${unreviewed.length} id-only operation(s) with no explanation. Scope them to companyId, or add them to scripts/tenant-scope-policy.mjs with a reason.`,
    );
    for (const f of unreviewed) {
      console.error(`  ${f.class.toUpperCase()} ${f.file}:${f.line} ${f.method}() ${f.model}.${f.op}`);
      console.error(`      ${f.snippet}`);
    }
  }
  if (deadEntries.length) {
    problems.push(
      `${deadEntries.length} policy entr(y/ies) match nothing: ${deadEntries.join(', ')}. Remove them.`,
    );
  }
  if (problems.length) {
    console.error(`\nTenant-scope audit failed:\n - ${problems.join('\n - ')}`);
    process.exit(1);
  }
  console.log(
    `Tenant-scope audit: ${findings.length} id-only operations, all explained ` +
      `(${summary.rlsProtected} RLS-protected by withTenant, ${summary.guardedByRead} guarded by a scoped read, ${summary.platform} platform, ` +
      `${summary.reviewed} reviewed, ${summary.identity} identity lookups, ` +
      `${summary['platform-model']} on platform-wide models).`,
  );
}
