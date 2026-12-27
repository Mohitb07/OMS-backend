const router = require("express").Router();
const prisma = require("../prismaClient");
const adminAuth = require("../middleware/adminAuth");
const { reconcilePayment, resolveReviewedPayment } = require("../controllers/orderController");

const queue = { payment_method: "card", status: "pending", cod_review_requested_at: { not: null } };
router.use(adminAuth, (req, res, next) => {
  res.set("Cache-Control", "private, no-store");
  next();
});

router.get("/", async (req, res) => {
  const page = Number(req.query.page || 1);
  if (!Number.isSafeInteger(page) || page < 1 || page > 100000) return res.sendStatus(400);
  const [orders, total] = await prisma.$transaction([
    prisma.order.findMany({
      where: queue, select: { order_id: true, payu_txnid: true, order_amount: true, createdAt: true },
      orderBy: [{ createdAt: "asc" }, { order_id: "asc" }], skip: (page - 1) * 10, take: 10,
    }),
    prisma.order.count({ where: queue }),
  ]);
  res.json({ orders, total });
});

router.post("/:id", async (req, res) => {
  const order = await prisma.order.findFirst({ where: { ...queue, order_id: req.params.id } });
  if (!order) return res.sendStatus(409);
  const { decision, reference } = req.body;
  if (!["verify", "paid", "failed"].includes(decision)) return res.sendStatus(400);
  if (decision !== "verify") {
    if (req.admin.role !== "SUPERADMIN") return res.sendStatus(403);
    if (typeof reference !== "string" || !reference.trim() || reference.length > 150) return res.sendStatus(400);
  }
  const verified = await reconcilePayment(order);
  if (decision === "verify" || verified.status !== "pending") return res.json({ status: verified.status });
  const changed = await resolveReviewedPayment(order, decision === "paid", req.admin.id, reference.trim());
  if (!changed) return res.sendStatus(409);
  res.json({ status: decision === "paid" ? "processing" : "cancelled" });
});

module.exports = router;
