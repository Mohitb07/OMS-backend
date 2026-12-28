-- CreateEnum
CREATE TYPE "review_summary_status" AS ENUM ('READY', 'NOT_FOUND', 'FAILED');

-- CreateTable
CREATE TABLE "productreviewsummary" (
    "product_id" TEXT NOT NULL,
    "search_query" VARCHAR(300),
    "summary" VARCHAR(1200),
    "pros" JSONB,
    "cons" JSONB,
    "sources" JSONB,
    "model" VARCHAR(120),
    "status" "review_summary_status" NOT NULL DEFAULT 'NOT_FOUND',
    "fetched_at" TIMESTAMP(3),
    "expires_at" TIMESTAMP(3),
    "last_error" VARCHAR(500),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "productreviewsummary_pkey" PRIMARY KEY ("product_id")
);

-- CreateIndex
CREATE INDEX "productreviewsummary_status_expires_at_idx" ON "productreviewsummary"("status", "expires_at");

-- AddForeignKey
ALTER TABLE "productreviewsummary" ADD CONSTRAINT "productreviewsummary_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "product"("product_id") ON DELETE CASCADE ON UPDATE CASCADE;
