ALTER TABLE "SocietyMembership"
  ADD COLUMN "requestedFlatId" UUID REFERENCES "Flat"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  ADD COLUMN "requestedRelationship" "FlatRelationship";

CREATE TABLE "PlatformAdminInvite" (
  "id" UUID NOT NULL PRIMARY KEY,
  "email" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "tokenHash" TEXT NOT NULL,
  "expiresAt" TIMESTAMPTZ(6) NOT NULL,
  "consumedAt" TIMESTAMPTZ(6)
);
CREATE UNIQUE INDEX "PlatformAdminInvite_email_key" ON "PlatformAdminInvite"("email");
CREATE UNIQUE INDEX "PlatformAdminInvite_tokenHash_key" ON "PlatformAdminInvite"("tokenHash");
ALTER TABLE "PlatformAdminInvite" ENABLE ROW LEVEL SECURITY;
CREATE POLICY platform_admin_invites ON "PlatformAdminInvite" FOR ALL
  USING (societyos_rls_bypass()) WITH CHECK (societyos_rls_bypass());

ALTER TABLE "AccessEvent"
  ADD COLUMN "backfilledAt" TIMESTAMPTZ(6),
  ADD COLUMN "backfilledByUserId" UUID;
CREATE UNIQUE INDEX "AccessEvent_backfill_request_key" ON "AccessEvent"("societyId", "requestId")
  WHERE "backfilledAt" IS NOT NULL;
