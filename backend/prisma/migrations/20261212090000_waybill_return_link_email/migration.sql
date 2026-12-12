-- waybills: record that the return link has been emailed, and hold a short claim while it is sent.
--
-- WHAT IS BROKEN TODAY
--
-- The recipient's delivery email carries the return link. Every notification for a DELIVERED
-- waybill rebuilds that email, so a second DELIVERED notification (a repeated status write, a
-- re-captured POD) sends the link again with no record that it already went. Nothing marks the
-- link as sent, and nothing stops two sends racing each other.
--
-- WHAT THIS ADDS
--
-- - `returnLinkEmailedAt`: when the provider accepted the delivery email carrying the link. Once
--   set, the automatic send never includes the link again. A staff reissue still can.
-- - `returnLinkClaimedUntil`: a lease held while one automatic send is in flight. A send that
--   loses the claim goes out without the link. The lease expires, so a crashed send cannot hold
--   the waybill for ever.
--
-- SAFETY
--
-- - Additive and nullable. No row is rewritten, no default is set, and no backfill is done. A
--   parcel delivered before this migration has no marker, so the first DELIVERED notification
--   after deploy can still send its link. That is the behaviour before this migration, not a new
--   exposure.
-- - Delivery is at-least-once. The email provider takes no idempotency key, so a crash after the
--   provider accepts and before this row is written can send the link twice. The link is the same
--   token either way, so the duplicate grants nothing new.

ALTER TABLE "waybills" ADD COLUMN "returnLinkEmailedAt" TIMESTAMP(3);
ALTER TABLE "waybills" ADD COLUMN "returnLinkClaimedUntil" TIMESTAMP(3);
