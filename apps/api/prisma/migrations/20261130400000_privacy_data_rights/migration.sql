ALTER TYPE "MembershipStatus" ADD VALUE IF NOT EXISTS 'PENDING_APPROVAL';

BEGIN;
-- DropForeignKey
ALTER TABLE "VisitorPass" DROP CONSTRAINT "VisitorPass_hostUserId_fkey";

-- DropForeignKey
ALTER TABLE "poll_votes" DROP CONSTRAINT "poll_votes_user_id_fkey";

-- AlterTable
ALTER TABLE "VisitorPass" ALTER COLUMN "hostUserId" DROP NOT NULL;

-- AlterTable
ALTER TABLE "DeviceEvent" ADD COLUMN     "anonymizedAt" TIMESTAMPTZ(6);

-- AlterTable
ALTER TABLE "biometric_templates" ALTER COLUMN "enrolled_by" DROP NOT NULL;

-- AlterTable
ALTER TABLE "poll_votes" DROP CONSTRAINT "poll_votes_pkey",
ADD COLUMN     "id" UUID NOT NULL DEFAULT gen_random_uuid(),
ALTER COLUMN "user_id" DROP NOT NULL,
ADD CONSTRAINT "poll_votes_pkey" PRIMARY KEY ("id");
ALTER TABLE "poll_votes" ALTER COLUMN "id" DROP DEFAULT;

-- CreateTable
CREATE TABLE "PrivacyAcknowledgement" (
    "userId" UUID NOT NULL,
    "societyId" UUID NOT NULL,
    "version" TEXT NOT NULL,
    "acceptedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PrivacyAcknowledgement_pkey" PRIMARY KEY ("userId","version")
);

-- CreateTable
CREATE TABLE "BiometricConsent" (
    "societyId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "version" TEXT NOT NULL,
    "grantedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "withdrawnAt" TIMESTAMPTZ(6),

    CONSTRAINT "BiometricConsent_pkey" PRIMARY KEY ("societyId","userId")
);

-- CreateTable
CREATE TABLE "RetiredBiometricIdentity" (
    "societyId" UUID NOT NULL,
    "deviceUserId" TEXT NOT NULL,

    CONSTRAINT "RetiredBiometricIdentity_pkey" PRIMARY KEY ("societyId","deviceUserId")
);

-- CreateTable
CREATE TABLE "ErasureRequest" (
    "id" UUID NOT NULL,
    "userId" UUID,
    "societyId" UUID,
    "requestedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "eligibleAt" TIMESTAMPTZ(6) NOT NULL,
    "approvedAt" TIMESTAMPTZ(6),
    "completedAt" TIMESTAMPTZ(6),

    CONSTRAINT "ErasureRequest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AccessEventDailyTotal" (
    "societyId" UUID NOT NULL,
    "day" DATE NOT NULL,
    "decision" "AccessDecision" NOT NULL,
    "count" BIGINT NOT NULL,

    CONSTRAINT "AccessEventDailyTotal_pkey" PRIMARY KEY ("societyId","day","decision")
);

-- CreateIndex
CREATE INDEX "BiometricConsent_userId_idx" ON "BiometricConsent"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "ErasureRequest_userId_key" ON "ErasureRequest"("userId");

-- CreateIndex
CREATE INDEX "DeviceEvent_anonymizedAt_occurredAt_idx" ON "DeviceEvent"("anonymizedAt", "occurredAt");

-- CreateIndex
CREATE INDEX "AccessEvent_requestedAt_idx" ON "AccessEvent"("requestedAt");

-- CreateIndex
CREATE UNIQUE INDEX "poll_votes_poll_id_user_id_key" ON "poll_votes"("poll_id", "user_id") WHERE "user_id" IS NOT NULL;

-- Backfill explicit consent records for any existing enrolled biometric templates
INSERT INTO "BiometricConsent" ("societyId", "userId", "version", "grantedAt")
SELECT DISTINCT ON (society_id, user_id) society_id, user_id, '2026-11-30-biometric-1', consent_given_at
FROM "biometric_templates"
ORDER BY society_id, user_id, consent_given_at ASC
ON CONFLICT ("societyId", "userId") DO NOTHING;

-- AddForeignKey
ALTER TABLE "VisitorPass" ADD CONSTRAINT "VisitorPass_hostUserId_fkey" FOREIGN KEY ("hostUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "poll_votes" ADD CONSTRAINT "poll_votes_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PrivacyAcknowledgement" ADD CONSTRAINT "PrivacyAcknowledgement_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BiometricConsent" ADD CONSTRAINT "BiometricConsent_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ErasureRequest" ADD CONSTRAINT "ErasureRequest_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Keep evidence tables append-only while allowing transaction-scoped DPDP anonymization and retention purges.
CREATE OR REPLACE FUNCTION societyos_reject_mutation() RETURNS trigger AS $$
BEGIN
  IF current_setting('societyos.dpdp_redaction', true) = 'on' THEN
    IF TG_TABLE_NAME = 'AuditLog' THEN
      IF TG_OP = 'UPDATE'
         AND NEW."societyId" IS NOT DISTINCT FROM OLD."societyId"
         AND NEW.action = OLD.action
         AND NEW."entityType" = OLD."entityType"
         AND NEW."createdAt" = OLD."createdAt"
         AND NEW.meta = '{"subject": "[Erased]"}'::jsonb THEN
        RETURN NEW;
      END IF;
    ELSIF TG_TABLE_NAME = 'AccessEvent' THEN
      IF TG_OP = 'DELETE' THEN
        RETURN OLD;
      ELSIF TG_OP = 'UPDATE'
         AND NEW."societyId" = OLD."societyId"
         AND NEW.decision = OLD.decision
         AND NEW."reasonCode" = OLD."reasonCode"
         AND NEW."requestedAt" = OLD."requestedAt"
         AND (NEW.meta = '{"subject": "[Erased]"}'::jsonb OR NEW."passId" IS NULL) THEN
        RETURN NEW;
      END IF;
    ELSIF TG_TABLE_NAME = 'DeviceEvent' THEN
      IF TG_OP = 'UPDATE'
         AND NEW."deviceId" = OLD."deviceId"
         AND NEW.type = OLD.type
         AND NEW."occurredAt" = OLD."occurredAt"
         AND NEW.payload = '{}'::jsonb
         AND NEW."anonymizedAt" IS NOT NULL THEN
        RETURN NEW;
      END IF;
    END IF;
  END IF;
  RAISE EXCEPTION 'APPEND_ONLY_TABLE: % rows cannot be updated or deleted', TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;

COMMIT;
