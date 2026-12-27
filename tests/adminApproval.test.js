const { test } = require("node:test");
const assert = require("node:assert/strict");
const jwt = require("jsonwebtoken");
const prisma = require("../prismaClient");
const adminAuth = require("../middleware/adminAuth");
const { login } = require("../controllers/adminAuthController");
const bcrypt = require("bcrypt");

test("admin access uses current database approval and role rather than token claims", async () => {
  const original = prisma.admin.findUnique;
  const secret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = "test-only-secret";
  let admin = { admin_id: "a", role: "ADMIN", isVerified: true, approval_status: "PENDING" };
  prisma.admin.findUnique = async () => admin;
  const token = jwt.sign({ sub: "a", type: "admin", role: "SUPERADMIN" }, process.env.JWT_SECRET);
  const request = () => ({ headers: { authorization: `Bearer ${token}` } });
  try {
    for (const status of ["PENDING", "REJECTED", "SUSPENDED"]) {
      admin.approval_status = status;
      await assert.rejects(adminAuth(request(), {}, () => assert.fail("Unapproved request allowed")), /not approved/);
    }
    admin.approval_status = "APPROVED";
    const req = request();
    await adminAuth(req, {}, () => {});
    assert.equal(req.admin.role, "ADMIN");
    admin.isVerified = false;
    await assert.rejects(adminAuth(request(), {}, () => assert.fail("Unverified request allowed")), /not approved/);
  } finally {
    prisma.admin.findUnique = original;
    if (secret === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = secret;
  }
});

test("verified pending admin cannot obtain a login token", async () => {
  const original = prisma.admin.findUnique;
  const compare = bcrypt.compare;
  prisma.admin.findUnique = async () => ({ isVerified: true, approval_status: "PENDING", password: "hash" });
  bcrypt.compare = async () => true;
  try {
    await assert.rejects(login({ body: { email: "a@example.invalid", password: "password" } }, {}, () => {}), /awaiting approval/);
  } finally {
    prisma.admin.findUnique = original;
    bcrypt.compare = compare;
  }
});
