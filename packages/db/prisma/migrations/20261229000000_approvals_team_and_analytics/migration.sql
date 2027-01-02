-- CreateEnum
CREATE TYPE "ApprovalStatus" AS ENUM ('NONE', 'PENDING', 'APPROVED', 'REJECTED');

-- CreateEnum
CREATE TYPE "MemberRole" AS ENUM ('EDITOR', 'REVIEWER');

-- AlterTable
ALTER TABLE "analytics_snapshots" ADD COLUMN     "external_post_id" TEXT,
ADD COLUMN     "post_id" TEXT,
ALTER COLUMN "account_id" DROP NOT NULL;

-- AlterTable
ALTER TABLE "posts" ADD COLUMN     "approval_at" TIMESTAMPTZ(3),
ADD COLUMN     "approval_by" TEXT,
ADD COLUMN     "approval_note" TEXT,
ADD COLUMN     "approval_status" "ApprovalStatus" NOT NULL DEFAULT 'NONE';

-- CreateTable
CREATE TABLE "post_events" (
    "id" TEXT NOT NULL,
    "post_id" TEXT NOT NULL,
    "actor" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "detail" TEXT,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "post_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "members" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "role" "MemberRole" NOT NULL,
    "token_hash" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "members_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "post_events_post_id_created_at_idx" ON "post_events"("post_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "members_name_key" ON "members"("name");

-- CreateIndex
CREATE UNIQUE INDEX "members_token_hash_key" ON "members"("token_hash");

-- CreateIndex
CREATE INDEX "analytics_snapshots_captured_at_idx" ON "analytics_snapshots"("captured_at");

-- CreateIndex
CREATE INDEX "analytics_snapshots_post_id_platform_captured_at_idx" ON "analytics_snapshots"("post_id", "platform", "captured_at");

-- AddForeignKey
ALTER TABLE "post_events" ADD CONSTRAINT "post_events_post_id_fkey" FOREIGN KEY ("post_id") REFERENCES "posts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "analytics_snapshots" ADD CONSTRAINT "analytics_snapshots_post_id_fkey" FOREIGN KEY ("post_id") REFERENCES "posts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

