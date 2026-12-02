/**
 * Money-bearing DTO bounds - proved by running the validator, not by reading text.
 *
 * WHY THIS FILE WAS REWRITTEN
 * ---------------------------
 * The first version of this spec parsed the DTO *source* with regular expressions
 * and asserted things about the text. That is a weaker claim than it looks, and
 * it was measured to be false in the one case that mattered:
 *
 *   `CreateSalespersonDto.defaultCommissionPct` carries an explanatory comment
 *   between its decorators and its field name. The block-splitting regex did not
 *   skip comments, so the field was never captured as a block containing
 *   `@IsNumber()` - it was invisible to the very test written to watch it.
 *
 * Mutation-tested: strip `@Max(100)` from that field and add an unrelated bounded
 * field, and both assertions in the old spec stayed green while `ratePct: 1000`
 * was once again accepted. A guard that cannot fail is not a guard.
 *
 * These tests now instantiate the real classes and ask the real decorators. They
 * cannot be fooled by formatting, comments or refactors, and they fail when a
 * `@Max` is deleted because class-validator stops rejecting.
 *
 * Measured before the fix, with the same integer-cent logic the service uses:
 *
 *   ratePct=5      base R1,000 -> commission R50        (correct)
 *   ratePct=1000   base R1,000 -> commission R10,000    (10x the invoice)
 *   taxRate=1e6    subtotal R1,000 -> total R10,000,100
 */
import { plainToInstance } from 'class-transformer';
import { validateSync, ValidationError } from 'class-validator';
import { CreateSalespersonDto, GenerateCommissionDto, UpdateSalespersonDto } from './commission.dto';
import { ApplyCreditNoteDto, CreateNoteDto, NoteItemDto, UpdateNoteDto } from './note.dto';

/** Same helper shape the maintenance spec uses: a plain body -> DTO instance. */
function instantiate<T extends object>(cls: new () => T, plain: Record<string, unknown>): T {
  return plainToInstance(cls, plain, { enableImplicitConversion: false });
}

const fields = (errors: ValidationError[]) => errors.map((e) => e.property).sort();

const commissionBody = { salespersonId: 'sp-1', periodMonth: '2026-06' };

describe('commission rate cannot exceed 100%', () => {
  it('rejects a generate override of 1000% - the reported exploit', () => {
    // R1,000 invoice at 1000% pays R10,000. That is not a rate.
    const dto = instantiate(GenerateCommissionDto, { ...commissionBody, ratePct: 1000 });
    expect(fields(validateSync(dto))).toEqual(['ratePct']);
  });

  it('rejects a rate so large it can only be an error', () => {
    const dto = instantiate(GenerateCommissionDto, { ...commissionBody, ratePct: 1e9 });
    expect(fields(validateSync(dto))).toEqual(['ratePct']);
  });

  it('accepts 100 - exactly the whole invoice, which is the ceiling', () => {
    expect(validateSync(instantiate(GenerateCommissionDto, { ...commissionBody, ratePct: 100 }))).toEqual([]);
  });

  it('accepts a normal rate', () => {
    expect(validateSync(instantiate(GenerateCommissionDto, { ...commissionBody, ratePct: 5 }))).toEqual([]);
  });

  it('rejects a negative override', () => {
    const dto = instantiate(GenerateCommissionDto, { ...commissionBody, ratePct: -1 });
    expect(fields(validateSync(dto))).toEqual(['ratePct']);
  });

  it('rejects 1000% on create, so an abusive default cannot be stored', () => {
    const dto = instantiate(CreateSalespersonDto, { name: 'Lerato Dlamini', defaultCommissionPct: 1000 });
    expect(fields(validateSync(dto))).toEqual(['defaultCommissionPct']);
  });

  it('rejects 1000% on update - the path that changes an existing salesperson', () => {
    const dto = instantiate(UpdateSalespersonDto, { defaultCommissionPct: 1000 });
    expect(fields(validateSync(dto))).toEqual(['defaultCommissionPct']);
  });

  it('still allows zero on the default fields: no rate agreed yet is a real state', () => {
    // The service rejects 0 when GENERATING (nothing to pay), but a salesperson
    // may legitimately exist before a rate is agreed. Rejecting 0 here would
    // make the salesperson uncreatable.
    const dto = instantiate(CreateSalespersonDto, { name: 'New Hire', defaultCommissionPct: 0 });
    expect(validateSync(dto)).toEqual([]);
  });

  it('still allows the field to be omitted entirely', () => {
    expect(validateSync(instantiate(CreateSalespersonDto, { name: 'New Hire' }))).toEqual([]);
  });
});

describe('credit and debit note amounts are bounded', () => {
  // `items` is a required field (`@IsArray()`), so a body without it fails for a
  // reason unrelated to the bound under test. Supplying one valid line keeps each
  // assertion pointed at the money field it names.
  const noteBody = {
    clientName: 'Acme (Pty) Ltd',
    items: [{ description: 'Re-delivery fee reversal', unitPrice: 150 }],
  };

  it('rejects taxRate 1e6 - it produced a note for 1000x the amount credited', () => {
    const dto = instantiate(CreateNoteDto, { ...noteBody, taxRate: 1e6 });
    expect(fields(validateSync(dto))).toEqual(['taxRate']);
  });

  it('rejects taxRate above 100 on update too', () => {
    const dto = instantiate(UpdateNoteDto, { taxRate: 1e6 });
    expect(fields(validateSync(dto))).toEqual(['taxRate']);
  });

  it('accepts zero VAT - zero-rated supplies are real (exports, some foodstuffs)', () => {
    expect(validateSync(instantiate(CreateNoteDto, { ...noteBody, taxRate: 0 }))).toEqual([]);
  });

  it('accepts the standard 15%', () => {
    expect(validateSync(instantiate(CreateNoteDto, { ...noteBody, taxRate: 15 }))).toEqual([]);
  });

  it('rejects a negative unitPrice - direction is the note type, not the sign', () => {
    // A negative line let a credit note CREDITING R500 be written as -500,
    // producing a negative total the apply path treats as already exhausted:
    // money owed to the customer, invisible in the ledger.
    const dto = instantiate(NoteItemDto, { description: 'Reversal', unitPrice: -500 });
    expect(fields(validateSync(dto))).toEqual(['unitPrice']);
  });

  it('rejects an unbounded unitPrice', () => {
    const dto = instantiate(NoteItemDto, { description: 'x', unitPrice: 1e12 });
    expect(fields(validateSync(dto))).toEqual(['unitPrice']);
  });

  it('rejects an unbounded quantity - it multiplies unitPrice', () => {
    const dto = instantiate(NoteItemDto, { description: 'x', quantity: 1e12, unitPrice: 150 });
    expect(fields(validateSync(dto))).toEqual(['quantity']);
  });

  it('rejects a negative applied amount', () => {
    const dto = instantiate(ApplyCreditNoteDto, { amount: -1 });
    expect(fields(validateSync(dto))).toEqual(['amount']);
  });

  it('rejects an unbounded applied amount', () => {
    const dto = instantiate(ApplyCreditNoteDto, { amount: 1e12 });
    expect(fields(validateSync(dto))).toEqual(['amount']);
  });

  it('accepts a normal applied amount', () => {
    expect(validateSync(instantiate(ApplyCreditNoteDto, { amount: 1499 }))).toEqual([]);
  });
});
