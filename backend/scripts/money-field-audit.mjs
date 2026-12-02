#!/usr/bin/env node
/**
 * Ratchet for unbounded money fields in DTOs — FlowOps™
 *
 * WHY THIS EXISTS
 * ---------------
 * A money amount that multiplies something, or is summed into a report, is not
 * an ordinary number. Bound it and the arithmetic is fine; leave it open and the
 * arithmetic faithfully computes an absurdity. That was measured, not theorised:
 *
 *   commission ratePct: 1000   on a R1,000 invoice -> R10,000 paid out
 *   note taxRate: 1e6          on R1,000 subtotal  -> a R10,000,100 note
 *   returns refundAmount: -1000 -> reduces openRefundExposure, hiding money owed
 *
 * The fix in every case is a `@Min`/`@Max` at the DTO boundary. This scan is the
 * thing that notices when a new money field arrives without one.
 *
 * WHAT IT LOOKS FOR
 * -----------------
 * An `@IsNumber`-decorated field whose NAME reads as money, in a `*.dto.ts`
 * file, without both `@Min` and `@Max`.
 *
 * WHY THE NAME, AND WHAT THAT COSTS
 * ---------------------------------
 * A type cannot tell you that `liabilityCap` is money and `vehicleCapacity` is
 * not — both are numbers, both are caps. The field name is the only signal a
 * DTO gives. That makes this a TRIPWIRE, NOT A PROOF, and the misses are on
 * record so nobody mistakes a green run for an audit:
 *
 *   quotationAmount, dutyEstimated, dutyActual
 *       invisible for months because the predicate tested a literal
 *       `@IsNumber()` and those fields carry `@IsNumber({ maxDecimalPlaces })`.
 *       Fixed: the predicate now matches the argument form.
 *
 *   liabilityCap
 *       'cap' was not in MONEY_NAME, so an operator-set money cap read as an
 *       ordinary number. Added, along with liability|deposit|levy|surcharge|
 *       tariff|discount|margin|budget|exposure|indemnity.
 *
 * The next gap will be a name no list anticipates, or a shape this cannot parse
 * (a nested DTO, an array of numbers, money carried as a string). Those are
 * genuinely out of reach here and need a human reading the diff.
 *
 * WIDENING HAS A PRICE
 * --------------------
 * Every term added to MONEY_NAME brings false positives. `cap` immediately
 * caught `vehicleCapacity`, which the schema documents as 'kg or volume
 * constraint'. The answer is not to drop the term — it is to exempt the field
 * by name WITH A REASON, so the exception is a decision someone can argue with.
 * An exemption that stops matching fails the run.
 *
 * USAGE
 *   node scripts/money-field-audit.mjs              # report
 *   node scripts/money-field-audit.mjs --check      # CI: fail on regressions
 *   node scripts/money-field-audit.mjs --format json
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');      // backend/
const SRC = join(ROOT, 'src');

/**
 * Names that carry money or a percentage. Deliberately matched on the field
 * name: this is a lint, not a type system, and a name is the only signal a DTO
 * gives us. See "WHY THE NAME, AND WHAT THAT COSTS" above before extending it.
 */
export const MONEY_NAME =
  /(amount|price|total|rate|pct|percent|cost|salary|balance|due|commission|duty|vat|fee|charge|refund|credit|debit|expenditure|sacrifice|contribution|value|revenue|payout|settlement|liability|cap|deposit|levy|surcharge|tariff|discount|margin|budget|exposure|indemnity)/i;

/**
 * Excluded: right for a bound to be absent, or bounded elsewhere.
 *
 * Key is `<path below src/>:<field>`, e.g.
 * `smart-routing/dto/smart-routing.dto.ts:vehicleCapacity`.
 */
export const DEFAULT_ALLOW = {
  'smart-routing/dto/smart-routing.dto.ts:vehicleCapacity':
    "schema: 'kg or volume constraint' — a physical capacity has no rands ceiling this lint could know",
};

function dtoFiles(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'dist') continue;
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) dtoFiles(p, out);
    else if (entry.endsWith('.dto.ts')) out.push(p);
  }
  return out;
}

/**
 * Each property declaration with whatever decorators precede it.
 *
 * `@IsNumber({ maxDecimalPlaces: 2 })` must match too — an earlier version only
 * matched `@IsNumber()`, and silently skipped every field using the argument
 * form. That is how three fields stayed unbounded through a review that was
 * specifically looking for them.
 */
const FIELD = /((?:@[A-Za-z]+\((?:[^()]|\([^()]*\))*\)\s*)*)\n?\s*(\w+)\??:\s*number\b/g;

export function findMoneyFields(source, relPath, allow = DEFAULT_ALLOW) {
  const out = [];
  const exempted = [];
  let m;
  FIELD.lastIndex = 0;
  while ((m = FIELD.exec(source))) {
    const decs = m[1];
    const field = m[2];
    if (!/@IsNumber\s*\(/.test(decs)) continue;
    if (!MONEY_NAME.test(field)) continue;
    const hasMin = decs.includes('@Min(');
    const hasMax = decs.includes('@Max(');
    if (hasMin && hasMax) continue;
    // An exemption only counts as used if the field would otherwise have been
    // reported. Recording it after the `continue` is how a first version
    // reported every live exemption as stale.
    if (allow[`${relPath}:${field}`]) {
      exempted.push(`${relPath}:${field}`);
      continue;
    }
    out.push({ file: relPath, field, hasMin, hasMax });
  }
  return { offenders: out, exempted };
}

export function scan({ src = SRC, allow = DEFAULT_ALLOW } = {}) {
  const files = dtoFiles(src);
  const offenders = [];
  const used = new Set();
  for (const file of files) {
    // Relative to SRC, so keys are stable regardless of where the repo is
    // checked out and agree with the convention in dto-money-bounds.spec.ts.
    const rel = relative(SRC, file).split('\\').join('/');
    const r = findMoneyFields(readFileSync(file, 'utf8'), rel, allow);
    offenders.push(...r.offenders);
    r.exempted.forEach((k) => used.add(k));
  }
  const stale = Object.keys(allow).filter((k) => !used.has(k));
  return { scanned: files.length, offenders, stale, allow };
}

// ── CLI ────────────────────────────────────────────────────────────────────
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const args = process.argv.slice(2);
  const check = args.includes('--check');
  const formatIdx = args.indexOf('--format');
  const format = formatIdx === -1 ? 'text' : args[formatIdx + 1];
  if (format !== 'text' && format !== 'json') {
    console.error(`money-field-audit: --format must be text or json (got ${format ?? 'nothing'})`);
    process.exit(2);
  }
  const asJson = format === 'json';
  const { scanned, offenders, stale } = scan();
  // One verdict, used by both output formats. A first version returned 1 for
  // stale exemptions in the text path but 0 in the JSON path, so the same tree
  // passed or failed depending on how it was asked.
  const failing = offenders.length > 0 || stale.length > 0;

  if (asJson) {
    console.log(JSON.stringify({ scanned, offenders, stale, failing }, null, 2));
    process.exit(check && failing ? 1 : 0);
  }

  if (!offenders.length) {
    console.log(
      `money-field-audit: ${scanned} DTO files, every money-named @IsNumber field has @Min and @Max.`,
    );
  } else {
    console.error(
      `\nmoney-field-audit: ${offenders.length} money-named field(s) without a full bound (${scanned} DTO files):\n`,
    );
    for (const o of offenders) {
      const missing = [!o.hasMin && '@Min', !o.hasMax && '@Max'].filter(Boolean).join(' and ');
      console.error(`  ${o.file}  ${o.field}   missing ${missing}`);
    }
    console.error('\n  Bound it, or exempt it in DEFAULT_ALLOW with a reason.\n');
  }

  if (stale.length) {
    console.error(`\nmoney-field-audit: ${stale.length} stale exemption(s) matching nothing:`);
    for (const s of stale) console.error(`  ${s}`);
    console.error('\n  Remove them, or the allowlist becomes a junk drawer.\n');
  }

  process.exit(check && failing ? 1 : 0);
}
