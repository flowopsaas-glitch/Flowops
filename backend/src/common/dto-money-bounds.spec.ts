/**
 * No money amount is unbounded, and no refund can be negative.
 *
 * WHY THIS FILE EXISTS
 * --------------------
 * A sweep of every `*.dto.ts` in this codebase found money-bearing numbers that
 * carried `@IsNumber()` and nothing else. Three of them were materially wrong:
 *
 *   commission `ratePct`   — unbounded above. `ratePct: 1000` paid a commission
 *                            of 10x the invoice; the service only rejected <= 0.
 *   note `taxRate`         — unbounded above. `taxRate: 1e6` produced a credit
 *                            note for a thousand times the amount credited.
 *   return `refundAmount`  — unbounded BELOW. `resolve` writes it straight
 *                            through, and the dashboard's `openRefundExposure`
 *                            is a SUM over it, so one negative refund HIDES
 *                            money the customer is owed.
 *
 * The arithmetic was never at fault: `Money.percent` faithfully computes what it
 * is given. The input was unconstrained, which is a validation problem and so
 * belongs at the DTO boundary.
 *
 * THE SHAPE OF THE GUARD
 * ----------------------
 * Not "every number needs a bound" — latitude, weight and token counts do not
 * need one and a rule that cannot be satisfied gets ignored. This pins the
 * fields whose NAME says it is money or a percentage, which is a small,
 * defensible set, and it fails when a NEW one appears unbounded.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const SRC = join(__dirname, '..', '..');

/**
 * Names that carry money or a percentage. Deliberately matched on the field
 * name: this is a lint, not a type system, and a name is the only signal a DTO
 * gives us.
 *
 * ITS LIMITS, STATED PLAINLY. This is a tripwire, not a proof. Four fields have
 * already slipped past it or its sibling checks and been found by review:
 *
 *   quotationAmount, dutyEstimated, dutyActual   @IsNumber({...}) - the predicate
 *                                                tested a literal `@IsNumber()`
 *                                                and never matched the argument
 *                                                form. Fixed.
 *   liabilityCap                                 'cap' was not in this list, so
 *                                                an operator-set money cap read
 *                                                as an ordinary number. Added.
 *
 * Widened after that finding. Expect the next gap to be a field named something
 * no list would guess, or a nested/array DTO shape - this regex only inspects
 * flat `name?: number` declarations in *.dto.ts. Do not treat a green run as
 * evidence that every money field is bounded; treat it as evidence that the
 * fields we know how to name are.
 */
const MONEY_NAME =
  /(amount|price|total|rate|pct|percent|cost|salary|balance|due|commission|duty|vat|fee|charge|refund|credit|debit|expenditure|sacrifice|contribution|value|revenue|payout|settlement|liability|cap|deposit|levy|surcharge|tariff|discount|margin|budget|exposure|indemnity)/i;

/** Excluded: right for a bound to be absent, or bounded elsewhere. */
const ALLOW = new Set([
  // 'capacity' earns its place in MONEY_NAME only because real money fields are
  // called things like `liabilityCap` and `payoutCap`. These are physical
  // constraints, not money, and a physical capacity has no sane rands ceiling:
  // it would have to be a maximum payload, which this lint cannot know.
  //
  // Listed explicitly, and requiring a reason, so that adding one is a decision
  // rather than an accident - the same rule the file states for percentages.
  // Key is `<path below SRC>:<field>`. SRC is backend/src/common/../.. = backend,
  // so the emitted path starts `src/src/` — ugly, but it is what the scan
  // produces, and the key must match it exactly or the entry silently never fires.
  'src/src/smart-routing/dto/smart-routing.dto.ts:vehicleCapacity', // schema: 'kg or volume constraint'
]);

function allDtoFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'dist') continue;
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) allDtoFiles(p, out);
    else if (entry.endsWith('.dto.ts')) out.push(p);
  }
  return out;
}

interface Offender {
  file: string;
  field: string;
  hasMin: boolean;
  hasMax: boolean;
}

/** Every `@IsNumber()`-decorated field whose name reads as money. */
export function moneyFieldsWithoutBounds(dir: string): Offender[] {
  const offenders: Offender[] = [];
  for (const file of allDtoFiles(dir)) {
    const source = readFileSync(file, 'utf8');
    // Each property declaration with whatever decorators precede it.
    const re = /((?:@[A-Za-z]+\((?:[^()]|\([^()]*\))*\)\s*)*)\n?\s*(\w+)\??:\s*number\b/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(source))) {
      const decs = m[1];
      const field = m[2];
      // `@IsNumber({...})` is common (maxDecimalPlaces etc.) and must not slip
      // past this test: the empty-parens literal does not match the argument form.
      if (!/@IsNumber\s*\(/.test(decs)) continue;
      if (!MONEY_NAME.test(field)) continue;
      // Relative, not absolute: the ALLOW key used to be built from `file`, which
      // is the absolute path, so every entry would have had to embed this
      // machine's checkout directory to match. It could never be non-empty -
      // which is why it shipped as an empty Set and looked like "no exceptions".
      const rel = file.replace(SRC, 'src');
      if (ALLOW.has(`${rel}:${field}`)) continue;
      const hasMin = decs.includes('@Min(');
      const hasMax = decs.includes('@Max(');
      if (hasMin && hasMax) continue;
      offenders.push({ file: rel, field, hasMin, hasMax });
    }
  }
  return offenders;
}

describe('money and percentage fields are bounded', () => {
  it('no money-named @IsNumber field is missing a ceiling', () => {
    const offenders = moneyFieldsWithoutBounds(SRC).filter((o) => !o.hasMax);
    // A commission or VAT rate that multiplies a base, or a cash amount, with no
    // ceiling is how `ratePct: 1e9` becomes a real payout.
    expect(offenders.map((o) => `${o.file}: ${o.field}`)).toEqual([]);
  });

  it('no money-named @IsNumber field is missing a floor', () => {
    const offenders = moneyFieldsWithoutBounds(SRC).filter((o) => !o.hasMin);
    // A refund or credit amount that can go negative silently subtracts from the
    // totals the operator relies on.
    expect(offenders.map((o) => `${o.file}: ${o.field}`)).toEqual([]);
  });

  it('the scan actually found files (a guard that matches nothing proves nothing)', () => {
    expect(allDtoFiles(SRC).length).toBeGreaterThan(20);
  });

  it('the detector fires on a known-bad field shape', () => {
    // Self-test: if the regex rots, this fails rather than silently reporting no
    // offenders — the failure mode that makes a lint worthless.
    const src = '@ApiProperty()\n  @IsOptional() @IsNumber()\n  refundAmount?: number;';
    const re = /((?:@[A-Za-z]+\((?:[^()]|\([^()]*\))*\)\s*)*)\n?\s*(\w+)\??:\s*number\b/g;
    const m = re.exec(src);
    expect(m?.[1].includes('@IsNumber()')).toBe(true);
    expect(MONEY_NAME.test(m?.[2] ?? '')).toBe(true);
  });
});
