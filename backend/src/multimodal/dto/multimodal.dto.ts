import {
  FuelIndexProvenance,
  FxRateProvenance,
  IntermodalLegMode,
  ModalSwitchTargetKind,
  PropulsionFuelSource,
  StandbySlotStatus,
  SwitchTriggerKind,
} from '@prisma/client';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEnum,
  IsInt,
  IsISO8601,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

export class CreateWaterwayTerminalDto {
  @IsString()
  @MinLength(2)
  @MaxLength(32)
  code!: string;

  @IsString()
  @MinLength(2)
  @MaxLength(120)
  name!: string;

  @IsString()
  @MinLength(2)
  @MaxLength(120)
  waterwayName!: string;

  @IsOptional()
  @IsString()
  @MaxLength(4)
  country?: string;

  @IsNumber()
  @Min(0.4)
  @Max(25)
  maxDraftMeters!: number;

  @IsOptional()
  @IsNumber()
  @Min(0.1)
  @Max(40)
  currentWaterDepthMeters?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1440)
  lockDelayMinutes?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(50000)
  berthCapacityTeu?: number;

  @IsOptional()
  @IsNumber()
  @Min(1)
  @Max(2000)
  craneCapacityTonnes?: number;

  @IsOptional()
  @IsBoolean()
  railConnected?: boolean;

  @IsOptional()
  @IsBoolean()
  roadGateAvailable?: boolean;

  @IsOptional()
  @IsBoolean()
  electrifiedShorePower?: boolean;
}

export class UpdateWaterwayDepthDto {
  @IsNumber()
  @Min(0.1)
  @Max(40)
  currentWaterDepthMeters!: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1440)
  lockDelayMinutes?: number;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class RecordFuelIndexDto {
  @IsOptional()
  @IsString()
  @MaxLength(64)
  corridorCode?: string;

  @IsEnum(PropulsionFuelSource)
  fuelType!: PropulsionFuelSource;

  @IsNumber()
  @Min(0.01)
  @Max(10000)
  unitPrice!: number;

  @IsOptional()
  @IsNumber()
  @Min(0.01)
  @Max(10000)
  baselineUnitPrice?: number;

  @IsOptional()
  @IsString()
  @MaxLength(8)
  currency?: string;

  @IsOptional()
  @IsString()
  @MaxLength(16)
  unitLabel?: string;

  @IsOptional()
  @IsEnum(FuelIndexProvenance)
  provenance?: FuelIndexProvenance;

  @IsString()
  @MinLength(2)
  @MaxLength(140)
  sourceLabel!: string;

  @IsOptional()
  @IsISO8601()
  effectiveAt?: string;
}

export class CreateStandbySlotDto {
  @IsString()
  @MinLength(2)
  @MaxLength(40)
  code!: string;

  @IsString()
  @MinLength(2)
  @MaxLength(140)
  corridorName!: string;

  @IsString()
  @MinLength(2)
  @MaxLength(120)
  originHub!: string;

  @IsString()
  @MinLength(2)
  @MaxLength(120)
  destinationHub!: string;

  @IsEnum(IntermodalLegMode)
  fromMode!: IntermodalLegMode;

  @IsEnum(IntermodalLegMode)
  toMode!: IntermodalLegMode;

  @IsEnum(PropulsionFuelSource)
  propulsion!: PropulsionFuelSource;

  @IsString()
  @MinLength(2)
  @MaxLength(120)
  terminalName!: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  waterwayTerminalId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  railCorridorCode?: string;

  @IsString()
  @MinLength(2)
  @MaxLength(120)
  carrierName!: string;

  @IsString()
  @MinLength(2)
  @MaxLength(120)
  serviceFrequency!: string;

  @IsInt()
  @Min(1)
  @Max(5000)
  capacityTeu!: number;

  @IsOptional()
  @IsNumber()
  @Min(1)
  @Max(1000000)
  maxWeightKg?: number;

  @IsOptional()
  @IsNumber()
  @Min(0.4)
  @Max(25)
  requiredDraftMeters?: number;

  @IsOptional()
  @IsBoolean()
  allowsDangerousGoods?: boolean;

  @IsNumber()
  @Min(1)
  @Max(10000000)
  baseFreightRate!: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(1000000)
  modalTransferFee?: number;

  @IsNumber()
  @Min(0)
  @Max(1)
  fuelComponentRatio!: number;

  @IsNumber()
  @Min(0)
  @Max(2000)
  co2GramsPerTonneKm!: number;

  @IsOptional()
  @IsNumber()
  @Min(0.25)
  @Max(168)
  handoffLeadHours?: number;

  @IsOptional()
  @IsNumber()
  @Min(0.25)
  @Max(72)
  cutoffLeadHours?: number;

  @IsISO8601()
  nextWindowStart!: string;

  @IsISO8601()
  nextWindowEnd!: string;

  @IsOptional()
  @IsNumber()
  @Min(1)
  @Max(500)
  autoSwitchThresholdPct?: number;

  @IsOptional()
  @IsString()
  @MaxLength(8)
  currency?: string;
}

export class UpdateStandbySlotStatusDto {
  @IsEnum(StandbySlotStatus)
  status!: StandbySlotStatus;
}

export class SimulateModalSwitchDto {
  @IsEnum(ModalSwitchTargetKind)
  targetKind!: ModalSwitchTargetKind;

  @IsString()
  @MinLength(2)
  @MaxLength(64)
  targetId!: string;

  @IsString()
  @MinLength(2)
  @MaxLength(64)
  standbySlotId!: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(500)
  teuCount?: number;

  @IsOptional()
  @IsNumber()
  @Min(1)
  @Max(50000)
  distanceKm?: number;

  @IsOptional()
  @IsNumber()
  @Min(1)
  @Max(10000000)
  baselineFreightCost?: number;

  @IsOptional()
  @IsEnum(IntermodalLegMode)
  fromModeOverride?: IntermodalLegMode;

  @IsOptional()
  @IsEnum(PropulsionFuelSource)
  fromPropulsionOverride?: PropulsionFuelSource;

  @IsOptional()
  @IsEnum(SwitchTriggerKind)
  triggerKind?: SwitchTriggerKind;

  @IsOptional()
  @IsNumber()
  @Min(-80)
  @Max(500)
  fuelShockPctOverride?: number;

  @IsOptional()
  @IsNumber()
  @Min(-80)
  @Max(500)
  electricityShockPctOverride?: number;

  @IsOptional()
  @IsNumber()
  @Min(0.000001)
  @Max(10000000)
  fxRateOverride?: number;

  @IsOptional()
  @IsString()
  @MinLength(3)
  @MaxLength(8)
  baselineCurrencyOverride?: string;

  @IsOptional()
  @IsBoolean()
  forceCutoffOverride?: boolean;

  @IsOptional()
  @IsBoolean()
  forceUnfavorableEconomics?: boolean;
}

export class RecordFxRateDto {
  @IsString()
  @MinLength(3)
  @MaxLength(8)
  baseCurrency!: string;

  @IsString()
  @MinLength(3)
  @MaxLength(8)
  quoteCurrency!: string;

  @IsNumber()
  @Min(0.000001)
  @Max(10000000)
  rate!: number;

  @IsOptional()
  @IsEnum(FxRateProvenance)
  provenance?: FxRateProvenance;

  @IsString()
  @MinLength(2)
  @MaxLength(140)
  sourceLabel!: string;

  @IsOptional()
  @IsISO8601()
  effectiveAt?: string;

  @IsOptional()
  @IsISO8601()
  expiresAt?: string;
}

export class SyncLiveFxRatesDto {
  @IsOptional()
  @IsString()
  @MinLength(3)
  @MaxLength(8)
  baseCurrency?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(30)
  @IsString({ each: true })
  currencies?: string[];
}

export class ExecuteModalSwitchDto extends SimulateModalSwitchDto {
  @IsString()
  @MinLength(3)
  @MaxLength(400)
  triggerReason!: string;
}

export class RollbackModalSwitchDto {
  @IsString()
  @MinLength(3)
  @MaxLength(400)
  reason!: string;
}
