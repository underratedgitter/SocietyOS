-- These indexes are declared in prisma/schema.prisma but were missing from the migration
-- history, so fresh deployments did not have them. Add them without changing behaviour.
CREATE INDEX "VisitorPassCredential_credentialHash_idx" ON "VisitorPassCredential"("credentialHash");
CREATE INDEX "poll_votes_poll_id_user_id_idx" ON "poll_votes"("poll_id", "user_id");
