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

-- Every tenant-scoped read becomes `WHERE "companyId" = … AND "removedAt" IS NULL`.
--
-- The composite replaces `webhook_endpoints_companyId_idx` rather than sitting
-- beside it. A btree on (companyId, removedAt) answers every query that the
-- (companyId) index answered — it is a prefix scan — so keeping both would be a
-- second B-tree over the same leading column: an extra index to descend, an extra
-- set of WAL records, an extra entry for the planner to weigh, on every insert,
-- update and delete, for zero read benefit. The repo already dropped a redundant
-- index for exactly this reason (20261119090100_drop_redundant_journey_stage_index).
--
-- Dropped after the composite exists, so no window has the table unindexed.
CREATE INDEX IF NOT EXISTS "webhook_endpoints_companyId_removedAt_idx"
  ON "webhook_endpoints"("companyId", "removedAt");

DROP INDEX IF EXISTS "webhook_endpoints_companyId_idx";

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
