ALTER TABLE "order"
ADD COLUMN "checkout_key" TEXT,
ADD COLUMN "checkout_cart_id" TEXT,
ADD COLUMN "checkout_cart_version" INTEGER,
ADD COLUMN "payu_txnid" TEXT,
ADD COLUMN "payu_redirect_url" TEXT;

CREATE UNIQUE INDEX "order_customer_id_checkout_key_key" ON "order"("customer_id", "checkout_key");
CREATE UNIQUE INDEX "order_payu_txnid_key" ON "order"("payu_txnid");
CREATE INDEX "order_customer_id_checkout_cart_version_idx" ON "order"("customer_id", "checkout_cart_version");
