-- Two invariants the application already believes in and the database does not
-- enforce.
--
-- Both are check-then-insert. `OrderFlowService.ingestOrder` reads for an
-- existing SUCCESS row and then, in a separate transaction, creates the waybill
-- and the log entry; `BillingService.requestPlanUpgrade` reads for a PENDING
-- row and then creates one. Neither is safe under concurrency and neither can
-- be made safe in application code: at READ COMMITTED two transactions running
-- the check together each see nothing and each proceed, because neither can see
-- the other's uncommitted insert. Moving the read inside the writing
-- transaction does not help for the same reason.
--
-- The consequences are not theoretical and they are not the same size:
--
--   order_sync_logs     — two webhook retries for one external order that
--                         arrive together produce TWO waybills. In logistics
--                         that is a duplicate shipment: two vehicles, two
--                         Proof-of-Delivery attempts, two invoices, and a
--                         customer asked to receive the same parcel twice.
--                         The retry is the system working as designed; the
--                         duplicate is the bug.
--
--   plan_upgrade_requests — two requests submitted together leave a tenant
--                         with two open upgrade requests. Nobody ships a
--                         second parcel, but the owner console shows a queue
--                         the tenant did not mean to build, and approving one
--                         leaves the other pending forever.
--
-- WHY PARTIAL, NOT PLAIN UNIQUE
--
--   order_sync_logs."externalOrderId" is nullable — an ingestion that failed
--   before the external id could be read logs FAILED with no id. A plain
--   unique on (integrationId, externalOrderId) would not reject anything,
--   because Postgres treats NULLs as distinct: a thousand NULLs coexist
--   happily. Worse, a plain unique would also forbid the FAILED rows that the
--   retry path must be able to write AFTER a failure, and SKIPPED rows written
--   for orders a merchant deliberately does not import.
--
--   So the constraint is scoped to the rows that mean "this order was
--   ingested": status = 'SUCCESS' AND externalOrderId IS NOT NULL.
--
--   plan_upgrade_requests needs the same shape for a different reason: a
--   company may hold many APPROVED and REJECTED requests over its life. Only
--   one may be awaiting a decision at a time.
--
-- WHY companyId IS NOT IN THE FIRST INDEX
--
--   An integration belongs to exactly one company, so (integrationId,
--   externalOrderId) already determines the tenant. Adding companyId would
--   widen the index and buy nothing. It is deliberately absent, and the
--   invariant is per-integration, not per-company: two different stores, on
--   two different integrations, may both legitimately own order 1001.
--
-- SAFETY / DEPLOY
--
--   A unique index cannot be created over rows that violate it, so each
--   constraint is preceded by a de-duplication that resolves the violation
--   without deleting anything. Both are idempotent: re-running the migration
--   finds no duplicates and changes nothing.
--
--   The de-duplication keeps one row and RELABELS the rest rather than
--   deleting them. These are audit tables; a disappearing row destroys the
--   evidence that a duplicate ever happened, and for order_sync_logs the
--   row's waybillId is the only record that a second waybill was created.
--   Operators need that list after this migration, not before it.

-- ── De-duplication ──────────────────────────────────────────────────────────

-- order_sync_logs: keep the OLDEST success. It is the row whose waybill was
-- actually dispatched; the later ones are the duplicates the retry should have
-- recognised. They become SKIPPED, keeping their waybillId so the duplicate
-- shipment stays findable, and naming the row that superseded them.
WITH ranked AS (
  SELECT
    l.ctid,
    ROW_NUMBER() OVER (
      PARTITION BY l."integrationId", l."externalOrderId"
      ORDER BY l."createdAt" ASC, l."id" ASC
    ) AS position,
    FIRST_VALUE(l."id") OVER (
      PARTITION BY l."integrationId", l."externalOrderId"
      ORDER BY l."createdAt" ASC, l."id" ASC
    ) AS kept_id,
    FIRST_VALUE(l."waybillId") OVER (
      PARTITION BY l."integrationId", l."externalOrderId"
      ORDER BY l."createdAt" ASC, l."id" ASC
    ) AS kept_waybill
  FROM "order_sync_logs" l
  WHERE l."status" = 'SUCCESS' AND l."externalOrderId" IS NOT NULL
)
UPDATE "order_sync_logs" AS target
SET
  "status" = 'SKIPPED',
  "errorMessage" =
    'Duplicate ingestion merged by migration 20261119090000_partial_unique_integrity: '
    || 'this integration/order was already ingested successfully as log ' || r.kept_id
    || ' (waybill ' || COALESCE(r.kept_waybill, 'none') || '). '
    || 'The waybill on this row (' || COALESCE(target."waybillId", 'none') || ') is a duplicate shipment.'
FROM ranked r
WHERE target.ctid = r.ctid AND r.position > 1;

-- plan_upgrade_requests: keep the NEWEST pending request, which is the
-- tenant's current intent, and close the older ones. REJECTED with a
-- decisionNote, not deleted: reviewedBy stays NULL because no person reviewed
-- them, and that is the honest record.
WITH ranked AS (
  SELECT
    q.ctid,
    ROW_NUMBER() OVER (
      PARTITION BY q."companyId"
      ORDER BY q."createdAt" DESC, q."id" DESC
    ) AS position,
    FIRST_VALUE(q."id") OVER (
      PARTITION BY q."companyId"
      ORDER BY q."createdAt" DESC, q."id" DESC
    ) AS kept_id
  FROM "plan_upgrade_requests" q
  WHERE q."status" = 'PENDING'
)
UPDATE "plan_upgrade_requests" AS target
SET
  "status" = 'REJECTED',
  "decisionNote" =
    'Closed by migration 20261119090000_partial_unique_integrity: superseded by a newer '
    || 'PENDING request (' || r.kept_id || '). Only one request may await approval at a time.'
FROM ranked r
WHERE target.ctid = r.ctid AND r.position > 1;

-- ── The constraints themselves ──────────────────────────────────────────────

CREATE UNIQUE INDEX IF NOT EXISTS "order_sync_logs_integrationId_externalOrderId_success_key"
  ON "order_sync_logs"("integrationId", "externalOrderId")
  WHERE "status" = 'SUCCESS' AND "externalOrderId" IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS "plan_upgrade_requests_companyId_pending_key"
  ON "plan_upgrade_requests"("companyId")
  WHERE "status" = 'PENDING';
