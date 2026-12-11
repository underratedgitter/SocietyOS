-- Self-registration creates a PENDING_APPROVAL membership. Remember which flat was requested so
-- an administrator can approve or reject the request without asking the resident again.
ALTER TABLE "SocietyMembership" ADD COLUMN "requestedFlatId" UUID;
ALTER TABLE "SocietyMembership" ADD COLUMN "requestedRelationship" "FlatRelationship";

ALTER TABLE "SocietyMembership" ADD CONSTRAINT "SocietyMembership_requestedFlatId_fkey"
    FOREIGN KEY ("requestedFlatId") REFERENCES "Flat"("id") ON DELETE SET NULL ON UPDATE CASCADE;
