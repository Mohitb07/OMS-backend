const jwt = require("jsonwebtoken");
const UnauthorizedError = require("../errors/UnauthorizedError");
const ForbiddenError = require("../errors/ForbiddenError");
const prisma = require("../prismaClient");

module.exports = async (req, res, next) => {
  const authHeader = req.headers["authorization"];
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    throw new UnauthorizedError("Missing or invalid Authorization header");
  }

  const token = authHeader.substring("Bearer ".length);

  let decoded;
  try {
    decoded = jwt.verify(token, process.env.JWT_SECRET);

    if (decoded.type !== "admin" || !["ADMIN", "SUPERADMIN"].includes(decoded.role)) {
      throw new ForbiddenError("Access denied: Admin role required");
    }

  } catch (err) {
    if (err instanceof ForbiddenError || err instanceof UnauthorizedError) {
      throw err;
    }
    if (err.name === "TokenExpiredError") {
      throw new UnauthorizedError("Admin token expired");
    }
    throw new UnauthorizedError("Invalid admin token");
  }
  const admin = await prisma.admin.findUnique({
    where: { admin_id: decoded.sub },
    select: { admin_id: true, email: true, username: true, role: true, isVerified: true, approval_status: true },
  });
  if (!admin || !admin.isVerified || admin.approval_status !== "APPROVED") {
    throw new UnauthorizedError("Admin access is not approved");
  }
  req.admin = { ...admin, id: admin.admin_id };
  req.user = req.admin;
  next();
};
