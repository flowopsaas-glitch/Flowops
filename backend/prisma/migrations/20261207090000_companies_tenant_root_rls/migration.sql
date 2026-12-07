-- companies: the tenant root. A row IS the tenant, so its tenant key is its own id.
--
-- Until now the table had no RLS. Any session on flowops_app could read every
-- company row, including bankAccountNumber, email and vatNumber, whatever the
-- tenant context was. This binds it to the same guard as every other table:
--
--   app.company_id = id        -> the tenant sees its own company only
--   no context, rls_strict on  -> no rows (fail-closed, as for every tenant table)
--   no context, rls_strict off -> unchanged (the platform role, seeds, migrations)
--
-- Deploy ORDER matters, and it is not a migration concern: every app-client read
-- and write of companies must already run inside withTenant(companyId) or on the
-- platform client. That is PR #678 (companies move), merged as 556d727 and
-- verified by scripts/company-context-guard.mjs. Deploy that code first.
--
-- Writes: every companies write is either on the platform client (owner, paystack,
-- alerting, sign-up) or withTenant(id) for the same tenant (self-edit, autopilot),
-- so WITH CHECK rejects nothing that the code does.

ALTER TABLE "companies" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "companies" FORCE ROW LEVEL SECURITY;

CREATE POLICY "tenant_isolation" ON "companies"
  USING (app_tenant_guard("id"))
  WITH CHECK (app_tenant_guard("id"));
