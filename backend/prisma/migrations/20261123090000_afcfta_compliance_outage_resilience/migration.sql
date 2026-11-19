-- Issue #404: AfCFTA Trade Compliance & Power-Outage Resilience
-- Additive tables + RLS tenant isolation policies for cross-border rule-of-origin
-- verification documents and live depot/border power-outage resilience events.

CREATE TYPE "AfcftaDocumentKind" AS ENUM (
  'CERTIFICATE_OF_ORIGIN',
  'SUPPLIER_DECLARATION',
  'MOVEMENT_CERTIFICATE',
  'ORIGIN_RULING',
  'TRANSIT_BOND',
  'CUSTOMS_EXEMPTION'
);

CREATE TYPE "AfcftaOriginRegime" AS ENUM (
  'AFCFTA_PREFERENTIAL',
  'SADC_PROTOCOL',
  'SACU_COMMON',
  'COMESA_PREFERENTIAL',
  'EAC_PROTOCOL',
  'ECOWAS_ETLS',
  'MFN_STANDARD'
);

CREATE TYPE "AfcftaComplianceStatus" AS ENUM (
  'PENDING',
  'VERIFIED',
  'REJECTED',
  'EXPIRED'
);

CREATE TYPE "PowerOutageSeverity" AS ENUM (
  'LOW',
  'MODERATE',
  'CRITICAL'
);

CREATE TYPE "PowerOutageStatus" AS ENUM (
  'ACTIVE',
  'MITIGATED',
  'RESOLVED'
);

CREATE TABLE "afcfta_compliance_records" (
  "id"                    TEXT NOT NULL,
  "companyId"             TEXT NOT NULL,
  "recordNumber"          TEXT NOT NULL,
  "documentKind"          "AfcftaDocumentKind" NOT NULL DEFAULT 'CERTIFICATE_OF_ORIGIN',
  "originRegime"          "AfcftaOriginRegime" NOT NULL DEFAULT 'AFCFTA_PREFERENTIAL',
  "status"                "AfcftaComplianceStatus" NOT NULL DEFAULT 'PENDING',
  "originCountry"         TEXT NOT NULL,
  "destinationCountry"    TEXT NOT NULL,
  "corridorCode"          TEXT,
  "hsCode"                TEXT,
  "certificateRef"        TEXT,
  "documentUrl"           TEXT NOT NULL,
  "ruleOfOriginMet"       BOOLEAN NOT NULL DEFAULT true,
  "valueAddedPct"         DOUBLE PRECISION,
  "tariffStandardPct"     DOUBLE PRECISION,
  "tariffPreferentialPct" DOUBLE PRECISION,
  "estimatedDutySaving"   DOUBLE PRECISION,
  "currency"              TEXT NOT NULL DEFAULT 'ZAR',
  "shipmentFileId"        TEXT,
  "tripId"                TEXT,
  "verifiedByUserId"      TEXT,
  "verifiedAt"            TIMESTAMP(3),
  "rejectionReason"       TEXT,
  "expiresAt"             TIMESTAMP(3),
  "notes"                 TEXT,
  "createdByUserId"       TEXT,
  "createdAt"             TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"             TIMESTAMP(3) NOT NULL,

  CONSTRAINT "afcfta_compliance_records_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "power_outage_events" (
  "id"                   TEXT NOT NULL,
  "companyId"            TEXT NOT NULL,
  "eventCode"            TEXT NOT NULL,
  "siteName"             TEXT NOT NULL,
  "borderPostCode"       TEXT,
  "regionCountry"        TEXT NOT NULL DEFAULT 'ZA',
  "utilityStage"         TEXT,
  "severity"             "PowerOutageSeverity" NOT NULL DEFAULT 'MODERATE',
  "status"               "PowerOutageStatus" NOT NULL DEFAULT 'ACTIVE',
  "backupPowerMode"      TEXT,
  "offlineQueueFallback" BOOLEAN NOT NULL DEFAULT true,
  "affectedSystemsJson"  JSONB,
  "startTime"            TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expectedRestoreAt"    TIMESTAMP(3),
  "endTime"              TIMESTAMP(3),
  "description"          TEXT,
  "mitigationNotes"      TEXT,
  "reportedByUserId"     TEXT,
  "resolvedByUserId"     TEXT,
  "createdAt"            TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"            TIMESTAMP(3) NOT NULL,

  CONSTRAINT "power_outage_events_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "afcfta_compliance_records_companyId_recordNumber_key"
  ON "afcfta_compliance_records"("companyId", "recordNumber");
CREATE INDEX "afcfta_compliance_records_companyId_status_createdAt_idx"
  ON "afcfta_compliance_records"("companyId", "status", "createdAt");
CREATE INDEX "afcfta_compliance_records_tenant_corridor_idx"
  ON "afcfta_compliance_records"("companyId", "originCountry", "destinationCountry");

CREATE UNIQUE INDEX "power_outage_events_companyId_eventCode_key"
  ON "power_outage_events"("companyId", "eventCode");
CREATE INDEX "power_outage_events_companyId_status_startTime_idx"
  ON "power_outage_events"("companyId", "status", "startTime");

ALTER TABLE "afcfta_compliance_records" ADD CONSTRAINT "afcfta_compliance_records_companyId_fkey"
  FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "afcfta_compliance_records" ADD CONSTRAINT "afcfta_compliance_records_shipmentFileId_fkey"
  FOREIGN KEY ("shipmentFileId") REFERENCES "shipment_files"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "afcfta_compliance_records" ADD CONSTRAINT "afcfta_compliance_records_tripId_fkey"
  FOREIGN KEY ("tripId") REFERENCES "trips"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "power_outage_events" ADD CONSTRAINT "power_outage_events_companyId_fkey"
  FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "afcfta_compliance_records" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "afcfta_compliance_records" FORCE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation" ON "afcfta_compliance_records"
  USING (app_tenant_guard("companyId"))
  WITH CHECK (app_tenant_guard("companyId"));

ALTER TABLE "power_outage_events" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "power_outage_events" FORCE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation" ON "power_outage_events"
  USING (app_tenant_guard("companyId"))
  WITH CHECK (app_tenant_guard("companyId"));
