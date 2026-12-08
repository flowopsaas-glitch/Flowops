-- WMS child tables: tenant isolation in the database (P0-08).
--
-- warehouse_zones, bin_locations and pick_order_lines carry no companyId of
-- their own, and none had RLS. Under flowops_app, a session in tenant A could
-- read tenant B's zones, bins and pick lines. Only application code kept them
-- apart. The scratch test (test/integration/rls-tenant-negative) showed the
-- read directly.
--
-- Each row is visible (and writable) only when its parent is visible, and the
-- chain ends at a table that already has FORCE RLS on companyId:
--   warehouse_zones  -> warehouses (companyId)
--   bin_locations    -> warehouse_zones -> warehouses (companyId)
--   pick_order_lines -> pick_orders (companyId)
--
-- Each helper is SECURITY INVOKER (the default), so its subqueries run with the
-- caller's RLS. With no tenant context and rls_strict on, the parent's policy
-- refuses, the EXISTS is false, and the row is hidden. With no tenant context,
-- the platform role (rls_strict off) sees the rows, as it does on every other
-- tenant table. If the platform role sets a tenant context, it is limited to
-- that tenant, the same as any other caller (see invoice_items, 20261207091000).
--
-- Deploy: every app read and write of these tables is already inside
-- withTenant() (warehouse-management and warehouse-analytics services), so no
-- application code change is needed before this migration.
--
-- Rollback (operator, reviewed first):
--   DROP POLICY "tenant_isolation" ON "pick_order_lines";
--   DROP POLICY "tenant_isolation" ON "bin_locations";
--   DROP POLICY "tenant_isolation" ON "warehouse_zones";
--   ALTER TABLE "pick_order_lines" NO FORCE ROW LEVEL SECURITY;
--   ALTER TABLE "pick_order_lines" DISABLE ROW LEVEL SECURITY;
--   ALTER TABLE "bin_locations" NO FORCE ROW LEVEL SECURITY;
--   ALTER TABLE "bin_locations" DISABLE ROW LEVEL SECURITY;
--   ALTER TABLE "warehouse_zones" NO FORCE ROW LEVEL SECURITY;
--   ALTER TABLE "warehouse_zones" DISABLE ROW LEVEL SECURITY;
--   DROP FUNCTION app_pick_order_line_visible(TEXT);
--   DROP FUNCTION app_bin_location_visible(TEXT);
--   DROP FUNCTION app_warehouse_visible(TEXT);

CREATE OR REPLACE FUNCTION app_warehouse_visible("warehouseId" TEXT) RETURNS BOOLEAN
STABLE
LANGUAGE sql
AS $$
  SELECT EXISTS (SELECT 1 FROM "warehouses" w WHERE w."id" = "warehouseId")
$$;

CREATE OR REPLACE FUNCTION app_bin_location_visible("zoneId" TEXT) RETURNS BOOLEAN
STABLE
LANGUAGE sql
AS $$
  SELECT EXISTS (
    SELECT 1
      FROM "warehouse_zones" z
     WHERE z."id" = "zoneId"
       AND app_warehouse_visible(z."warehouseId")
  )
$$;

CREATE OR REPLACE FUNCTION app_pick_order_line_visible("pickOrderId" TEXT) RETURNS BOOLEAN
STABLE
LANGUAGE sql
AS $$
  SELECT EXISTS (SELECT 1 FROM "pick_orders" p WHERE p."id" = "pickOrderId")
$$;

ALTER TABLE "warehouse_zones" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "warehouse_zones" FORCE ROW LEVEL SECURITY;

CREATE POLICY "tenant_isolation" ON "warehouse_zones"
  USING (app_warehouse_visible("warehouseId"))
  WITH CHECK (app_warehouse_visible("warehouseId"));

ALTER TABLE "bin_locations" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "bin_locations" FORCE ROW LEVEL SECURITY;

CREATE POLICY "tenant_isolation" ON "bin_locations"
  USING (app_bin_location_visible("zoneId"))
  WITH CHECK (app_bin_location_visible("zoneId"));

ALTER TABLE "pick_order_lines" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "pick_order_lines" FORCE ROW LEVEL SECURITY;

CREATE POLICY "tenant_isolation" ON "pick_order_lines"
  USING (app_pick_order_line_visible("pickOrderId"))
  WITH CHECK (app_pick_order_line_visible("pickOrderId"));
