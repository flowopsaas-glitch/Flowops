-- audit_logs: the tenant reads its own company's trail, and the application role may INSERT for any company.
--
-- The table had no companyId, so no policy could scope it. The company each row is about was
-- only in metadata.companyId, which every tenant read filtered in application code. This
-- moves that value into a column the database can enforce.
--
-- Rules, as decided for this table:
--   SELECT   the caller sees rows whose companyId is its own (app_tenant_guard). With no context
--            on the application role, it sees nothing (fail-closed).
--   INSERT   any company, from the application role (the trail records actions about every tenant).
--   UPDATE   no policy for either role, so audit rows cannot be changed.
--   DELETE   no policy for either role, so audit rows cannot be removed.
--
-- Owner and platform rows (no company) keep companyId NULL. The platform role (rls_strict off)
-- reads them all. The owner console's audit list runs on the platform client for that reason.
--
-- Deploy ORDER: the code that writes companyId (AuditService.record) and the code that reads the
-- trail inside a tenant context (rail handoff readiness) must be live before this policy is applied.
-- Rows written by code that predates this migration have companyId NULL until the backfill; the
-- backfill below runs in this migration, so only writes in the window between migrate and restart
-- are affected, and they fail closed (invisible to the tenant), not open.
--
-- The backfill runs before RLS is enabled, so it is not filtered by the new policies.

ALTER TABLE "audit_logs" ADD COLUMN "companyId" TEXT;

-- Same rule as AuditService.record (auditCompanyId): a JSON string that is not blank once trimmed.
-- A number, or a whitespace-only string, stays NULL, so the backfill and the writes agree.
UPDATE "audit_logs"
   SET "companyId" = "metadata"->>'companyId'
 WHERE jsonb_typeof("metadata"->'companyId') = 'string'
   AND btrim("metadata"->>'companyId') <> '';

CREATE INDEX "audit_logs_companyId_createdAt_idx" ON "audit_logs"("companyId", "createdAt");

ALTER TABLE "audit_logs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "audit_logs" FORCE ROW LEVEL SECURITY;

CREATE POLICY "tenant_isolation" ON "audit_logs"
  FOR SELECT
  USING (app_tenant_guard("companyId"));

CREATE POLICY "audit_insert" ON "audit_logs"
  FOR INSERT
  WITH CHECK (true);
