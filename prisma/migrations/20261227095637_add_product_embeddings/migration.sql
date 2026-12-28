-- Enable pgvector extension
CREATE EXTENSION IF NOT EXISTS vector;

-- CreateEnum
CREATE TYPE "embedding_status" AS ENUM ('PENDING', 'READY', 'FAILED');

-- CreateTable
CREATE TABLE "productembedding" (
    "product_id" TEXT NOT NULL,
    "embedding" vector(384),
    "content_hash" VARCHAR(64) NOT NULL,
    "model" VARCHAR(120) NOT NULL,
    "status" "embedding_status" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_retry_at" TIMESTAMP(3),
    "last_error" VARCHAR(500),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "productembedding_pkey" PRIMARY KEY ("product_id")
);

-- CreateIndex
CREATE INDEX "productembedding_status_next_retry_at_idx" ON "productembedding"("status", "next_retry_at");

-- AddForeignKey
ALTER TABLE "productembedding" ADD CONSTRAINT "productembedding_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "product"("product_id") ON DELETE CASCADE ON UPDATE CASCADE;
