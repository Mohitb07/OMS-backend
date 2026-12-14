const express = require("express");
const prisma = require("../prismaClient");
const auth = require("../middleware/auth");
const BadRequestError = require("../errors/BadRequestError");
const NotFoundError = require("../errors/NotFoundError");

const router = express.Router();
router.use(auth);
router.use((req, res, next) => {
  res.set("Cache-Control", "private, no-store");
  next();
});

const withCount = { _count: { select: { items: true } } };

function readName(req) {
  const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
  if (!name || name.length > 100) throw new BadRequestError("Provide a wishlist name up to 100 characters");
  return name;
}

function owner(req) {
  return { wishlist_id: req.params.id, customer_id: req.user.id };
}

async function requireWishlist(req) {
  const wishlist = await prisma.wishlist.findFirst({ where: owner(req) });
  if (!wishlist) throw new NotFoundError("Wishlist not found");
  return wishlist;
}

async function saveProduct(db, wishlist_id, product_id) {
  try {
    await db.wishlistItem.create({ data: { wishlist_id, product_id } });
  } catch (error) {
    if (error.code !== "P2002") throw error;
  }
}

router.get("/", async (req, res) => {
  res.json(await prisma.wishlist.findMany({
    where: { customer_id: req.user.id },
    include: withCount,
    orderBy: [{ createdAt: "asc" }, { wishlist_id: "asc" }],
  }));
});

router.post("/", async (req, res) => {
  const productId = req.body?.productId;
  if (productId !== undefined &&
      (typeof productId !== "string" || !productId.trim() || productId.length > 191)) {
    throw new BadRequestError("Invalid product ID");
  }
  const wishlist = await prisma.wishlist.create({
    data: {
      name: readName(req),
      customer_id: req.user.id,
      items: productId ? { create: { product_id: productId } } : undefined,
    },
    include: withCount,
  });
  res.status(201).json(wishlist);
});

router.post("/status", async (req, res) => {
  const ids = req.body?.productIds;
  if (!Array.isArray(ids) || ids.length > 100 ||
      ids.some(id => typeof id !== "string" || !id.trim() || id.length > 191)) {
    throw new BadRequestError("Provide an array of at most 100 product IDs");
  }
  const status = Object.create(null);
  for (const id of ids) status[id] = [];
  const items = ids.length ? await prisma.wishlistItem.findMany({
    where: { product_id: { in: ids }, wishlist: { customer_id: req.user.id } },
    select: { product_id: true, wishlist_id: true },
  }) : [];
  for (const item of items) status[item.product_id]?.push(item.wishlist_id);
  res.json(status);
});

router.put("/default/products/:productId", async (req, res) => {
  const customer_id = req.user.id;
  const name = "My Wishlist";
  const product_id = req.params.productId;
  const wishlist = await prisma.$transaction(async tx => {
    await tx.wishlist.createMany({ data: { customer_id, name }, skipDuplicates: true });
    const list = await tx.wishlist.findUniqueOrThrow({
      where: { customer_id_name: { customer_id, name } },
    });
    await saveProduct(tx, list.wishlist_id, product_id);
    return list;
  });
  res.json(wishlist);
});

router.patch("/:id", async (req, res) => {
  const result = await prisma.wishlist.updateMany({
    where: owner(req),
    data: { name: readName(req) },
  });
  if (!result.count) throw new NotFoundError("Wishlist not found");
  res.sendStatus(204);
});

router.delete("/:id", async (req, res) => {
  const result = await prisma.wishlist.deleteMany({ where: owner(req) });
  if (!result.count) throw new NotFoundError("Wishlist not found");
  res.sendStatus(204);
});

router.get("/:id/products", async (req, res) => {
  await requireWishlist(req);
  const page = Number(req.query.page ?? 1);
  const limit = Number(req.query.limit ?? 24);
  if (!Number.isSafeInteger(page) || page < 1 || page > 1000000 ||
      !Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new BadRequestError("Provide a positive page and a limit between 1 and 100");
  }
  const where = { wishlist: owner(req) };
  const [items, count] = await prisma.$transaction([
    prisma.wishlistItem.findMany({
      where,
      orderBy: [{ addedAt: "desc" }, { product_id: "asc" }],
      skip: (page - 1) * limit,
      take: limit,
      select: { addedAt: true, product: {
        select: { product_id: true, name: true, price: true, image_url: true },
      } },
    }),
    prisma.wishlistItem.count({ where }),
  ]);
  res.json({ items, count, page, limit });
});

router.put("/:id/products/:productId", async (req, res) => {
  const wishlist = await requireWishlist(req);
  await saveProduct(prisma, wishlist.wishlist_id, req.params.productId);
  res.sendStatus(204);
});

router.delete("/:id/products/:productId", async (req, res) => {
  await requireWishlist(req);
  await prisma.wishlistItem.deleteMany({
    where: { wishlist: owner(req), product_id: req.params.productId },
  });
  res.sendStatus(204);
});

router.use((error, req, res, next) => {
  if (error.code === "P2002") {
    return res.status(409).json({ errors: [{ message: "A wishlist with that name already exists" }] });
  }
  if (error.code === "P2003" || error.code === "P2025") {
    return next(new NotFoundError("Customer, wishlist or product not found"));
  }
  next(error);
});

module.exports = router;
