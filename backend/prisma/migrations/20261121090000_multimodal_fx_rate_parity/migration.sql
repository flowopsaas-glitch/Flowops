-- Live cross-currency FX parity snapshots & audit columns for multimodal
-- modal-switch arbitrage, with full PostgreSQL RLS tenant isolation.

CREATE TYPE "FxRateProvenance" AS ENUM (
  'LIVE_ECB_FEED',
  'TREASURY_CONTRACT',
  'TENANT_OBSERVED',
  'REFERENCE_BENCHMARK'
);

-- fx_rate_snapshots
CREATE TABLE "fx_rate_snapshots" (
  "id"               TEXT NOT NULL,
  "companyId"        TEXT NOT NULL,
  "baseCurrency"     TEXT NOT NULL,
  "quoteCurrency"    TEXT NOT NULL,
  "rate"             DOUBLE PRECISION NOT NULL,
  "provenance"       "FxRateProvenance" NOT NULL DEFAULT 'TENANT_OBSERVED',
  "sourceLabel"      TEXT NOT NULL,
  "effectiveAt"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt"        TIMESTAMP(3),
  "recordedByUserId" TEXT,
  "createdAt"        TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "fx_rate_snapshots_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "fx_rate_snapshots_tenant_pair_eff_idx"
  ON "fx_rate_snapshots"("companyId", "baseCurrency", "quoteCurrency", "effectiveAt");
CREATE INDEX "fx_rate_snapshots_companyId_effectiveAt_idx"
  ON "fx_rate_snapshots"("companyId", "effectiveAt");

ALTER TABLE "fx_rate_snapshots" ADD CONSTRAINT "fx_rate_snapshots_companyId_fkey"
  FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "fx_rate_snapshots" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "fx_rate_snapshots" FORCE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation" ON "fx_rate_snapshots"
  USING (app_tenant_guard("companyId"))
  WITH CHECK (app_tenant_guard("companyId"));

-- Audit FX parity applied at execution time on modal_switches
ALTER TABLE "modal_switches"
  ADD COLUMN "baselineCurrency"   TEXT,
  ADD COLUMN "baselineCostNative" DOUBLE PRECISION,
  ADD COLUMN "fxRateApplied"      DOUBLE PRECISION,
  ADD COLUMN "fxRateProvenance"   TEXT,
  ADD COLUMN "fxSourceLabel"      TEXT,
  ADD COLUMN "fxEffectiveAt"      TIMESTAMP(3);
