-- invoice_items: no companyId of its own, so the tenant is its parent's.
--
-- The table had no RLS. Every session on flowops_app could read every line of
-- every invoice, and the cross-tenant check (D15) saw one row per tenant leak
-- through the invoiceId edge.
--
-- A row is visible (and writable) only when BOTH of its parents are visible:
--   - its invoice, which carries companyId and has FORCE RLS, so the EXISTS
--     runs under the same tenant context as the caller; and
--   - its waybill, when it has one. invoice_items.waybillId is a second edge
--     to a tenant table, and a line must not point at another tenant's waybill.
--
-- Nested EXISTS subqueries are evaluated with the caller's RLS. With no tenant
-- context and rls_strict on, the invoices policy refuses, the EXISTS is false,
-- and the row is hidden. The platform role (rls_strict off) is unaffected.
--
-- Deploy ORDER: the one app-client read of invoice_items outside a tenant
-- context (InvoicesService.getProofBoard) is moved into the same withTenant as
-- its waybill query in this migration's PR. Deploy that code first.

ALTER TABLE "invoice_items" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "invoice_items" FORCE ROW LEVEL SECURITY;

CREATE POLICY "tenant_isolation" ON "invoice_items"
  USING (
    EXISTS (SELECT 1 FROM "invoices" i WHERE i."id" = "invoice_items"."invoiceId")
    AND (
      "invoice_items"."waybillId" IS NULL
      OR EXISTS (SELECT 1 FROM "waybills" w WHERE w."id" = "invoice_items"."waybillId")
    )
  )
  WITH CHECK (
    EXISTS (SELECT 1 FROM "invoices" i WHERE i."id" = "invoice_items"."invoiceId")
    AND (
      "invoice_items"."waybillId" IS NULL
      OR EXISTS (SELECT 1 FROM "waybills" w WHERE w."id" = "invoice_items"."waybillId")
    )
  );
