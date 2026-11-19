-- Inland waterways, fuel-shock telemetry, pre-wired standby modal capacity,
-- and fast multimodal switching with full PostgreSQL RLS tenant isolation.
--
-- Note: ALTER TYPE ... ADD VALUE statements run without referencing the new
-- literal values in defaults or constraints inside this migration so the SQL
-- executes cleanly in a single PostgreSQL migration transaction.

ALTER TYPE "FreightMode" ADD VALUE IF NOT EXISTS 'INLAND_WATERWAY';
ALTER TYPE "LoadType" ADD VALUE IF NOT EXISTS 'BARGE';
ALTER TYPE "CarrierType" ADD VALUE IF NOT EXISTS 'BARGE_LINE';
ALTER TYPE "CarrierType" ADD VALUE IF NOT EXISTS 'RAIL_OPERATOR';
ALTER TYPE "IntermodalLegMode" ADD VALUE IF NOT EXISTS 'INLAND_WATERWAY';

CREATE TYPE "PropulsionFuelSource" AS ENUM (
  'DIESEL',
  'ELECTRIC_GRID',
  'ELECTRIC_RENEWABLE',
  'MARINE_GAS_OIL',
  'LNG',
  'HVO_BIOFUEL',
  'JET_A1',
  'HYBRID'
);

CREATE TYPE "FuelIndexProvenance" AS ENUM (
  'TENANT_OBSERVED',
  'CARRIER_CONTRACT',
  'REFERENCE_BENCHMARK',
  'EXTERNAL_FEED'
);

CREATE TYPE "StandbySlotStatus" AS ENUM (
  'ACTIVE',
  'EXHAUSTED',
  'PAUSED',
  'EXPIRED'
);

CREATE TYPE "SwitchTriggerKind" AS ENUM (
  'FUEL_SHOCK',
  'TERMINAL_CONGESTION',
  'POSSESSION_OUTAGE',
  'LOW_WATER_REROUTE',
  'MANUAL_HEDGING'
);

CREATE TYPE "ModalSwitchTargetKind" AS ENUM (
  'SHIPMENT_FILE',
  'RAIL_CONSIGNMENT',
  'WAYBILL'
);

CREATE TYPE "ModalSwitchStatus" AS ENUM (
  'EXECUTED',
  'ROLLED_BACK'
);

-- waterway_terminals
CREATE TABLE "waterway_terminals" (
  "id"                      TEXT NOT NULL,
  "companyId"               TEXT NOT NULL,
  "code"                    TEXT NOT NULL,
  "name"                    TEXT NOT NULL,
  "waterwayName"            TEXT NOT NULL,
  "country"                 TEXT NOT NULL DEFAULT 'IT',
  "maxDraftMeters"          DOUBLE PRECISION NOT NULL,
  "currentWaterDepthMeters" DOUBLE PRECISION,
  "lockDelayMinutes"        INTEGER NOT NULL DEFAULT 0,
  "berthCapacityTeu"        INTEGER,
  "craneCapacityTonnes"     DOUBLE PRECISION,
  "railConnected"           BOOLEAN NOT NULL DEFAULT false,
  "roadGateAvailable"       BOOLEAN NOT NULL DEFAULT true,
  "electrifiedShorePower"   BOOLEAN NOT NULL DEFAULT false,
  "isActive"                BOOLEAN NOT NULL DEFAULT true,
  "depthObservedAt"         TIMESTAMP(3),
  "createdAt"               TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"               TIMESTAMP(3) NOT NULL,

  CONSTRAINT "waterway_terminals_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "waterway_terminals_companyId_code_key" ON "waterway_terminals"("companyId", "code");
CREATE INDEX "waterway_terminals_companyId_isActive_idx" ON "waterway_terminals"("companyId", "isActive");

ALTER TABLE "waterway_terminals" ADD CONSTRAINT "waterway_terminals_companyId_fkey"
  FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "waterway_terminals" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "waterway_terminals" FORCE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation" ON "waterway_terminals"
  USING (app_tenant_guard("companyId"))
  WITH CHECK (app_tenant_guard("companyId"));

-- fuel_price_indices
CREATE TABLE "fuel_price_indices" (
  "id"                TEXT NOT NULL,
  "companyId"         TEXT NOT NULL,
  "corridorCode"      TEXT NOT NULL DEFAULT 'ALL',
  "fuelType"          "PropulsionFuelSource" NOT NULL,
  "unitPrice"         DOUBLE PRECISION NOT NULL,
  "baselineUnitPrice" DOUBLE PRECISION,
  "currency"          TEXT NOT NULL DEFAULT 'ZAR',
  "unitLabel"         TEXT NOT NULL DEFAULT 'L',
  "provenance"        "FuelIndexProvenance" NOT NULL DEFAULT 'TENANT_OBSERVED',
  "sourceLabel"       TEXT NOT NULL,
  "effectiveAt"       TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "recordedByUserId"  TEXT,
  "createdAt"         TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "fuel_price_indices_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "fuel_price_indices_companyId_fuelType_effectiveAt_idx"
  ON "fuel_price_indices"("companyId", "fuelType", "effectiveAt");
CREATE INDEX "fuel_price_indices_companyId_corridorCode_effectiveAt_idx"
  ON "fuel_price_indices"("companyId", "corridorCode", "effectiveAt");

ALTER TABLE "fuel_price_indices" ADD CONSTRAINT "fuel_price_indices_companyId_fkey"
  FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "fuel_price_indices" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "fuel_price_indices" FORCE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation" ON "fuel_price_indices"
  USING (app_tenant_guard("companyId"))
  WITH CHECK (app_tenant_guard("companyId"));

-- standby_slots
CREATE TABLE "standby_slots" (
  "id"                     TEXT NOT NULL,
  "companyId"              TEXT NOT NULL,
  "code"                   TEXT NOT NULL,
  "corridorName"           TEXT NOT NULL,
  "originHub"              TEXT NOT NULL,
  "destinationHub"         TEXT NOT NULL,
  "fromMode"               "IntermodalLegMode" NOT NULL,
  "toMode"                 "IntermodalLegMode" NOT NULL,
  "propulsion"             "PropulsionFuelSource" NOT NULL DEFAULT 'ELECTRIC_GRID',
  "terminalName"           TEXT NOT NULL,
  "waterwayTerminalId"     TEXT,
  "railCorridorCode"       TEXT,
  "carrierName"            TEXT NOT NULL,
  "serviceFrequency"       TEXT NOT NULL,
  "capacityTeu"            INTEGER NOT NULL,
  "reservedTeu"            INTEGER NOT NULL DEFAULT 0,
  "maxWeightKg"            DOUBLE PRECISION,
  "requiredDraftMeters"    DOUBLE PRECISION,
  "allowsDangerousGoods"   BOOLEAN NOT NULL DEFAULT false,
  "baseFreightRate"        DOUBLE PRECISION NOT NULL,
  "modalTransferFee"       DOUBLE PRECISION NOT NULL DEFAULT 0,
  "fuelComponentRatio"     DOUBLE PRECISION NOT NULL,
  "co2GramsPerTonneKm"     DOUBLE PRECISION NOT NULL,
  "handoffLeadHours"       DOUBLE PRECISION NOT NULL DEFAULT 4,
  "cutoffLeadHours"        DOUBLE PRECISION NOT NULL DEFAULT 2,
  "nextWindowStart"        TIMESTAMP(3) NOT NULL,
  "nextWindowEnd"          TIMESTAMP(3) NOT NULL,
  "autoSwitchThresholdPct" DOUBLE PRECISION,
  "currency"               TEXT NOT NULL DEFAULT 'ZAR',
  "status"                 "StandbySlotStatus" NOT NULL DEFAULT 'ACTIVE',
  "createdAt"              TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"              TIMESTAMP(3) NOT NULL,

  CONSTRAINT "standby_slots_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "standby_slots_companyId_code_key" ON "standby_slots"("companyId", "code");
CREATE INDEX "standby_slots_companyId_status_idx" ON "standby_slots"("companyId", "status");
CREATE INDEX "standby_slots_companyId_fromMode_toMode_idx" ON "standby_slots"("companyId", "fromMode", "toMode");

ALTER TABLE "standby_slots" ADD CONSTRAINT "standby_slots_companyId_fkey"
  FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "standby_slots" ADD CONSTRAINT "standby_slots_waterwayTerminalId_fkey"
  FOREIGN KEY ("waterwayTerminalId") REFERENCES "waterway_terminals"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "standby_slots" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "standby_slots" FORCE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation" ON "standby_slots"
  USING (app_tenant_guard("companyId"))
  WITH CHECK (app_tenant_guard("companyId"));

-- modal_switches
CREATE TABLE "modal_switches" (
  "id"                         TEXT NOT NULL,
  "companyId"                  TEXT NOT NULL,
  "switchNumber"               TEXT NOT NULL,
  "targetKind"                 "ModalSwitchTargetKind" NOT NULL,
  "targetId"                   TEXT NOT NULL,
  "targetReference"            TEXT NOT NULL,
  "fromMode"                   "IntermodalLegMode" NOT NULL,
  "toMode"                     "IntermodalLegMode" NOT NULL,
  "fromPropulsion"             "PropulsionFuelSource" NOT NULL,
  "toPropulsion"               "PropulsionFuelSource" NOT NULL,
  "standbySlotId"              TEXT NOT NULL,
  "waterwayTerminalId"         TEXT,
  "cargoWeightKg"              DOUBLE PRECISION NOT NULL,
  "teuCount"                   INTEGER NOT NULL DEFAULT 1,
  "distanceKm"                 DOUBLE PRECISION NOT NULL,
  "triggerKind"                "SwitchTriggerKind" NOT NULL,
  "triggerReason"              TEXT NOT NULL,
  "fuelDeltaPct"               DOUBLE PRECISION,
  "electricityDeltaPct"        DOUBLE PRECISION,
  "baselineCost"               DOUBLE PRECISION NOT NULL,
  "switchedCost"               DOUBLE PRECISION NOT NULL,
  "netSavingsAmount"           DOUBLE PRECISION NOT NULL,
  "dieselExposureReductionPct" DOUBLE PRECISION NOT NULL,
  "co2DeltaKg"                 DOUBLE PRECISION NOT NULL,
  "costCurrency"               TEXT NOT NULL DEFAULT 'ZAR',
  "drayageWindowStart"         TIMESTAMP(3),
  "drayageWindowEnd"           TIMESTAMP(3),
  "createdIntermodalLegId"     TEXT,
  "createdTripDocumentId"      TEXT,
  "documentPackSynced"         BOOLEAN NOT NULL DEFAULT false,
  "gatesJson"                  JSONB NOT NULL,
  "warningsJson"               JSONB NOT NULL,
  "previousSnapshotJson"       JSONB,
  "status"                     "ModalSwitchStatus" NOT NULL DEFAULT 'EXECUTED',
  "executedByUserId"           TEXT,
  "executedAt"                 TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "rolledBackAt"               TIMESTAMP(3),
  "rollbackReason"             TEXT,
  "createdAt"                  TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"                  TIMESTAMP(3) NOT NULL,

  CONSTRAINT "modal_switches_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "modal_switches_companyId_switchNumber_key"
  ON "modal_switches"("companyId", "switchNumber");
CREATE INDEX "modal_switches_companyId_targetKind_targetId_idx"
  ON "modal_switches"("companyId", "targetKind", "targetId");
CREATE INDEX "modal_switches_companyId_status_executedAt_idx"
  ON "modal_switches"("companyId", "status", "executedAt");

ALTER TABLE "modal_switches" ADD CONSTRAINT "modal_switches_companyId_fkey"
  FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "modal_switches" ADD CONSTRAINT "modal_switches_standbySlotId_fkey"
  FOREIGN KEY ("standbySlotId") REFERENCES "standby_slots"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "modal_switches" ADD CONSTRAINT "modal_switches_waterwayTerminalId_fkey"
  FOREIGN KEY ("waterwayTerminalId") REFERENCES "waterway_terminals"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "modal_switches" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "modal_switches" FORCE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation" ON "modal_switches"
  USING (app_tenant_guard("companyId"))
  WITH CHECK (app_tenant_guard("companyId"));
