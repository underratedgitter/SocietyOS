-- One ballot per flat. Ballots were unique per voter, so every member of a flat could vote.
-- A ballot now belongs to the flat it was cast for; a later vote from a housemate replaces it.
ALTER TABLE "poll_votes" ADD COLUMN "flat_id" UUID;

-- Assign each existing ballot to one of the voter's flats in the poll's society, preferring a
-- current membership, then the poll's building, then an owner for owners-only polls. Where
-- housemates already voted twice for one flat, the first ballot keeps the flat and the others
-- stay unassigned (NULL): no ballot is deleted, and they still count in the results.
WITH candidates AS (
  SELECT DISTINCT ON (v."id") v."id" AS vote_id, v."poll_id", m."flatId" AS flat_id
  FROM "poll_votes" v
  JOIN "polls" p ON p."id" = v."poll_id"
  JOIN "ResidentFlatMembership" m ON m."userId" = v."user_id"
  JOIN "Flat" f ON f."id" = m."flatId"
  JOIN "Building" b ON b."id" = f."buildingId" AND b."societyId" = p."society_id"
  ORDER BY v."id",
    (m."endedAt" IS NULL) DESC,
    (p."building_id" IS NOT NULL AND b."id" = p."building_id") DESC,
    (p."audience" = 'OWNERS' AND m."relationship" = 'OWNER') DESC,
    m."createdAt", m."flatId"
), ranked AS (
  SELECT vote_id, flat_id, row_number() OVER (PARTITION BY poll_id, flat_id ORDER BY vote_id) AS rank
  FROM candidates
)
UPDATE "poll_votes" v SET "flat_id" = r.flat_id
FROM ranked r
WHERE r.rank = 1 AND v."id" = r.vote_id;

-- A voter can hold one ballot per flat, so uniqueness moves from the voter to the flat.
DROP INDEX "poll_votes_poll_id_user_id_key";
CREATE UNIQUE INDEX "poll_votes_poll_id_flat_id_key" ON "poll_votes"("poll_id", "flat_id") WHERE "flat_id" IS NOT NULL;

-- CreateIndex
CREATE INDEX "poll_votes_flat_id_idx" ON "poll_votes"("flat_id");

-- AddForeignKey
ALTER TABLE "poll_votes" ADD CONSTRAINT "poll_votes_flat_id_fkey" FOREIGN KEY ("flat_id") REFERENCES "Flat"("id") ON DELETE SET NULL ON UPDATE CASCADE;
