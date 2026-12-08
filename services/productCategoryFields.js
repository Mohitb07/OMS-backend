const prisma = require("../prismaClient");
const BadRequestError = require("../errors/BadRequestError");

async function productCategoryFields(body, existing = {}) {
  if (body.categorySlug === undefined && body.brandId === undefined) return {};
  const categorySlug = body.categorySlug === undefined ? existing.categorySlug ?? null : body.categorySlug;
  const brandId = body.brandId === undefined
    ? (categorySlug === existing.categorySlug ? existing.brandId ?? null : null)
    : body.brandId;

  if (categorySlug !== null && (typeof categorySlug !== "string" || !categorySlug)) {
    throw new BadRequestError("Invalid category slug");
  }
  if (brandId !== null) {
    if (!categorySlug || typeof brandId !== "string" || !brandId ||
        !await prisma.categoryBrand.findFirst({ where: { id: brandId, categorySlug } })) {
      throw new BadRequestError("Select a brand belonging to this category");
    }
  } else if (categorySlug && !await prisma.category.findUnique({ where: { slug: categorySlug } })) {
    throw new BadRequestError("Unknown category");
  }
  return { categorySlug, brandId };
}

module.exports = { productCategoryFields };
