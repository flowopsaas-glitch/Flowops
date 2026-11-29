import {
  IsArray, IsEmail, IsNumber, IsOptional, IsString, Max, Min, ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class NoteItemDto {
  @ApiProperty({ example: 'Re-delivery fee reversal' })
  @IsString()
  description: string;

  @ApiPropertyOptional({ example: 1 })
  @IsOptional() @IsNumber() @Min(1)
  // Ceiling as well: quantity multiplies unitPrice, so an unbounded quantity is
  // the same exposure as an unbounded price — one line for 1e12 units.
  @Max(1_000_000)
  quantity?: number;

  @ApiProperty({ example: 150 })
  @IsNumber()
  // Non-negative: direction is expressed by credit-note vs debit-note, not by a
  // sign. A negative line let a credit note that CREDITS R500 be written with
  // unitPrice: -500, producing a negative total that the apply path then treats
  // as already exhausted — money owed to the customer, invisible.
  @Min(0) @Max(1_000_000_000)
  unitPrice: number;
}

/** Shared shape for creating a credit OR debit note. */
export class CreateNoteDto {
  @ApiProperty({ example: 'Acme (Pty) Ltd' })
  @IsString()
  clientName: string;

  @ApiPropertyOptional({ example: 'accounts@acme.co.za' })
  @IsOptional() @IsEmail()
  clientEmail?: string;

  @ApiPropertyOptional({ description: 'Invoice this note adjusts' })
  @IsOptional() @IsString()
  invoiceId?: string;

  @ApiPropertyOptional({ example: 'Goods returned damaged' })
  @IsOptional() @IsString()
  reason?: string;

  @ApiPropertyOptional({
    description: 'VAT rate percent applied to the subtotal (default 15)',
    example: 15,
  })
  @IsOptional() @IsNumber()
  // Bounded: this multiplies the subtotal. Unbounded, taxRate: 1e6 produced a
  // note for 1000x the amount being credited. 0 is legal (zero-rated supply;
  // exports and some foodstuffs), negative and >100 are not.
  @Min(0) @Max(100)
  taxRate?: number;

  @ApiProperty({ type: [NoteItemDto] })
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => NoteItemDto)
  items: NoteItemDto[];
}

export class UpdateNoteDto {
  @ApiPropertyOptional()
  @IsOptional() @IsString()
  clientName?: string;

  @ApiPropertyOptional()
  @IsOptional() @IsEmail()
  clientEmail?: string;

  @ApiPropertyOptional()
  @IsOptional() @IsString()
  invoiceId?: string;

  @ApiPropertyOptional()
  @IsOptional() @IsString()
  reason?: string;

  @ApiPropertyOptional()
  @IsOptional() @IsNumber()
  @Min(0) @Max(100)
  taxRate?: number;

  @ApiPropertyOptional({ type: [NoteItemDto] })
  @IsOptional() @IsArray()
  @ValidateNested({ each: true })
  @Type(() => NoteItemDto)
  items?: NoteItemDto[];
}

export class ApplyCreditNoteDto {
  @ApiPropertyOptional({ description: 'Invoice to offset the credit against' })
  @IsOptional() @IsString()
  invoiceId?: string;

  @ApiPropertyOptional({ description: 'Amount to apply (defaults to remaining balance)' })
  @IsOptional() @IsNumber()
  @Min(0) @Max(1_000_000_000)
  amount?: number;
}
