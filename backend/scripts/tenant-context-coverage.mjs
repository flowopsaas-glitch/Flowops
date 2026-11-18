#!/usr/bin/env node
/**
 * Tenant-context coverage — how much of the tenant data path would actually be
 * protected if RLS Phase 2 were switched on.
 *
 * WHY THIS EXISTS
 *
 * `prisma/prisma.service.ts` has `withTenant(companyId, fn)`, which wraps work
 * in a transaction and sets `app.company_id` for its duration
 * (`set_config(..., true)` — transaction-local, so it cannot leak). While that
 * setting is present, Postgres row-level security does the isolating, and a
 * forgotten `where: { companyId }` fails closed instead of leaking.
 *
 * But the RLS migration (20261012210000_rls_tenant_isolation) ships in PHASE 1:
 *
 *   app.company_id unset + rls_strict off  -> the policy steps aside
 *   app.company_id unset + rls_strict 'on' -> rows are refused outright
 *
 * Phase 2 is a manual `ALTER DATABASE flowops SET app.rls_strict = 'on'` that
 * appears in no deploy script, no compose file and no env template. It is off.
 * So today isolation rests entirely on application code remembering to filter.
 *
 * Flipping Phase 2 on without knowing the coverage would refuse rows for every
 * call site that has no context — seeds, outbox drains, cron sweeps — and take
 * production down. So coverage has to be measured first, then grown, and only
 * then can the flag be flipped. This scanner is that measurement.
 *
 * WHAT IT MEASURES
 *
 * Every database operation on a tenant-scoped table (one with a companyId
 * column, read from schema.prisma — not hand-listed, so it cannot drift) is
 * classified as:
 *
 *   contextualised — inside a `withTenant(...)` callback: RLS is active
 *   bare           — no tenant context: the database is not isolating this row
 *   identity       — looked up by a secret BEFORE a tenant is known, so there
 *                    is no tenant to set (a share link resolved by its token).
 *                    Not bare: the isolation scanner already explains these,
 *                    and counting them bare would invite wrapping them in a
 *                    context there is no honest value to set.
 *   exempt         — the file is platform-scoped by design, recorded with a
 *                    reason in tenant-scope-policy.mjs
 *
 * A bare operation is not automatically a bug. Under Phase 1 it is the normal
 * state, and most of these calls do filter by companyId in application code —
 * that is what the tenant-scope audit already checks. What bare means is:
 * there is no SECOND line of defence. One forgotten filter here is a silent
 * cross-tenant read, with nothing underneath to catch it.
 *
 * THE RATCHET
 *
 * `bare` may never increase. That is the whole invariant. New tenant queries
 * must be written inside `withTenant`; existing ones may be migrated at whatever
 * pace you like, and each improvement is banked by re-running with
 * `--update-baseline`. The baseline is per-module so a regression names the
 * module that caused it rather than just a total.
 *
 * Usage: node scripts/tenant-context-coverage.mjs [--format table|json|summary]
 *        [--root src] [--check] [--update-baseline] [--baseline <path>]
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLATFORM_SCOPE, METHOD_SCOPE, IDENTITY_FIELDS, callerTxIsTenantBound } from './tenant-scope-policy.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const BACKEND = join(HERE, '..');
const arg = (flag, fallback) =>
  process.argv.includes(flag) ? process.argv[process.argv.indexOf(flag) + 1] : fallback;
// Overridable so tests can ratchet against a throwaway baseline.
const BASELINE_PATH = arg('--baseline', join(HERE, 'tenant-context-baseline.json'));

const ROOT = arg('--root', 'src');

// Every delegate operation that touches rows. Deliberately includes reads:
// a cross-tenant read is the leak, and count/aggregate group data too.
const OPS = [
  'findUnique', 'findUniqueOrThrow', 'findFirst', 'findFirstOrThrow', 'findMany',
  'create', 'createMany', 'createManyAndReturn',
  'update', 'updateMany', 'updateManyAndReturn', 'upsert',
  'delete', 'deleteMany',
  'count', 'aggregate', 'groupBy',
];
// `tx`/`trx` are the transaction clients handed to a withTenant callback.
//
// The `(?:\s+as\s+any\s*\))?` alternatives match the cast form
// `(this.prisma.aiEvent as any).create(...)`, which the client is written in
// wherever a model or field is absent from the generated types. Before this
// was matched, 88 delegate calls across 18 files were invisible to the audit
// -- including every aiEvent write in competitive-intelligence, which is a
// tenant table. A coverage figure that omits the calls it cannot see is worse
// than no figure, because it reports a module as done when it is not.
const CLIENT = String.raw`(?:this\.)?(?:__RECEIVERS__)(?:\s+as\s+any\s*\))?\.(\w+)(?:\s+as\s+any\s*\))?\.(?:${OPS.join('|')})\s*\(`;
const BASE_RECEIVERS = ['prisma', 'platform', 'platformPrisma', 'tx', 'trx', 'db'];

// Tables governed by `app_tenant_guard_shared` ("companyId" = app_tenant() OR
// "companyId" IS NULL). Queries against shared NULL presets legitimately work
// on `flowops_app` even with app.rls_strict = 'on' and no active tenant.
const SHARED_RLS_MODELS = new Set(['railNetwork', 'railScheduleImport', 'railScheduleRow']);

/**
 * The call matcher for one file.
 *
 * Receivers are DERIVED, not just listed. This script already treats an op
 * written through a `Prisma.TransactionClient` parameter as scoped by
 * contract -- but the receiver list was hardcoded, so a parameter named
 * anything other than prisma/tx/trx/db was never matched at all and the rule
 * could not fire. Two real call sites were invisible that way (a reference
 * check in disbursements, two in shipments): not reported bare, simply not
 * counted at all.
 *
 * Renaming a parameter to `tx` so the scanner can see it is a workaround that
 * expires the first time somebody picks a better name. Deriving the names from
 * the type annotation makes visibility a property of the code, not of a
 * convention nobody wrote down.
 */
function callFor(extraReceivers) {
  const names = [...BASE_RECEIVERS, ...extraReceivers]
    .filter((n) => /^[A-Za-z_$][\w$]*$/.test(n))
    .join('|');
  return new RegExp(CLIENT.replace('__RECEIVERS__', names), 'g');
}

const CALL = callFor([]);

// ── Tenant tables, derived from the schema ──────────────────────────────────
// Read rather than listed, so a new tenant model shows up here automatically
// instead of being quietly absent from the audit.

/** Prisma client delegate name for a model (`CargoLine` -> `cargoLine`). */
const delegate = (model) => model.charAt(0).toLowerCase() + model.slice(1);

function tenantDelegates() {
  const schema = readFileSync(join(BACKEND, 'prisma', 'schema.prisma'), 'utf8');
  const out = new Set();
  for (const m of schema.matchAll(/^model\s+(\w+)\s*\{([\s\S]*?)^\}/gm)) {
    const [, model, body] = m;
    // A real column declaration, not `companyId` appearing in a relation name
    // or an @@index. Relation fields end in a type; columns start with one.
    if (/^\s*companyId\s+\w/m.test(body)) out.add(delegate(model));
  }
  return out;
}

// ── Walking ────────────────────────────────────────────────────────────────

function walk(dir) {
  let stat;
  try {
    stat = statSync(dir);
  } catch {
    return [];
  }
  if (!stat.isDirectory()) return /\.ts$/.test(dir) && !/\.(spec|test)\.ts$/.test(dir) ? [dir] : [];
  const out = [];
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'generated') continue;
    out.push(...walk(join(dir, entry)));
  }
  return out;
}

/**
 * The character span of a tenant-context call: from its open paren to the
 * matching close. Using the call's own parens (rather than the callback's
 * braces) covers both body shapes —
 *   withTenant(id, async (tx) => { ... })   block body
 *   withTenant(id, (tx) => tx.a.update())   expression body
 * — because in both the call's closing paren comes after the callback ends.
 * Anything inside the span runs with `app.company_id` set.
 *
 * `scoped(companyId, tx, fn)` counts as well, and it matters that it does.
 * `scoped` is the tenant-scoping primitive for a helper that may or may not be
 * handed a transaction: pass a `tx` and the query joins it, omit one and
 * `withTenant` is opened. Either way app.company_id is set — that is the whole
 * point of the helper, and it is stated in its own doc comment. Counting only
 * `withTenant` therefore under-reported coverage for the code using the helper
 * as intended, and did so in a way that punished the right pattern: the
 * warehouse-management conversion showed five "bare" operations that were in
 * fact fully scoped.
 *
 * Note what this does NOT change: `scoped` reusing a caller's tx opens no new
 * transaction, so nesting `scoped` inside `withTenant` is safe and is the
 * designed usage. Only `withTenant` inside `withTenant` deadlocks, and that is
 * rls-nesting-check.mjs's job, not this file's.
 */
function callSpans(source, re) {
  const spans = [];
  for (let m = re.exec(source); m; m = re.exec(source)) {
    const open = m.index + m[0].length - 1; // m[0] ends at the call's '('
    let depth = 0;
    let close = -1;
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
    if (close > open) spans.push([open, close]);
  }
  return spans;
}

function tenantContextSpans(source) {
  return callSpans(source, /\.(?:withTenant|scoped)\s*\(/g);
}

function platformTransactionSpans(source) {
  return callSpans(source, /\b(?:this\.)?(?:platform|platformPrisma)\s*\.\s*\$transaction\s*\(/g);
}

// ── Scan ───────────────────────────────────────────────────────────────────

const tenants = tenantDelegates();
const platformByFile = new Map(PLATFORM_SCOPE.map((p) => [p.file, p.reason]));

// Method-level exemptions, which the scope audit honours but this script did
// not. Without them a scheduled sweep that deliberately reads across tenants
// (`monitorInTransitVessels` and friends) is reported here as bare while the
// audit reports it as reviewed — the same operation carries two verdicts
// depending on which script you ask, and this one can never reach 100%.
const platformByMethod = new Map(
  METHOD_SCOPE.map((p) => [`${p.file}::${p.method}`, p.reason]),
);

/**
 * Every member declaration in the file as [startChar, endChar, name].
 *
 * Used to resolve METHOD_SCOPE exemptions, which are per-method. Detection
 * mirrors tenant-scope-audit's: NestJS services indent members by two spaces,
 * which is enough to find them without parsing TypeScript. Both scripts must
 * resolve a declaration the same way or they will disagree about which
 * exemption covers which call.
 */
const CONTROL = '(?!if\\b|for\\b|while\\b|switch\\b|catch\\b|return\\b|else\\b|do\\b|function\\b)';
const MEMBER_START = new RegExp(
  `^(?!.*;\\s*$)(?: {2})(?!\\s)(?:private|public|protected|readonly|static|async|override|\\s)*${CONTROL}[\\w$]+\\s*(?:<[^>]*>)?\\s*\\(`,
);
const IS_DECLARATION = /(\{\s*$|\(\s*$)/;

function methodRanges(source) {
  const lines = source.split('\n');
  const offsets = [];
  let acc = 0;
  for (const l of lines) {
    offsets.push(acc);
    acc += l.length + 1;
  }
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (!MEMBER_START.test(lines[i]) || !IS_DECLARATION.test(lines[i])) continue;
    let end = lines.length;
    for (let j = i + 1; j < lines.length; j++) {
      if ((MEMBER_START.test(lines[j]) && IS_DECLARATION.test(lines[j])) || /^\}/.test(lines[j])) {
        end = j;
        break;
      }
    }
    const name = lines[i].match(/([\w$]+)\s*(?:<[^>]*>)?\s*\(/)?.[1];
    if (name) out.push([offsets[i], offsets[end] ?? source.length, name]);
  }
  return out;
}



/**
 * Blank out comment bodies, keeping every newline so that indices and line
 * numbers still line up with the original file.
 *
 * Why: this scanner used to count code examples written in documentation as
 * real database operations. `src/waybills/waybill-status.machine.ts` documents
 * the pattern the module exists to prevent —
 *     * `prisma.waybill.update({ data: { status }})` jumps.
 * and that line was reported as a genuine unguarded status write. Phantom
 * findings inflate the counts, waste triage, and move the ratchet when someone
 * edits a comment.
 */
function blankComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:])\/\/[^\n]*/g, (_m, lead) => lead + ' '.repeat(_m.length - lead.length));
}

const files = walk(ROOT);

const findings = [];
for (const file of files) {
  const rel = relative(process.cwd(), file).replace(/\\/g, '/');
  const source = readFileSync(file, 'utf8');
  // Match against the comment-blanked copy; report against the original, so the
  // snippet a developer sees is the real line of code.
  const scan = blankComments(source);
  const spans = tenantContextSpans(scan);
  const platformSpans = platformTransactionSpans(scan);
  const exemptReason = platformByFile.get(rel);
  // Method name for the declaration enclosing each match, so the two exemption
  // lists resolve against the same operation.
  const methodSpans = methodRanges(scan);

  // Identifiers declared as a transaction client in this file, e.g.
  //   `recordMovement(..., db: Prisma.TransactionClient)`.
  //
  // An op written through one of these is scoped by CONTRACT, not by anything
  // visible at the call site: in this codebase a Prisma.TransactionClient is
  // only ever obtained from withTenant, so the context is real even though the
  // establishing span is in the caller. Without this rule a helper that takes
  // its client as a parameter is reported bare no matter how carefully every
  // caller scopes it — which is what warehouse-management's `recordMovement`
  // looked like after all six of its callers were converted. The alternative
  // would be wrapping the body in `scoped` purely to satisfy this scanner, and
  // `scoped` with a tx supplied is a no-op: a real wrapper is not worth
  // replacing with a decorative one.
  const txClientParams = new Set();
  for (const m of scan.matchAll(/(\w+)\s*\??\s*:\s*(?:Prisma\.)?TransactionClient\b/g)) {
    txClientParams.add(m[1]);
  }

  for (const match of scan.matchAll(callFor(txClientParams))) {
    const model = match[1];
    if (!tenants.has(model)) continue; // not a tenant table: RLS does not apply
    const op = match[0].match(/\.(\w+)\s*\($/)?.[1] ?? '?';
    const line = source.slice(0, match.index).split('\n').length;
    const inSpan = spans.some(([a, b]) => match.index >= a && match.index <= b);
    const owner = methodSpans.find(([a, b]) => match.index >= a && match.index <= b);
    const ownMethodText = owner ? source.slice(owner[0], owner[1]) : '';
    const methodExemptReason = owner ? platformByMethod.get(`${rel}::${owner[2]}`) : undefined;
    // `this.prisma.x.op(` -> 'this.prisma'; `this.platform.x.op(` -> 'this.platform'; `db.x.op(` -> 'db'.
    const receiver =
      match[0].replace(/\s+as\s+any\s*\).*$/, '').match(/^((?:this\.)?[A-Za-z_$][\w$]*)/)?.[1] ??
      'this.prisma';
    const viaTxParam = txClientParams.has(receiver) && callerTxIsTenantBound(receiver, ownMethodText);
    // Computed once: it is used by both the branch below and its detail line.
    const identityLookup = identityOf(source, match.index);
    const txParamReason = viaTxParam
      ? 'through a Prisma.TransactionClient parameter: context comes from the caller, '
        + 'which can only have obtained it from withTenant'
      : '';

    let cls;
    let detail;
    if (inSpan) {
      cls = 'contextualised';
      detail = 'inside a tenant context (withTenant/scoped): app.company_id is set, RLS is active';
    } else if (viaTxParam) {
      cls = 'contextualised';
      detail = txParamReason;
    } else if (exemptReason) {
      cls = 'exempt';
      detail = exemptReason;
    } else if (methodExemptReason) {
      cls = 'exempt';
      detail = methodExemptReason;
    } else if (identityLookup) {
      // The same shape the isolation scanner calls an identity lookup: the row
      // is found by a secret the caller holds (a share token, a payment
      // reference) and there is no companyId until it returns one. Possession
      // of the secret is the entitlement.
      //
      // The two scanners have to agree here. Reporting this as bare while the
      // audit calls it explained would leave a permanent false positive — and
      // a permanent temptation to "fix" it by setting a tenant there is no
      // basis for.
      cls = 'identity';
      detail = `looked up by \`${identityLookup}\` before a tenant is known: `
        + 'there is no companyId to set until this read returns one';
    } else {
      cls = 'bare';
      detail = 'no tenant context: isolation depends on the application filter alone';
    }

    const inPlatformTx = platformSpans.some(([a, b]) => match.index >= a && match.index <= b);
    const role =
      receiver === 'this.platform' || receiver === 'this.platformPrisma' || (inPlatformTx && !inSpan)
        ? 'platform'
        : 'app';

    findings.push({
      file: rel,
      line,
      module: moduleOf(rel),
      model,
      op,
      role,
      inContext: inSpan || viaTxParam,
      class: cls,
      detail,
      snippet: (source.split('\n')[line - 1] || '').trim().slice(0, 100),
    });
  }
}

function moduleOf(rel) {
  const parts = rel.replace(/^src\//, '').split('/');
  return parts.length > 1 ? parts[0] : '(root)';
}

// ── Aggregate ──────────────────────────────────────────────────────────────

/**
 * The identity field a call is keyed on, when the call has no companyId to
 * scope to. Returns the field name, or undefined when the call is not an
 * identity lookup.
 *
 * The window is deliberately short — a few hundred characters from the call —
 * because the question is only "what is THIS query filtered by". A longer
 * window would let an unrelated `companyId` further down the method excuse the
 * read, which is exactly the mistake a scanner must not make.
 */
function identityOf(source, index) {
  const window = source.slice(index, index + 400);

  // The `where:` clause specifically — NOT the first brace pair in the call.
  // `findFirst({ select: { shareToken: true }, where: { companyId } })` has a
  // secret-looking field in its first brace pair and a tenant in its actual
  // filter; reading the first pair would call that an identity lookup and
  // excuse a query that must be scoped. Going blind is the one failure this
  // scanner must never have, so an unclearable read is answered "not
  // identity", which falls through to `bare` — visible, rather than excused.
  const at = window.search(/\bwhere\s*:/);
  if (at === -1) return undefined;
  const open = window.indexOf('{', at);
  if (open === -1) return undefined;

  let depth = 0;
  let close = -1;
  for (let i = open; i < window.length; i += 1) {
    if (window[i] === '{') depth += 1;
    else if (window[i] === '}') {
      depth -= 1;
      if (depth === 0) { close = i; break; }
    }
  }
  const clause = close === -1 ? window.slice(open) : window.slice(open, close + 1);
  if (!clause) return undefined;
  if (/\bcompanyId\b/.test(clause)) return undefined; // a tenant IS known: scope it
  // Match `f: ...` AND ES6 object-property shorthand `{ f }` / `{ a, f }`,
  // without ever matching `f` as a VALUE after `:` (e.g. `where: { id: token }`).
  return IDENTITY_FIELDS.find((f) => new RegExp(`(?:^|[{,]\\s*)${f}\\s*(?::|[,}])`).test(clause));
}

const byClass = (c) => findings.filter((f) => f.class === c).length;

/** Per-module roll-up, worst coverage first (most bare ops at the top). */
function byModule() {
  const map = new Map();
  for (const f of findings) {
    if (!map.has(f.module)) {
      map.set(f.module, { module: f.module, contextualised: 0, bare: 0, exempt: 0, total: 0 });
    }
    const row = map.get(f.module);
    row[f.class]++;
    row.total++;
  }
  const rows = [...map.values()].map((r) => ({
    ...r,
    coverage: r.total ? (r.contextualised / r.total) * 100 : 0,
  }));
  rows.sort((a, b) => b.bare - a.bare || b.total - a.total);
  return rows;
}

/** Tenant tables with the most unprotected reads — the wrapping priority. */
function riskiestTables(n = 12) {
  const map = new Map();
  for (const f of findings) {
    if (f.class !== 'bare') continue;
    map.set(f.model, (map.get(f.model) ?? 0) + 1);
  }
  return [...map.entries()]
    .map(([model, bare]) => ({ model, bare }))
    .sort((a, b) => b.bare - a.bare)
    .slice(0, n);
}

const summary = {
  tenantTables: tenants.size,
  filesScanned: files.length,
  operations: findings.length,
  contextualised: byClass('contextualised'),
  bare: byClass('bare'),
  identity: byClass('identity'),
  exempt: byClass('exempt'),
  coveragePct: findings.length ? +((byClass('contextualised') / findings.length) * 100).toFixed(1) : 0,
};

/** Bare ops per module — the ratchet's unit. Only `bare` is banked. */
function bareByModule() {
  const map = {};
  for (const f of findings) if (f.class === 'bare') map[f.module] = (map[f.module] ?? 0) + 1;
  return map;
}

// ── Baseline ───────────────────────────────────────────────────────────────

function readBaseline() {
  try {
    return JSON.parse(readFileSync(BASELINE_PATH, 'utf8'));
  } catch {
    return null;
  }
}

// ── Output ─────────────────────────────────────────────────────────────────

const format = arg('--format', 'table');
const checking = process.argv.includes('--check');

if (format === 'json') {
  console.log(
    JSON.stringify(
      { summary, modules: byModule(), riskiestTables: riskiestTables(), findings },
      null,
      2,
    ),
  );
} else if (format === 'summary') {
  console.log({ ...summary, modules: byModule() });
} else if (!checking) {
  const rows = byModule();
  console.log('Tenant-context coverage — RLS Phase 2 readiness\n');
  console.log(
    'Module'.padEnd(24) +
      'Ops'.padStart(6) +
      'Context'.padStart(9) +
      'Bare'.padStart(7) +
      'Exempt'.padStart(8) +
      'Coverage'.padStart(10),
  );
  console.log('─'.repeat(64));
  for (const r of rows) {
    console.log(
      r.module.padEnd(24) +
        String(r.total).padStart(6) +
        String(r.contextualised).padStart(9) +
        String(r.bare).padStart(7) +
        String(r.exempt).padStart(8) +
        `${r.coverage.toFixed(1)}%`.padStart(10),
    );
  }
  console.log('─'.repeat(64));
  console.log(
    'TOTAL'.padEnd(24) +
      String(summary.operations).padStart(6) +
      String(summary.contextualised).padStart(9) +
      String(summary.bare).padStart(7) +
      String(summary.exempt).padStart(8) +
      `${summary.coveragePct}%`.padStart(10),
  );

  const risky = riskiestTables();
  if (risky.length) {
    console.log('\nWrapping priority — tenant tables with the most unprotected operations:');
    for (const r of risky) console.log(`  ${r.bare.toString().padStart(4)}  ${r.model}`);
  }

  console.log(
    `\n${summary.tenantTables} tenant tables, ${summary.filesScanned} files, ` +
      `${summary.operations} operations. ` +
      `${summary.contextualised} would be protected by RLS today; ${summary.bare} would not.`,
  );
  console.log(
    'Phase 2 (app.rls_strict = on) is OFF. Until coverage is high, isolation rests on\n' +
      'application filters alone — see tenant-scope-audit for that layer.',
  );
}

// ── Gate ───────────────────────────────────────────────────────────────────

if (process.argv.includes('--update-baseline')) {
  const baseline = {
    _why:
      'Bare tenant operations per module, at the time this was recorded. ' +
      'The invariant enforced by --check is that the TOTAL may never rise. ' +
      'Re-record only when coverage has genuinely improved, and say how in the commit.',
    recorded: new Date().toISOString().slice(0, 10),
    total: summary.bare,
    byModule: bareByModule(),
  };
  writeFileSync(BASELINE_PATH, `${JSON.stringify(baseline, null, 2)}\n`);
  console.log(`Baseline recorded: ${summary.bare} bare operations across ${files.length} files.`);
}

if (checking) {
  const baseline = readBaseline();
  if (!baseline) {
    console.error(
      'No baseline at scripts/tenant-context-baseline.json.\n' +
        'Run: node scripts/tenant-context-coverage.mjs --update-baseline',
    );
    process.exit(1);
  }

  const current = bareByModule();
  const regressions = [];
  const appeared = [];
  for (const [mod, count] of Object.entries(current)) {
    const known = Object.prototype.hasOwnProperty.call(baseline.byModule ?? {}, mod);
    const was = baseline.byModule?.[mod] ?? 0;
    if (count > was) {
      (known ? regressions : appeared).push(`  ${mod}: ${was} -> ${count} (+${count - was})`);
    }
  }

  const problems = [];

  // PER-MODULE regressions fail on their own, whether or not the total moved.
  //
  // The old rule only failed when the TOTAL rose above the baseline. Because the
  // baseline is a historical high-water mark and coverage has improved since it
  // was recorded, that left a gap — 19 operations at the time this was fixed —
  // in which a new unscoped tenant query was completely invisible. Worse, the gap
  // grew with every improvement: converting a service to withTenant silently
  // banked headroom for future regressions. The ratchet ran backwards.
  //
  // Per-module comparison has no such slack: any module that gets worse fails,
  // immediately, even while another module is getting better.
  if (regressions.length) problems.push(`regressed modules:\n${regressions.join('\n')}`);
  if (appeared.length) problems.push(`new modules (no baseline entry):\n${appeared.join('\n')}`);

  if (summary.bare > baseline.total) {
    problems.push(
      `bare tenant operations rose from ${baseline.total} (recorded ${baseline.recorded}) ` +
        `to ${summary.bare}. New tenant queries must run inside prisma.withTenant(). ` +
        'If coverage genuinely improved, re-record with --update-baseline.',
    );
  }

  // Phase 2 role-split invariants:
  // 1. No non-contextualised (exempt/identity) operation on a strict-RLS model
  //    may still use the app role (`this.prisma`): under flowops_app with
  //    app.rls_strict = 'on', it fails closed. It must use PlatformPrismaService.
  // 2. No operation inside a withTenant/scoped span may use `this.platform`,
  //    which would defeat RLS inside a tenant-scoped transaction.
  const appRoleWithoutContext = findings.filter(
    (x) => (x.class === 'exempt' || x.class === 'identity') && x.role === 'app' && !SHARED_RLS_MODELS.has(x.model),
  );
  if (appRoleWithoutContext.length) {
    problems.push(
      `${appRoleWithoutContext.length} pre-tenant/platform operation(s) still use PrismaService instead of PlatformPrismaService:\n` +
        appRoleWithoutContext
          .map((x) => `  ${x.file}:${x.line} ${x.model}.${x.op} (${x.class})`)
          .join('\n'),
    );
  }

  const platformInTenantContext = findings.filter((x) => x.role === 'platform' && x.inContext);
  if (platformInTenantContext.length) {
    problems.push(
      `${platformInTenantContext.length} operation(s) use PlatformPrismaService inside a withTenant/scoped context:\n` +
        platformInTenantContext
          .map((x) => `  ${x.file}:${x.line} ${x.model}.${x.op}`)
          .join('\n'),
    );
  }

  if (problems.length) {
    // Only the modules that actually moved. Dumping all ~1,300 would be a
    // wall nobody reads; what the author needs is the delta they just caused.
    const toBlame = new Set(
      [...regressions, ...appeared].map((l) => l.trim().split(':')[0]),
    );
    console.error('\nBare operations introduced by this change:');
    for (const f of findings.filter((x) => x.class === 'bare' && toBlame.has(x.module))) {
      console.error(`  ${f.file}:${f.line}  ${f.model}.${f.op}`);
      console.error(`      ${f.snippet}`);
    }
  }

  if (problems.length) {
    console.error(`\nTenant-context coverage check failed:\n - ${problems.join('\n - ')}`);
    process.exit(1);
  }

  console.log(
    `Tenant-context coverage: ${summary.operations} tenant operations, ` +
      `${summary.contextualised} contextualised (${summary.coveragePct}%), ` +
      `${summary.bare} bare (baseline ${baseline.total}, recorded ${baseline.recorded}), ` +
      `${summary.exempt} exempt.`,
  );
}
