-- audit_logs: the tenant reads its own company's trail; the application role may INSERT for any company.
--
-- The table had no companyId, so no policy could scope it. The company each row is about was
-- only in metadata.companyId, which tenant reads filtered in application code. This migration
-- moves that value into a column the database derives and can enforce.
--
-- companyId is a GENERATED column: Postgres computes it from metadata.companyId while adding the
-- column, for every existing row and every future row. The application never writes it (an explicit
-- value is refused by the database). No UPDATE, so this migration contains no data statement, and the
-- release rehearsal can verify it. The rule matches AuditService.record / auditCompanyId: a JSON
-- string that is not blank once trimmed. A number, a null or a blank value gives NULL.
--
-- Rules:
--   SELECT   the caller sees rows whose companyId is its own (app_tenant_guard). With no context on
--            the application role it sees nothing (fail-closed).
--   INSERT   any company, from the application role (the trail records actions about every tenant).
--   UPDATE   no policy for either role, so audit rows cannot be changed.
--   DELETE   no policy for either role, so audit rows cannot be removed.
--
-- Owner and platform rows (no company) keep companyId NULL. The platform role (rls_strict off) reads
-- them all; the owner console's audit list runs on the platform client for that reason.
--
-- Deploy note: ADD COLUMN ... GENERATED STORED rewrites audit_logs under an ACCESS EXCLUSIVE lock for
-- the duration of the rewrite. Run it in a maintenance window sized to the table.

-- The rule lives in one IMMUTABLE function. Prisma reads the generated expression back as a
-- default, so a function call keeps that default a single short string that schema.prisma can match.
CREATE OR REPLACE FUNCTION app_audit_company(metadata JSONB) RETURNS TEXT
  LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN jsonb_typeof(metadata->'companyId') = 'string' AND btrim(metadata->>'companyId') <> ''
              THEN metadata->>'companyId' END
$$;

ALTER TABLE "audit_logs" ADD COLUMN "companyId" TEXT GENERATED ALWAYS AS (app_audit_company("metadata")) STORED;

CREATE INDEX "audit_logs_companyId_createdAt_idx" ON "audit_logs"("companyId", "createdAt");

ALTER TABLE "audit_logs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "audit_logs" FORCE ROW LEVEL SECURITY;

CREATE POLICY "tenant_isolation" ON "audit_logs"
  FOR SELECT
  USING (app_tenant_guard("companyId"));

CREATE POLICY "audit_insert" ON "audit_logs"
  FOR INSERT
  WITH CHECK (true);
