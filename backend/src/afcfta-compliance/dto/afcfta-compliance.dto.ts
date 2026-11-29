import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsEnum,
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import {
  AfcftaDocumentKind,
  AfcftaOriginRegime,
  PowerOutageSeverity,
} from '@prisma/client';

export class CreateAfcftaComplianceDto {
  @IsOptional()
  @IsEnum(AfcftaDocumentKind)
  documentKind?: AfcftaDocumentKind;

  @IsOptional()
  @IsEnum(AfcftaOriginRegime)
  originRegime?: AfcftaOriginRegime;

  @IsString()
  @Length(2, 3)
  originCountry!: string;

  @IsString()
  @Length(2, 3)
  destinationCountry!: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  corridorCode?: string;

  @IsOptional()
  @Matches(/^\d{4,10}$/, { message: 'hsCode must contain 4 to 10 digits' })
  hsCode?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  certificateRef?: string;

  @IsString()
  @MinLength(1)
  @MaxLength(2048)
  documentUrl!: string;

  @IsOptional()
  @IsBoolean()
  ruleOfOriginMet?: boolean;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100)
  valueAddedPct?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(200)
  tariffStandardPct?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(200)
  tariffPreferentialPct?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(1_000_000_000)
  estimatedDutySaving?: number;

  @IsOptional()
  @IsString()
  @Length(3, 3)
  currency?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  shipmentFileId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  tripId?: string;

  @IsOptional()
  @IsDateString()
  expiresAt?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  notes?: string;
}

export class VerifyAfcftaComplianceDto {
  @IsIn(['VERIFY', 'REJECT'])
  decision!: 'VERIFY' | 'REJECT';

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  rejectionReason?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  certificateRef?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  notes?: string;
}

export class LogPowerOutageDto {
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  siteName!: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  borderPostCode?: string;

  @IsOptional()
  @IsString()
  @Length(2, 3)
  regionCountry?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  utilityStage?: string;

  @IsOptional()
  @IsEnum(PowerOutageSeverity)
  severity?: PowerOutageSeverity;

  @IsOptional()
  @IsIn(['GENERATOR', 'SOLAR_BATTERY', 'UPS', 'MANUAL_OFFLINE', 'GRID_RESTORED'])
  backupPowerMode?: string;

  @IsOptional()
  @IsBoolean()
  offlineQueueFallback?: boolean;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(12)
  @IsString({ each: true })
  @MaxLength(40, { each: true })
  affectedSystems?: string[];

  @IsOptional()
  @IsDateString()
  startTime?: string;

  @IsOptional()
  @IsDateString()
  expectedRestoreAt?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string;
}

export class ResolvePowerOutageDto {
  @IsOptional()
  @IsIn(['MITIGATED', 'RESOLVED'])
  status?: 'MITIGATED' | 'RESOLVED';

  @IsOptional()
  @IsIn(['GENERATOR', 'SOLAR_BATTERY', 'UPS', 'MANUAL_OFFLINE', 'GRID_RESTORED'])
  backupPowerMode?: string;

  @IsOptional()
  @IsBoolean()
  offlineQueueFallback?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  mitigationNotes?: string;

  @IsOptional()
  @IsDateString()
  endTime?: string;
}
