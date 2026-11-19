-- Safe idempotent driver-to-dispatch chat retries, delivery receipts,
-- persisted journey-stage linkage, and dispatcher follow-up audit state.
-- All columns are nullable/additive; PostgreSQL permits unlimited NULLs in
-- the unique index so legacy chat history requires no backfill.

ALTER TABLE "driver_chat_messages"
  ADD COLUMN "clientMessageId" TEXT,
  ADD COLUMN "journeyStageLabel" TEXT,
  ADD COLUMN "followUpStatus" TEXT,
  ADD COLUMN "followUpRequestedAt" TIMESTAMP(3),
  ADD COLUMN "followUpRequestedBy" TEXT,
  ADD COLUMN "followUpResolvedAt" TIMESTAMP(3),
  ADD COLUMN "deliveredAt" TIMESTAMP(3);

CREATE UNIQUE INDEX "driver_chat_messages_companyId_driverId_clientMessageId_key"
  ON "driver_chat_messages"("companyId", "driverId", "clientMessageId");
