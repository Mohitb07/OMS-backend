const { test } = require("node:test");
const assert = require("node:assert/strict");
const { reconcilePendingPayments, nextDelay } = require("../services/paymentReconciliationJob");

test("reconciliation claims due payments and skips orders claimed by another worker", async () => {
  const now = new Date("2026-12-23T12:00:00Z");
  const createdAt = new Date(now.getTime() - 10 * 60_000);
  const orders = [
    { order_id: "claimed", createdAt, payment_check_attempts: 0 },
    { order_id: "other-worker", createdAt, payment_check_attempts: 1 },
    { order_id: "next", createdAt, payment_check_attempts: 2 },
  ];
  const verified = [];
  const db = { order: {
    findMany: async ({ where, take }) => {
      assert.equal(where.status, "pending");
      assert.deepEqual(where.payu_txnid, { not: null });
      assert.equal(take, 25);
      return orders;
    },
    updateMany: async ({ where, data }) => {
      assert.equal(where.status, "pending");
      if (data.cod_review_requested_at) {
        assert.equal(where.cod_review_requested_at, null);
        assert.equal(where.createdAt.lte.getTime(), now.getTime() - 86400000);
        return { count: 0 };
      }
      assert.equal(data.payment_check_attempts.increment, 1);
      assert(data.payment_next_check_at > now);
      return { count: where.order_id === "other-worker" ? 0 : 1 };
    },
    count: async () => 0,
  } };
  await reconcilePendingPayments({ db, now, verify: async order => {
    verified.push(order.order_id);
    if (order.order_id === "claimed") throw Error("temporary error");
    return { status: "cancelled" };
  }, logger: { error() {}, warn() {} } });
  assert.deepEqual(verified, ["claimed", "next"]);
});

test("retry intervals increase but are bounded", () => {
  assert.equal(nextDelay(0), 300_000);
  assert.equal(nextDelay(1), 600_000);
  assert.equal(nextDelay(100), 3_600_000);
});
