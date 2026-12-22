const prisma = require("../prismaClient");

const DEFAULT_CATEGORIES = [
  { slug: "electronics", name: "Electronics" },
  { slug: "fashion", name: "Fashion" },
  { slug: "groceries", name: "Groceries" },
];

async function main() {
  await prisma.category.createMany({
    data: DEFAULT_CATEGORIES,
    skipDuplicates: true,
  });
  console.log(`Seeded ${DEFAULT_CATEGORIES.length} default categories.`);
}

main()
  .catch((error) => {
    console.error("Database seed failed:", error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
