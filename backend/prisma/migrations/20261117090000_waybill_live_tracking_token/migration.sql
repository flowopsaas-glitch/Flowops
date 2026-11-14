-- waybills: persist the token behind a customer's live tracking link.
--
-- WHAT IS BROKEN TODAY
--
-- `LiveTrackingLinkService.generateLink` mints a token, writes it with
--
--     prisma.waybill.update({ data: { liveTrackingToken: token } as any })
--
-- and logs "Live tracking link generated: <trackingNumber> → <url>". The column
-- has never existed: it is not in schema.prisma and no migration ever created
-- it. The `as any` is what hid that — it silences the client-side type error
-- Prisma would otherwise have raised, leaving only the runtime failure.
--
-- So, in order:
--
--   1. The update throws `Unknown argument 'liveTrackingToken'`. The caller is
--      a controller action with no try/catch, so generating a link returns a
--      500 rather than a link.
--   2. `getTrackingData(token)` reads the same non-existent column
--      (`where: { liveTrackingToken: token } as any`), so the public tracking
--      page can never resolve a waybill even if a token were handed out.
--
-- GET /dispatch/live/:token is @Public() — it is the link a customer taps. It
-- has never once worked.
--
-- WHY A COLUMN AND NOT A REMOVAL
--
-- The link is a product feature with a controller, a service and a public
-- route already wired. The missing piece is storage, so this adds it. The
-- alternative — deleting the feature — is a product decision, not a bug fix.
--
-- SAFETY
--
-- - Additive and nullable: every existing row gets NULL and nothing is
--   rewritten, so this is safe to apply to a live table.
-- - UNIQUE, not merely indexed: a token must resolve to exactly one parcel.
--   A duplicate would silently show one customer another customer's delivery,
--   which is worse than a 404. NULLs do not collide under a unique index, so
--   waybills without a link are unaffected.
-- - No backfill: tokens are generated on demand, and a link generated before
--   this migration could never have been persisted anyway.

ALTER TABLE "waybills" ADD COLUMN IF NOT EXISTS "liveTrackingToken" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS "waybills_liveTrackingToken_key"
  ON "waybills"("liveTrackingToken");
