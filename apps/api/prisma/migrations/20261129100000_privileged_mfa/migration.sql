ALTER TABLE "User"
    ADD COLUMN "mfaSecret" TEXT,
    ADD COLUMN "mfaEnrollmentId" UUID,
    ADD COLUMN "mfaLastStep" INTEGER,
    ADD COLUMN "mfaRecoveryHashes" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    ADD COLUMN "mfaRevision" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "Session" ADD COLUMN "mfaEnrollmentId" UUID;
