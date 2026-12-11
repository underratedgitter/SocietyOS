-- Retention deletes (MaintenanceService) range-scan "createdAt" across every society.
-- CONCURRENTLY avoids a write lock on a table that is written continuously. It cannot run inside a
-- transaction, so this file must contain exactly one statement. If a build is interrupted it leaves
-- an INVALID index; drop it and re-run (see docs/DEPLOYMENT.md).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "SecurityAlert_createdAt_idx" ON "SecurityAlert"("createdAt");
