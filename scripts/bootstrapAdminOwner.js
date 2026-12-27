require("dotenv").config(process.env.NODE_ENV === "production" ? { path: ".env.production" } : {});
const prisma = require("../prismaClient");

async function main() {
  const email = process.argv[2]?.trim().toLowerCase();
  if (!email) throw new Error("Usage: node scripts/bootstrapAdminOwner.js <verified-owner-email>");
  await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT 1::int AS locked FROM pg_advisory_xact_lock(847216)`;
    const existing = await tx.admin.findFirst({ where: { role: "SUPERADMIN", approval_status: "APPROVED" } });
    if (existing) throw new Error("An approved SUPERADMIN already exists");
    const owner = await tx.admin.findUnique({ where: { email } });
    if (!owner?.isVerified) throw new Error("Owner account must exist and be email verified");
    await tx.admin.update({
      where: { admin_id: owner.admin_id },
      data: { role: "SUPERADMIN", approval_status: "APPROVED", reviewed_at: new Date() },
    });
  });
  console.log("Verified owner approved as SUPERADMIN");
}
main().catch(error => { console.error(error.message); process.exitCode = 1; }).finally(() => prisma.$disconnect());
