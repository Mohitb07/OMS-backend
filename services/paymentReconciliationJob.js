const prisma = require("../prismaClient");
const { reconcilePayment } = require("../controllers/orderController");

const MINUTE = 60_000;
const INTERVAL = 5 * MINUTE;
const MAX_DELAY = 60 * MINUTE;
const configuredMinutes = Number(process.env.PAYU_REVIEW_AFTER_MINUTES);
const REVIEW_AFTER = Number.isSafeInteger(configuredMinutes) && configuredMinutes > 0 && configuredMinutes <= 525600
  ? configuredMinutes * MINUTE : 24 * 60 * MINUTE;
const BATCH_SIZE = 25;

function nextDelay(attempts) {
  return Math.min(MAX_DELAY, INTERVAL * 2 ** Math.min(attempts, 4));
}

async function reconcilePendingPayments({ db = prisma, verify = reconcilePayment, now = new Date(), logger = console } = {}) {
  const cutoff = new Date(now.getTime() - INTERVAL);
  // Escalate even when PayU is unreachable, the next retry is delayed, or the reference is missing.
  await db.order.updateMany({
    where: {
      payment_method: "card", status: "pending", cod_review_requested_at: null,
      createdAt: { lte: new Date(now.getTime() - REVIEW_AFTER) },
    },
    data: { cod_review_requested_at: now },
  });
  const eligible = {
    payment_method: "card",
    status: "pending",
    payu_txnid: { not: null },
    createdAt: { lte: cutoff },
    OR: [{ payment_next_check_at: null }, { payment_next_check_at: { lte: now } }],
  };
  const orders = await db.order.findMany({
    where: eligible,
    orderBy: [{ payment_next_check_at: { sort: "asc", nulls: "first" } }, { createdAt: "asc" }, { order_id: "asc" }],
    take: BATCH_SIZE,
  });
  for (const order of orders) {
    // Database claim prevents other OMS instances from checking the same batch.
    const claim = await db.order.updateMany({
      where: { ...eligible, order_id: order.order_id },
      data: {
        payment_next_check_at: new Date(now.getTime() + nextDelay(order.payment_check_attempts)),
        payment_check_attempts: { increment: 1 },
      },
    });
    if (!claim.count) continue;
    try {
      await verify(order);
    } catch (error) {
      logger.error("[payment-reconciliation] Verification failed:", order.order_id, error.code || error.name);
    }
  }

  const legacyCount = await db.order.count({
    where: { payment_method: "card", status: "pending", payu_txnid: null },
  });
  if (legacyCount) logger.warn("[payment-reconciliation] Pending legacy orders require manual review:", legacyCount);
}

function startPaymentReconciliation() {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await reconcilePendingPayments();
    } catch (error) {
      console.error("[payment-reconciliation] Job failed:", error.code || error.name);
    } finally {
      running = false;
    }
  };
  void tick();
  const timer = setInterval(tick, INTERVAL);
  timer.unref();
  return timer;
}

module.exports = { reconcilePendingPayments, startPaymentReconciliation, nextDelay };
