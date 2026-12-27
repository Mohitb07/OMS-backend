CREATE TYPE "admin_approval_status" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'SUSPENDED');
ALTER TABLE "admin"
ADD COLUMN "approval_status" "admin_approval_status" NOT NULL DEFAULT 'PENDING',
ADD COLUMN "reviewed_by" TEXT,
ADD COLUMN "reviewed_at" TIMESTAMP(3);

-- Previously self-selected roles cannot be trusted.
UPDATE "admin" SET "role" = 'ADMIN';
