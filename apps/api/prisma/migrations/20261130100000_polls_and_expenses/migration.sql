-- CreateEnum
CREATE TYPE "PollAudience" AS ENUM ('SOCIETY', 'BUILDING', 'OWNERS');

-- CreateEnum
CREATE TYPE "PollMode" AS ENUM ('SINGLE', 'MULTIPLE');

-- CreateTable
CREATE TABLE "polls" (
    "id" UUID NOT NULL,
    "society_id" UUID NOT NULL,
    "building_id" UUID,
    "question" TEXT NOT NULL,
    "options" TEXT[],
    "mode" "PollMode" NOT NULL,
    "audience" "PollAudience" NOT NULL,
    "live_results" BOOLEAN NOT NULL DEFAULT false,
    "opens_at" TIMESTAMPTZ(6) NOT NULL,
    "closes_at" TIMESTAMPTZ(6) NOT NULL,
    "closed_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "polls_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "poll_votes" (
    "poll_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "choices" INTEGER[],

    CONSTRAINT "poll_votes_pkey" PRIMARY KEY ("poll_id","user_id")
);

-- CreateTable
CREATE TABLE "society_expenses" (
    "id" UUID NOT NULL,
    "society_id" UUID NOT NULL,
    "category" TEXT NOT NULL,
    "amount_minor" INTEGER NOT NULL,
    "expense_date" DATE NOT NULL,
    "vendor" TEXT NOT NULL,
    "notes" TEXT,
    "receipt_reference" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "society_expenses_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "polls_society_id_created_at_id_idx" ON "polls"("society_id", "created_at", "id");

-- CreateIndex
CREATE INDEX "polls_building_id_idx" ON "polls"("building_id");

-- CreateIndex
CREATE INDEX "poll_votes_user_id_idx" ON "poll_votes"("user_id");

-- CreateIndex
CREATE INDEX "society_expenses_society_id_expense_date_id_idx" ON "society_expenses"("society_id", "expense_date", "id");

-- AddForeignKey
ALTER TABLE "polls" ADD CONSTRAINT "polls_society_id_fkey" FOREIGN KEY ("society_id") REFERENCES "Society"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "polls" ADD CONSTRAINT "polls_building_id_fkey" FOREIGN KEY ("building_id") REFERENCES "Building"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "poll_votes" ADD CONSTRAINT "poll_votes_poll_id_fkey" FOREIGN KEY ("poll_id") REFERENCES "polls"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "poll_votes" ADD CONSTRAINT "poll_votes_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "society_expenses" ADD CONSTRAINT "society_expenses_society_id_fkey" FOREIGN KEY ("society_id") REFERENCES "Society"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Protect the voting window and the structure of persisted poll data.
ALTER TABLE "polls" ADD CONSTRAINT "polls_window_check" CHECK ("closes_at" > "opens_at");
ALTER TABLE "polls" ADD CONSTRAINT "polls_audience_check" CHECK (("audience" = 'BUILDING') = ("building_id" IS NOT NULL));
ALTER TABLE "polls" ALTER COLUMN "options" SET NOT NULL;
ALTER TABLE "polls" ADD CONSTRAINT "polls_options_check" CHECK (cardinality("options") BETWEEN 2 AND 10);
ALTER TABLE "poll_votes" ALTER COLUMN "choices" SET NOT NULL;
ALTER TABLE "poll_votes" ADD CONSTRAINT "poll_votes_choices_check" CHECK (cardinality("choices") BETWEEN 1 AND 10);
ALTER TABLE "society_expenses" ADD CONSTRAINT "society_expenses_positive_amount_check" CHECK ("amount_minor" > 0);
