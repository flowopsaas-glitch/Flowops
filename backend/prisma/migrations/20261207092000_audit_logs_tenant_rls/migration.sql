-- audit_logs: the tenant reads its own company's trail; the application role may INSERT for any company.
--
-- Before this migration the trail had no company column, so no policy could scope it. The company
-- each row is about was only in metadata.companyId, which tenant reads filtered in application code.
--
-- companyId is a plain nullable column that AuditService.record now writes from metadata.companyId
-- (the same rule as auditCompanyId / app_audit_company below). Adding a nullable column is a
-- catalog-only change: no table rewrite, no lock held for the length of a scan.
--
-- Rows written before this migration have companyId NULL. They are NOT backfilled: a backfill is a
-- data statement, and the release rehearsal may only record data statements that are already live. So
-- the policy reads the effective company of every row:
--     COALESCE("companyId", app_audit_company("metadata"))
-- For every row the application wrote, that equals companyId. For a legacy row it is the value the
-- row always carried in metadata. Owner and platform rows have no company, so the expression is NULL and
-- the tenant guard fails closed for them.
--
-- Rules:
--   SELECT   the caller sees rows whose effective company is its own (app_tenant_guard). With no context on
--            the application role it sees nothing (fail-closed).
--   INSERT   any company, from the application role (the trail records actions about every tenant).
--   UPDATE   no policy for either role, so audit rows cannot be changed.
--   DELETE   no policy for either role, so audit rows cannot be removed.
--
-- Owner and platform rows keep companyId NULL. The platform role (rls_strict off) reads them all; the owner
-- console's audit list runs on the platform client for that reason.

-- The company rule, in one place. IMMUTABLE and pure, so it can be used in a policy.
CREATE OR REPLACE FUNCTION app_audit_company(metadata JSONB) RETURNS TEXT
  LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN jsonb_typeof(metadata->'companyId') = 'string' AND btrim(metadata->>'companyId') <> ''
              THEN metadata->>'companyId' END
$$;

ALTER TABLE "audit_logs" ADD COLUMN "companyId" TEXT;

CREATE INDEX "audit_logs_companyId_createdAt_idx" ON "audit_logs"("companyId", "createdAt");

ALTER TABLE "audit_logs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "audit_logs" FORCE ROW LEVEL SECURITY;

CREATE POLICY "tenant_isolation" ON "audit_logs"
  FOR SELECT
  USING (app_tenant_guard(COALESCE("companyId", app_audit_company("metadata"))));

CREATE POLICY "audit_insert" ON "audit_logs"
  FOR INSERT
  WITH CHECK (true);
