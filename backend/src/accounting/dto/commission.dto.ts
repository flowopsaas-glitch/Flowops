import { IsBoolean, IsNumber, IsOptional, IsString, Matches, Max, Min } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class CreateSalespersonDto {
  @ApiProperty({ example: 'Lerato Dlamini' })
  @IsString()
  name: string;

  @ApiPropertyOptional({ example: 'lerato@yourco.za' })
  @IsOptional() @IsString()
  email?: string;

  @ApiPropertyOptional({ example: 5, description: 'Default commission rate (%)' })
  @IsOptional() @IsNumber()
  // Bounded because this number MULTIPLIES a money amount. It was unbounded, and
  // the service only rejected <= 0 — so ratePct: 1000 paid out ten times the
  // invoice value, and the response reported it as a normal commission. 100 is
  // the ceiling because a commission is a share of the invoice; anything above
  // it is not a rate, it is a typo or an abuse.
  @Min(0) @Max(100)
  defaultCommissionPct?: number;
}

export class UpdateSalespersonDto {
  @ApiPropertyOptional()
  @IsOptional() @IsString()
  name?: string;

  @ApiPropertyOptional()
  @IsOptional() @IsString()
  email?: string;

  @ApiPropertyOptional()
  @IsOptional() @IsNumber()
  @Min(0) @Max(100)
  defaultCommissionPct?: number;

  @ApiPropertyOptional()
  @IsOptional() @IsBoolean()
  isActive?: boolean;
}

export class GenerateCommissionDto {
  @ApiProperty({ description: 'Salesperson to attribute commission to' })
  @IsString()
  salespersonId: string;

  @ApiProperty({ example: '2026-06', description: 'Period (YYYY-MM) — uses invoices PAID in this month' })
  @Matches(/^\d{4}-\d{2}$/, { message: 'periodMonth must be in YYYY-MM format' })
  periodMonth: string;

  @ApiPropertyOptional({ description: 'Override commission rate (%). Defaults to the salesperson rate.' })
  @IsOptional() @IsNumber()
  @Min(0) @Max(100)
  ratePct?: number;

  @ApiPropertyOptional({
    description: "Commission base: 'subtotal' (ex-VAT, default) or 'total' (incl VAT)",
    example: 'subtotal',
  })
  @IsOptional() @IsString()
  basis?: 'subtotal' | 'total';

  @ApiPropertyOptional({ description: 'Restrict to these invoice ids (otherwise all paid in the month)' })
  @IsOptional()
  invoiceIds?: string[];
}
