const express = require("express");
const prisma = require("../prismaClient");
const adminAuth = require("../middleware/adminAuth");
const BadRequestError = require("../errors/BadRequestError");
const NotFoundError = require("../errors/NotFoundError");

const storefront = express.Router();
const admin = express.Router();
admin.use(adminAuth);

function readName(body) {
  const name = body?.name;
  if (typeof name !== "string" || !name.trim() || name.trim().length > 100) {
    throw new BadRequestError("Provide a name between 1 and 100 characters");
  }
  return name.trim();
}

function readImageUrl(value) {
  if (value == null) return value;
  if (typeof value === "string" && value.trim().length <= 2048) {
    try {
      const url = new URL(value.trim());
      if (["http:", "https:"].includes(url.protocol)) return value.trim();
    } catch {
      // Report malformed URLs as a request validation error.
    }
  }
  throw new BadRequestError("Provide an HTTP or HTTPS image URL up to 2048 characters");
}

async function listCategories(req, res) {
  res.json(await prisma.category.findMany({ orderBy: { name: "asc" } }));
}

async function listBrands(req, res) {
  const category = await prisma.category.findUnique({
    where: { slug: req.params.slug },
    select: { brands: { orderBy: { name: "asc" } } },
  });
  if (!category) throw new NotFoundError("Category not found");
  res.json(category.brands);
}

storefront.get("/", listCategories);
storefront.get("/:slug/brands", listBrands);
admin.get("/", listCategories);
admin.get("/:slug/brands", listBrands);

admin.post("/", async (req, res) => {
  const name = readName(req.body);
  const slug = req.body.slug ?? name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  if (typeof slug !== "string" || slug.length > 80 || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(slug)) {
    throw new BadRequestError("Provide a lowercase category slug using letters, numbers or hyphens");
  }
  const image_url = readImageUrl(req.body.image_url);
  res.status(201).json(await prisma.category.create({ data: { name, slug, image_url } }));
});

admin.patch("/:slug", async (req, res) => {
  const data = {};
  if (req.body?.name !== undefined) data.name = readName(req.body);
  if (req.body?.image_url !== undefined) data.image_url = readImageUrl(req.body.image_url);
  if (!Object.keys(data).length) throw new BadRequestError("Provide a name or image_url");
  res.json(await prisma.category.update({
    where: { slug: req.params.slug },
    data,
  }));
});

admin.delete("/:slug", async (req, res) => {
  await prisma.category.delete({ where: { slug: req.params.slug } });
  res.sendStatus(204);
});

admin.post("/:slug/brands", async (req, res) => {
  res.status(201).json(await prisma.categoryBrand.create({
    data: { name: readName(req.body), category: { connect: { slug: req.params.slug } } },
  }));
});

function brandKey(params) {
  return { categorySlug_id: { categorySlug: params.slug, id: params.id } };
}

admin.patch("/:slug/brands/:id", async (req, res) => {
  res.json(await prisma.categoryBrand.update({
    where: brandKey(req.params),
    data: { name: readName(req.body) },
  }));
});

admin.delete("/:slug/brands/:id", async (req, res) => {
  await prisma.categoryBrand.delete({ where: brandKey(req.params) });
  res.sendStatus(204);
});

admin.use((error, req, res, next) => {
  if (error.code === "P2025") return res.status(404).json({ message: "Category or brand not found" });
  if (error.code === "P2002") return res.status(409).json({ message: "Name or slug already exists" });
  if (error.code === "P2003") return res.status(409).json({ message: "Reassign products or remove dependent brands first" });
  next(error);
});

module.exports = { storefront, admin };
