const express = require("express");
const prisma = require("../prismaClient");
const adminAuth = require("../middleware/adminAuth");
const ForbiddenError = require("../errors/ForbiddenError");
const BadRequestError = require("../errors/BadRequestError");
const NotFoundError = require("../errors/NotFoundError");

const router = express.Router();
const fields = {
  admin_id: true, username: true, email: true, role: true, isVerified: true,
  approval_status: true, reviewed_by: true, reviewed_at: true, createdAt: true,
};
router.use(adminAuth, (req, res, next) => {
  if (req.admin.role !== "SUPERADMIN") throw new ForbiddenError("SUPERADMIN access required");
  res.set("Cache-Control", "private, no-store");
  next();
});

router.get("/", async (req, res) => {
  const status = req.query.status;
  if (status && !["PENDING", "APPROVED", "REJECTED", "SUSPENDED"].includes(status)) {
    throw new BadRequestError("Invalid approval status");
  }
  const page = Number(req.query.page || 1);
  if (!Number.isSafeInteger(page) || page < 1 || page > 100000) throw new BadRequestError("Invalid page");
  const where = { role: "ADMIN", ...(status ? { approval_status: status } : {}) };
  const [admins, total] = await prisma.$transaction([
    prisma.admin.findMany({ where, select: fields, orderBy: [{ createdAt: "desc" }, { admin_id: "asc" }], skip: (page - 1) * 25, take: 25 }),
    prisma.admin.count({ where }),
  ]);
  res.json({ admins, total, page, limit: 25 });
});

router.patch("/:id", async (req, res) => {
  const status = req.body?.status;
  if (!["APPROVED", "REJECTED", "SUSPENDED"].includes(status)) throw new BadRequestError("Invalid approval decision");
  const updated = await prisma.admin.updateMany({
    where: {
      admin_id: req.params.id,
      role: "ADMIN",
      ...(status === "APPROVED" ? { isVerified: true } : {}),
    },
    data: { approval_status: status, reviewed_by: req.admin.id, reviewed_at: new Date() },
  });
  if (!updated.count) {
    const admin = await prisma.admin.findUnique({ where: { admin_id: req.params.id }, select: { role: true, isVerified: true } });
    if (admin?.role === "ADMIN" && !admin.isVerified && status === "APPROVED") throw new BadRequestError("The applicant must verify their email first");
    throw new NotFoundError("Admin applicant not found");
  }
  res.json({ message: "Admin access updated" });
});

module.exports = router;
