-- Soft delete for webhook endpoints.
--
-- Deleting an endpoint used to be a hard DELETE, and WebhookDelivery.endpoint is
-- declared `onDelete: Cascade`. So removing an endpoint destroyed its entire
-- delivery history — the tenant's integration audit trail, and the only record of
-- what had been delivered and what had failed.
--
-- Nullable and additive: every existing row keeps working, and `NULL` means "not
-- removed", which is exactly what all current rows are. No backfill needed and no
-- rewrite of the table.
ALTER TABLE "webhook_endpoints" ADD COLUMN "removedAt" TIMESTAMP(3);

-- Every tenant-scoped read gains `removedAt IS NULL`. `companyId` alone would
-- still scan past the removed rows a tenant accumulates, and this index keeps the
-- existing `companyId` lookups working as a prefix.
CREATE INDEX "webhook_endpoints_companyId_removedAt_idx"
  ON "webhook_endpoints"("companyId", "removedAt");

-- Deliberately NOT revoked, and no RLS change:
--
--   * `webhook_deliveries` already has ON DELETE CASCADE from the endpoint, and
--     that is now unreachable from the API because nothing hard-deletes an
--     endpoint. Cascade is kept for referential integrity — if a row is ever
--     removed by an operator or a tenant-deletion job, orphaned deliveries would
--     be worse than deleted ones.
--   * The existing `tenant_isolation` policy on webhook_endpoints keys on
--     app_tenant_guard("companyId") only. Soft delete is an application-level
--     predicate, so the policy is unchanged and removed rows remain invisible to
--     other tenants exactly as before.
