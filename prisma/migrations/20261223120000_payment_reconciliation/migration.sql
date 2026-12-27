ALTER TABLE "order"
ADD COLUMN "payment_next_check_at" TIMESTAMP(3),
ADD COLUMN "payment_check_attempts" INTEGER NOT NULL DEFAULT 0;

CREATE INDEX "order_payment_method_status_payment_next_check_at_idx"
ON "order"("payment_method", "status", "payment_next_check_at");
