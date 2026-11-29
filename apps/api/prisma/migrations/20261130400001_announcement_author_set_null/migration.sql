-- Erasing an administrator must not delete the society's announcements.
ALTER TABLE "announcements" DROP CONSTRAINT "announcements_author_id_fkey";
ALTER TABLE "announcements" ALTER COLUMN "author_id" DROP NOT NULL;
ALTER TABLE "announcements" ADD CONSTRAINT "announcements_author_id_fkey"
    FOREIGN KEY ("author_id") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
