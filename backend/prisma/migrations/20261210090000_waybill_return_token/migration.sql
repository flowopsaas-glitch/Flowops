-- waybills: a return capability separate from the live-tracking token.
--
-- WHAT IS BROKEN TODAY
--
-- `liveTrackingToken` is one column with two jobs. It is the token in the
-- customer's tracking SMS (GET /dispatch/live/:token, public), and it is also
-- the token that OPENS A RETURN (POST /returns-portal/initiate, public). So
-- whoever received the tracking message could also open a return on that
-- parcel. A tracking message is a notification, not an authorisation, and it
-- should not carry the power to act.
--
-- WHY A SECOND COLUMN
--
-- Each capability gets its own token, so compromising one does not grant the
-- other. Tokens are random, unique, and never printed alongside the tracking
-- number. The tracking token is untouched.
--
-- SAFETY
--
-- - Additive and nullable. Nothing is rewritten and no row changes.
-- - UNIQUE, so a return token resolves to exactly one parcel. NULLs do not
--   collide under a unique index.
-- - NO BACKFILL, on purpose. Copying liveTrackingToken into returnToken would
--   keep the old coupling for every existing row. The consequence is that a
--   return link printed or sent before this migration stops resolving until it
--   is reissued through the authenticated staff route. That is a rollout
--   decision, recorded in the evidence matrix. It is not hidden here.

ALTER TABLE "waybills" ADD COLUMN "returnToken" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS "waybills_returnToken_key"
  ON "waybills"("returnToken");
