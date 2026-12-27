CREATE TABLE "payment_review" (
  "order_id" TEXT PRIMARY KEY,
  "admin_id" TEXT NOT NULL,
  "reference" VARCHAR(150) NOT NULL,
  "paid" BOOLEAN NOT NULL,
  "reviewed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
