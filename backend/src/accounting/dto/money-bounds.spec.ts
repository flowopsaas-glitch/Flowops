/**
 * Money-bearing DTO bounds.
 *
 * WHY THIS FILE EXISTS
 * --------------------
 * A commission rate and a VAT rate are not ordinary numbers: they MULTIPLY a
 * money amount. `Money.percent(base, ratePct)` will faithfully compute whatever
 * it is given, which is exactly the problem — the arithmetic was correct and the
 * input was not.
 *
 * Measured before the fix, with the same integer-cent logic the service uses:
 *
 *   ratePct=5      base R1,000 -> commission R50        (correct)
 *   ratePct=1000   base R1,000 -> commission R10,000    (10x the invoice)
 *   ratePct=1e9    base R1,000 -> commission R1e10
 *   taxRate=1e6    subtotal R1,000 -> total R10,000,100
 *
 * The service only rejected a rate that was `<= 0`. Anything above 100 is not a
 * rate: a commission is a share of an invoice and VAT is a share of a subtotal.
 *
 * These assertions read the DTO source rather than instantiating the classes,
 * because there is no TypeScript build in this part of CI. They pin the exact
 * thing that was missing — a ceiling — so that deleting `@Max` fails here.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// __dirname, not import.meta: this project compiles to commonjs and the rest of
// the suite relies on the jest globals. An import.meta here would not build, and
// a spec that does not build proves nothing.
const HERE = __dirname;
const read = (rel: string) => readFileSync(join(HERE, rel), 'utf8');

const commissionDto = read('commission.dto.ts');
const noteDto = read('note.dto.ts');

/** Every `@IsNumber()` field in a DTO block must also carry a bound. */
function unboundedNumberFields(source: string): string[] {
  // Split into decorator blocks: everything from an @ApiProperty line up to the
  // property declaration (`name?: type;`).
  const blocks = source.match(/@ApiProperty[^;]*?;\n\n/g) ?? [];
  const offenders: string[] = [];
  for (const block of blocks) {
    if (!block.includes('@IsNumber()')) continue;
    if (block.includes('@Min(') && block.includes('@Max(')) continue;
    const name = block.match(/(\w+)\??:\s*number/)?.[1] ?? '(unknown)';
    offenders.push(name);
  }
  return offenders;
}

describe('commission rates are bounded', () => {
  it('every @IsNumber field in commission.dto.ts carries @Min and @Max', () => {
    expect(unboundedNumberFields(commissionDto)).toEqual([]);
  });

  it('caps the rate at 100 — a commission is a share of an invoice', () => {
    // Three fields: create-default, update-default, generate-override.
    const maxima = commissionDto.match(/@Min\(0\)\s*@Max\(100\)/g) ?? [];
    expect(maxima.length).toBe(3);
  });

  it('still allows zero on the DEFAULT fields (unset means "no rate yet")', () => {
    // The service rejects a rate of 0 when GENERATING (nothing to pay), but a
    // salesperson may legitimately exist before a rate is agreed. Rejecting 0 at
    // the DTO would make the salesperson uncreatable.
    expect(commissionDto).toMatch(/@Min\(0\) @Max\(100\)\n\s+defaultCommissionPct\?: number;/);
  });
});

describe('credit and debit note amounts are bounded', () => {
  it('every @IsNumber field in note.dto.ts carries @Min and @Max', () => {
    expect(unboundedNumberFields(noteDto)).toEqual([]);
  });

  it('caps taxRate at 100 on both create and update', () => {
    const caps = noteDto.match(/@Min\(0\) @Max\(100\)/g) ?? [];
    expect(caps.length).toBe(2);
  });

  it('keeps unitPrice non-negative — direction is credit-note vs debit-note', () => {
    // A negative line let a credit note CREDITING R500 be written as
    // unitPrice: -500, giving a negative total that the apply path then treated
    // as already exhausted: money owed to the customer, invisible in the ledger.
    expect(noteDto).toMatch(/@Min\(0\) @Max\(1_000_000_000\)\n\s+unitPrice: number;/);
  });

  it('bounds the applied amount', () => {
    expect(noteDto).toMatch(/@Min\(0\) @Max\(1_000_000_000\)\n\s+amount\?: number;/);
  });
});

describe('the arithmetic that made these dangerous is unchanged', () => {
  // Guard against someone "fixing" the bound problem by changing the maths:
  // Money.percent must stay a plain percentage of the base.
  it('Money.percent multiplies by the rate, so the ceiling is the only guard', () => {
    const money = read('../../common/money.util.ts');
    expect(money).toMatch(/percent\(base: unknown, percentToApply: unknown\): number \{/);
    expect(money).toMatch(/toCents\(base\) \* num\(percentToApply\)/);
  });
});
