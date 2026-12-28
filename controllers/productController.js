const { StatusCodes } = require("http-status-codes");
const createDOMPurify = require("dompurify");
const { JSDOM } = require("jsdom");

const prisma = require("../prismaClient");
const {
  cloudinaryImageUploader,
  deleteCloudinaryImage,
} = require("../services/cloudinary");
const ValidationError = require("../errors/ValidationError");
const NotFoundError = require("../errors/NotFoundError");
const { validationResult, query } = require("express-validator");
const { processSearchQuery } = require("../services/aisearch");
const { Prisma } = require("@prisma/client");
const { getProductQuery } = require("../services/getProductQuery");
const {
  searchSemanticProducts,
  countSemanticProducts,
  getSimilarProducts: fetchSimilarProducts,
} = require("../services/semanticSearch");

const { productCategoryFields } = require("../services/productCategoryFields");
const { enqueueProductEmbedding } = require("../services/embeddingSyncJob");
const { getCachedReviewSummary } = require("../services/reviewSummaryService");

const getAllProducts = async (req, res, next) => {
  const { query, page, sortby, includeCount } = req.body;
  const wantsCount = includeCount === true;
  const errors = validationResult(req);

  if (!errors.isEmpty()) {
    const result = errors.formatWith(({ msg, param }) => {
      return { message: msg, property: param };
    });
    throw new ValidationError("Incorrect data", result.array());
  }

  const LIMIT = 12;
  const currentPage = Number(page) || 1;
  try {
    const filters = {
      categorySlug: req.body.categorySlug,
      brandIds: req.body.brandIds,
    };
    const semanticResult = await searchSemanticProducts({
      userQuery: query,
      sortby,
      page: currentPage,
      limit: LIMIT,
      filters,
      includeCount: wantsCount,
    });

    if (semanticResult) {
      if (wantsCount) {
        return res.status(StatusCodes.OK).json({
          products: semanticResult.products,
          totalCount: semanticResult.totalCount,
        });
      }
      return res.status(StatusCodes.OK).json(semanticResult.products);
    }

    const filterQuery = await getProductQuery(query, sortby, req.body);
    if (wantsCount) {
      const [products, totalCount] = await Promise.all([
        prisma.product.findMany({
          ...filterQuery,
          take: LIMIT,
          skip: (currentPage - 1) * LIMIT,
        }),
        prisma.product.count(
          filterQuery.where ? { where: filterQuery.where } : undefined
        ),
      ]);
      return res.status(StatusCodes.OK).json({ products, totalCount });
    }

    const products = await prisma.product.findMany({
      ...filterQuery,
      take: LIMIT,
      skip: (currentPage - 1) * LIMIT,
    });

    if (products.length === 0) {
      return res.status(StatusCodes.OK).json([]);
    }
    return res.status(StatusCodes.OK).json(products);
  } catch (error) {
    console.log("error", error);
    next(error);
  }
};

const getProductsCount = async (req, res, next) => {
  const { query } = req.body;

  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    const result = errors.formatWith(({ msg, param }) => {
      return { message: msg, property: param };
    });
    throw new ValidationError("Incorrect data", result.array());
  }

  try {
    const semanticCount = await countSemanticProducts({
      userQuery: query,
      filters: {
        categorySlug: req.body.categorySlug,
        brandIds: req.body.brandIds,
      },
    });
    if (semanticCount) {
      return res.status(StatusCodes.OK).json({ count: semanticCount.count });
    }

    const filterQuery = await getProductQuery(query, undefined, req.body);
    const count = await prisma.product.count(
      filterQuery.where ? { where: filterQuery.where } : undefined
    );
    return res.status(StatusCodes.OK).json({ count });
  } catch (error) {
    next(error);
  }
};


const getProduct = async (req, res, next) => {
  const { productId } = req.params;
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    const result = errors.formatWith(({ msg, param }) => {
      return { message: msg, property: param };
    });
    throw new ValidationError("Incorrect data", result.array());
  }

  try {
    // throw new Error("Test error");
    const product = await prisma.product.findUnique({
      where: {
        product_id: productId,
      },
    });
    if (!product) {
      throw new NotFoundError(`Product with id ${productId} not found`);
    }
    return res.status(StatusCodes.OK).send(product);
  } catch (error) {
    next(error);
  }
};

const createProduct = async (req, res, next) => {
  const { name, description, price, image_url } = req.body;

  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    const result = errors.formatWith(({ msg, param }) => {
      return { message: msg, property: param };
    });
    throw new ValidationError("Incorrect data", result.array());
  }

  const window = new JSDOM("").window;
  const DOMPurify = createDOMPurify(window);
  const clean = DOMPurify.sanitize(description);
  const categoryFields = await productCategoryFields(req.body);
  let publicId;
  try {
    const resp = await cloudinaryImageUploader(image_url);
    publicId = resp;
    const product = await prisma.product.create({
      data: {
        name,
        description: clean,
        price,
        image_url: resp,
        ...categoryFields,
      },
    });
    try {
      await enqueueProductEmbedding(product);
    } catch (embedErr) {
      console.warn("Failed to enqueue product embedding:", embedErr.message);
    }
    return res.status(StatusCodes.CREATED).send({ message: "Product created" });
  } catch (error) {
    console.log("error", error);
    if (publicId) {
      await deleteCloudinaryImage(publicId);
    }
    next(error);
  }
};

const createDevProduct = async (req, res, next) => {
  const promises = Array.from({ length: 20 }, async (_, i) => {
    const product = {
      // your product data here
      name: `Product ${i}`,
      description: `Description for Product ${i}`,
      price: Math.floor(Math.random() * 100) + 1,
      image_url: "dummy",
      // add more fields as per your product schema
    };
    return prisma.product.create({ data: product });
  });

  const products = await Promise.all(promises);
  return res.status(StatusCodes.CREATED).send({
    message: `${products.length} products created`,
  });
};

const getSimilarProducts = async (req, res, next) => {
  const { productId } = req.params;
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    const result = errors.formatWith(({ msg, param }) => {
      return { message: msg, property: param };
    });
    throw new ValidationError("Incorrect data", result.array());
  }

  try {
    const rawLimit = req.query.limit;
    const limit = rawLimit !== undefined ? Number(rawLimit) : 6;
    const products = await fetchSimilarProducts({ productId, limit });
    if (products === null) {
      throw new NotFoundError(`Product with id ${productId} not found`);
    }
    return res.status(StatusCodes.OK).json(products);
  } catch (error) {
    next(error);
  }
};

const getProductReviewSummary = async (req, res, next) => {
  const { productId } = req.params;
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    const result = errors.formatWith(({ msg, param }) => {
      return { message: msg, property: param };
    });
    throw new ValidationError("Incorrect data", result.array());
  }

  try {
    const data = await getCachedReviewSummary(productId);
    if (data === null) {
      throw new NotFoundError(`Product with id ${productId} not found`);
    }
    return res.status(StatusCodes.OK).json(data);
  } catch (error) {
    next(error);
  }
};

module.exports = {
  getAllProducts,
  getProduct,
  getSimilarProducts,
  getProductReviewSummary,
  createProduct,
  createDevProduct,
  getProductsCount,
};
