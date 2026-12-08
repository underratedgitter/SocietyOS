-- The maintenance sweep scrubs "pin"/"passUrl" from notifications older than 24 hours every 15 seconds.
-- The outbox drain already removes them when a notification is sent or permanently fails, so this
-- partial index holds only rows still carrying a credential and stays tiny. The sweep repeats the
-- predicate verbatim so the planner can use it instead of scanning the whole table.
-- CONCURRENTLY cannot run in a transaction: keep this file to one statement (see docs/DEPLOYMENT.md).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "Notification_credential_scrub_idx" ON "Notification"("createdAt") WHERE (payload ? 'pin' OR payload ? 'passUrl');
