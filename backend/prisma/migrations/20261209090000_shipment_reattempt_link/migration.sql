-- A failed-delivery reattempt is a NEW shipment, linked to the shipment it retries.
--
-- Before this, a reattempt reopened the waybill in place. The failed shipment's
-- history and the new trip were the same row, so cost, POD and "who failed this
-- parcel" could not be told apart per attempt.
--
-- Both columns are nullable and additive: every existing shipment is not a
-- reattempt, and `NULL` means exactly that. No backfill and no rewrite of the
-- table.
ALTER TABLE "shipments" ADD COLUMN "reattemptOfId" TEXT;
ALTER TABLE "shipments" ADD COLUMN "reattemptReason" TEXT;

-- ON DELETE RESTRICT: a shipment that a reattempt points at cannot be deleted
-- out from under it. Deleting history is not a reattempt's decision.
--
-- Added as one validated ADD CONSTRAINT, not NOT VALID followed by VALIDATE. The
-- rehearsal model in scripts/migrate-rehearsal.mjs folds ADD CONSTRAINT into the
-- schema it checks, and it has no form for VALIDATE CONSTRAINT. Changing that
-- tooling is a separate reviewed change. The cost of this form: validation scans
-- "shipments" while holding SHARE ROW EXCLUSIVE, so writes to that table wait for
-- the scan. Every existing row has a NULL link, so the scan can only pass. The
-- window is bounded by the table size and must be measured on a scratch
-- rehearsal before any production run.
ALTER TABLE "shipments" ADD CONSTRAINT "shipments_reattemptOfId_fkey"
  FOREIGN KEY ("reattemptOfId") REFERENCES "shipments"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- Deliberately no index on "reattemptOfId". A plain CREATE INDEX blocks writes
-- on shipments for the whole build, and Prisma migration files run in one
-- transaction, where CREATE INDEX CONCURRENTLY cannot run. Reattempt chains are
-- short, and the lookup that needs the link is per-waybill, already served by
-- the waybill index. A concurrent index belongs in a separate operator step if
-- the volume ever needs it.
--
-- No RLS change: the new columns sit on a table whose tenant policy already keys
-- on "companyId". The link is checked in the application to point at the same
-- tenant and the same waybill.
