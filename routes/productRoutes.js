const express = require("express");

const auth = require("../middleware/auth");
const productController = require("../controllers/productController");
const { body, param, query } = require("express-validator");
const rateLimit = require("express-rate-limit");
const { StatusCodes } = require("http-status-codes");

const MAX_SEARCH_QUERY_LENGTH = 200;

// Guard local embedding inference against abusive bursts without impacting normal browsing/SSR.
const productSearchLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) => {
    res.status(StatusCodes.TOO_MANY_REQUESTS).json({
      message: "Too many product search requests. Please try again shortly.",
      errors: [
        {
          message: "Too many product search requests. Please try again shortly.",
        },
      ],
    });
  },
});

const queryValidator = body("query")
  .optional()
  .isString()
  .withMessage("Query must be a string")
  .isLength({ max: MAX_SEARCH_QUERY_LENGTH })
  .withMessage(`Query must be at most ${MAX_SEARCH_QUERY_LENGTH} characters`);

const router = new express.Router();

router.get(
  "/products/:productId/review-summary",
  [param("productId").isString().withMessage("Product ID must be a string")],
  productController.getProductReviewSummary
);

router.get(
  "/products/:productId/similar",
  [
    param("productId").isString().withMessage("Product ID must be a string"),
    query("limit")
      .optional()
      .isInt({ min: 1, max: 12 })
      .withMessage("Limit must be an integer between 1 and 12"),
  ],
  productController.getSimilarProducts
);

router.get(
  "/products/:productId",
  [param("productId").isString().withMessage("Product ID must be a string")],
  productController.getProduct
);

router.post(
  "/products-count",
  productSearchLimiter,
  [queryValidator],
  productController.getProductsCount
);

router.post(
  "/products",
  productSearchLimiter,
  [queryValidator,
    body("page")
      .optional()
      .isString()
      .withMessage("Current page must be a string"),
    body("sortby")
      .optional()
      .isString()
      .withMessage("Sort by must be a string"),
    body("includeCount")
      .optional()
      .isBoolean()
      .withMessage("includeCount must be a boolean"),
  ],
  productController.getAllProducts
);

router.post(
  "/product",
  [
    body("name").notEmpty().withMessage("Name is required"),
    body("description").notEmpty().withMessage("Description is required"),
    body("price").notEmpty().withMessage("Price is required"),
    body("image_url").notEmpty().withMessage("Image is required"),
    // body("discounted_price").notEmpty().withMessage("Discounted price is required"),
    // body("image_2").notEmpty().withMessage("Image 2 is required"),
    // body("thumbnail").notEmpty().withMessage("Thumbnail is required"),
    // body("display").notEmpty().withMessage("Display is required"),
    // body("category_id").notEmpty().withMessage("Category ID is required"),
    // body("department_id").notEmpty().withMessage("Department ID is required"),
    // body("product_id").notEmpty().withMessage("Product ID is required"),
    // body("attributes").notEmpty().withMessage("Attributes is required"),
  ],
  productController.createProduct
);

router.post("/dev-products", productController.createDevProduct);

module.exports = router;
