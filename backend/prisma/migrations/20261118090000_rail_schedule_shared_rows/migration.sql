-- Shared timetables are platform rows, and the strict guard cannot see them.
--
-- `rail_schedule_imports` holds two kinds of row. A tenant import carries that
-- tenant's companyId. A shared Transnet import — published by the owner
-- endpoint at POST /owner/rail/schedules/import — carries NULL, and every
-- entitled tenant is meant to read it; that is the entire point of the feature.
--
-- Both tables were created under `app_tenant_guard`, whose clause is
--
--     "companyId" = app_tenant()
--       OR (app_tenant() IS NULL AND NOT rls_strict)
--
-- NULL matches neither branch once a tenant is set: `NULL = 'co-1'` is NULL,
-- not TRUE. So the moment any of these reads ran inside withTenant(), every
-- shared timetable disappeared — which is why they were left outside a context
-- at all, and why they read outside one today.
--
-- Reading with no context is not a stable place to be either. It works now only
-- because Phase 1 leaves app_tenant() NULL and rls_strict off; the guard's
-- second branch is doing all the work. When Phase 2 turns rls_strict on, that
-- branch closes and these queries match NOTHING — the owner endpoints return
-- empty and every tenant loses the shared timetable, silently, with a 200.
--
-- `app_tenant_guard_shared` is the clause built for exactly this shape:
--
--     "companyId" IS NULL OR "companyId" = app_tenant() OR (…)
--
-- NULL rows stay visible to everyone, tenant rows stay visible to their tenant,
-- and other tenants' rows are still invisible. Switching these two tables to it
-- is what lets the reads move inside withTenant() AND lets the shared feature
-- survive Phase 2.
--
-- What this deliberately does NOT weaken: a tenant still cannot see another
-- tenant's import or another tenant's rows. The only rows this makes visible
-- are the ones with companyId IS NULL, which are the platform's.
--
-- What it does change: WITH CHECK now also accepts companyId IS NULL, so the
-- application role can write a shared row. That is required — the owner path
-- writes exactly that — and it is not reachable from the tenant path, which
-- passes the authenticated companyId and never null.

-- DROP POLICY is a standalone statement: ALTER TABLE has no DROP POLICY
-- action, so `ALTER TABLE ... DROP POLICY IF EXISTS` is a syntax error.
DROP POLICY IF EXISTS "tenant_isolation" ON "rail_schedule_imports";
CREATE POLICY "tenant_isolation" ON "rail_schedule_imports"
  USING (app_tenant_guard_shared("companyId"))
  WITH CHECK (app_tenant_guard_shared("companyId"));

-- Rows inherit their import's visibility: a shared import's rows carry NULL,
-- a tenant import's rows carry that tenant. Same clause, same consequence.
DROP POLICY IF EXISTS "tenant_isolation" ON "rail_schedule_rows";
CREATE POLICY "tenant_isolation" ON "rail_schedule_rows"
  USING (app_tenant_guard_shared("companyId"))
  WITH CHECK (app_tenant_guard_shared("companyId"));
