const { Prisma } = require("@prisma/client");
const prisma = require("../prismaClient");
const BadRequestError = require("../errors/BadRequestError");
const { processSearchQuery } = require("./aisearch");
const {
  isEmbeddingEnabled,
  getEmbeddingConfig,
  embedQuery,
  toVectorLiteral,
} = require("./embeddingService");

const RRF_K = 60;
const SEMANTIC_WEIGHT = 1.0;
const KEYWORD_WEIGHT = 1.0;
const EXACT_NAME_BOOST = 0.02;
const DEFAULT_SIMILAR_MAX_DISTANCE = 0.65;

function validateAndParseFilters({ categorySlug, brandIds } = {}) {
  if (categorySlug !== undefined) {
    if (typeof categorySlug !== "string" || !categorySlug.trim()) {
      throw new BadRequestError("Invalid category slug");
    }
  }
  if (brandIds !== undefined) {
    if (
      !categorySlug ||
      !Array.isArray(brandIds) ||
      brandIds.some((id) => typeof id !== "string" || !id.trim())
    ) {
      throw new BadRequestError(
        "Provide a categorySlug and an array of brand IDs"
      );
    }
  }
  return {
    categorySlug,
    brandIds: Array.isArray(brandIds) && brandIds.length ? brandIds : undefined,
  };
}

function parsePriceBounds(parsed) {
  const minP = parsed?.minPrice ? parseFloat(parsed.minPrice) : null;
  const maxP = parsed?.maxPrice ? parseFloat(parsed.maxPrice) : null;
  return {
    minPrice: minP !== null && !Number.isNaN(minP) ? minP : null,
    maxPrice: maxP !== null && !Number.isNaN(maxP) ? maxP : null,
  };
}

function escapeLikePattern(text) {
  return text.replace(/[\\%_]/g, "\\$&");
}

function buildWhereClause({
  minPrice,
  maxPrice,
  categorySlug,
  brandIds,
}) {
  const conditions = [];

  if (minPrice !== null) {
    conditions.push(Prisma.sql`p."price" >= ${minPrice}`);
  }
  if (maxPrice !== null) {
    conditions.push(Prisma.sql`p."price" <= ${maxPrice}`);
  }
  if (categorySlug !== undefined) {
    conditions.push(Prisma.sql`p."categorySlug" = ${categorySlug}`);
  }
  if (brandIds !== undefined) {
    conditions.push(Prisma.sql`p."brandId" IN (${Prisma.join(brandIds)})`);
  }

  return conditions.length > 0
    ? Prisma.join(conditions, " AND ")
    : Prisma.sql`TRUE`;
}

function buildOrderByClause(sortby) {
  if (sortby === "price") {
    return Prisma.sql`"price" ASC, "product_id" ASC`;
  }
  if (sortby === "price-desc") {
    return Prisma.sql`"price" DESC, "product_id" ASC`;
  }
  if (sortby === "name") {
    return Prisma.sql`"name" ASC, "product_id" ASC`;
  }
  if (sortby === "newest") {
    return Prisma.sql`"createdAt" DESC, "product_id" ASC`;
  }
  if (sortby === "oldest") {
    return Prisma.sql`"createdAt" ASC, "product_id" ASC`;
  }
  // Reciprocal Rank Fusion (RRF) with an exact title/phrase boost so SKU and model
  // matches outrank semantic-only neighbors while keeping dual matches at the top.
  return Prisma.sql`(
    COALESCE(${SEMANTIC_WEIGHT}::float8 / (${RRF_K} + sem_rank), 0)
    + COALESCE(${KEYWORD_WEIGHT}::float8 / (${RRF_K} + kw_rank), 0)
    + CASE WHEN exact_name_match THEN ${EXACT_NAME_BOOST}::float8 ELSE 0.0::float8 END
  ) DESC, "product_id" ASC`;
}

function buildMatchedCte({
  modelId,
  vectorLiteral,
  maxDistance,
  searchText,
  likePattern,
  hardFiltersSql,
}) {
  return Prisma.sql`
    WITH base AS (
      SELECT
        p."product_id",
        p."categorySlug",
        p."brandId",
        p."name",
        p."description",
        p."price",
        p."image_url",
        p."createdAt",
        p."updatedAt",
        CASE
          WHEN pe."embedding" IS NOT NULL
          THEN (pe."embedding" <=> ${vectorLiteral}::vector)
          ELSE NULL
        END AS sem_distance,
        (p."name" ILIKE ${likePattern} ESCAPE '\\') AS exact_name_match,
        (
          CASE WHEN p."name" ILIKE ${likePattern} ESCAPE '\\' THEN 2.0 ELSE 0.0 END
          + CASE WHEN d.plain_desc ILIKE ${likePattern} ESCAPE '\\' THEN 0.5 ELSE 0.0 END
          + ts_rank_cd(v.doc_tsv, q.ts_query)
        ) AS kw_score,
        (
          p."name" ILIKE ${likePattern} ESCAPE '\\'
          OR d.plain_desc ILIKE ${likePattern} ESCAPE '\\'
          OR v.doc_tsv @@ q.ts_query
        ) AS kw_match
      FROM "product" p
      LEFT JOIN "productembedding" pe
        ON pe."product_id" = p."product_id"
       AND pe."status" = 'READY'::"embedding_status"
       AND pe."model" = ${modelId}
      LEFT JOIN "category" c
        ON c."slug" = p."categorySlug"
      LEFT JOIN "categorybrand" cb
        ON cb."categorySlug" = p."categorySlug"
       AND cb."id" = p."brandId"
      CROSS JOIN LATERAL (
        SELECT regexp_replace(COALESCE(p."description", ''), '<[^>]+>', ' ', 'g') AS plain_desc
      ) d
      CROSS JOIN LATERAL (
        SELECT
          setweight(to_tsvector('english', COALESCE(p."name", '')), 'A')
          || setweight(to_tsvector('english', COALESCE(cb."name", '')), 'A')
          || setweight(to_tsvector('english', COALESCE(c."name", '')), 'B')
          || setweight(to_tsvector('english', d.plain_desc), 'B') AS doc_tsv
      ) v
      CROSS JOIN LATERAL (
        SELECT websearch_to_tsquery('english', ${searchText}) AS ts_query
      ) q
      WHERE ${hardFiltersSql}
    ),
    matched AS (
      SELECT
        *,
        (sem_distance IS NOT NULL AND sem_distance <= ${maxDistance}) AS sem_match
      FROM base
      WHERE (sem_distance IS NOT NULL AND sem_distance <= ${maxDistance})
         OR kw_match
    )
  `;
}

async function hasReadyEmbeddings(modelId, db) {
  const rows = await db.$queryRaw`
    SELECT 1 AS ok
    FROM "productembedding"
    WHERE "status" = 'READY'::"embedding_status"
      AND "model" = ${modelId}
    LIMIT 1
  `;
  return rows.length > 0;
}

async function prepareSemanticSearch(userQuery, filters = {}, db = prisma) {
  if (!isEmbeddingEnabled()) return null;
  if (!userQuery || typeof userQuery !== "string" || !userQuery.trim()) {
    return null;
  }

  // Validate filters before running inference so bad requests fail fast.
  const validatedFilters = validateAndParseFilters(filters);

  const parsed = await processSearchQuery(userQuery.trim());
  const searchText = parsed?.productName ? parsed.productName.trim() : "";
  // Price-only queries (e.g. "under 500") stay on deterministic Prisma filtering.
  if (!searchText) return null;

  const { modelId, dimensions, maxDistance } = getEmbeddingConfig();

  try {
    const ready = await hasReadyEmbeddings(modelId, db);
    if (!ready) return null;

    const queryVector = await embedQuery(searchText);
    const vectorLiteral = toVectorLiteral(queryVector, dimensions);
    const { minPrice, maxPrice } = parsePriceBounds(parsed);
    const likePattern = `%${escapeLikePattern(searchText)}%`;
    const hardFiltersSql = buildWhereClause({
      minPrice,
      maxPrice,
      categorySlug: validatedFilters.categorySlug,
      brandIds: validatedFilters.brandIds,
    });

    return {
      modelId,
      vectorLiteral,
      maxDistance,
      searchText,
      likePattern,
      hardFiltersSql,
      matchedCteSql: buildMatchedCte({
        modelId,
        vectorLiteral,
        maxDistance,
        searchText,
        likePattern,
        hardFiltersSql,
      }),
    };
  } catch (err) {
    console.warn(
      "[semanticSearch] Falling back to keyword search:",
      err.message || err.name
    );
    return null;
  }
}

async function searchSemanticProducts({
  userQuery,
  sortby,
  page = 1,
  limit = 12,
  filters = {},
  includeCount = false,
  db = prisma,
}) {
  const prepared = await prepareSemanticSearch(userQuery, filters, db);
  if (!prepared) return null;

  const { matchedCteSql } = prepared;
  const safeLimit = Math.max(1, Math.min(Number(limit) || 12, 100));
  const safePage = Math.max(1, Number(page) || 1);
  const offset = (safePage - 1) * safeLimit;
  const orderBySql = buildOrderByClause(sortby);

  // Explicit column list ensures raw embedding vectors are never returned.
  const productsPromise = db.$queryRaw`
    ${matchedCteSql},
    ranked AS (
      SELECT
        *,
        CASE
          WHEN sem_match THEN ROW_NUMBER() OVER (
            PARTITION BY sem_match
            ORDER BY sem_distance ASC, "product_id" ASC
          )
          ELSE NULL
        END AS sem_rank,
        CASE
          WHEN kw_match THEN ROW_NUMBER() OVER (
            PARTITION BY kw_match
            ORDER BY kw_score DESC, "product_id" ASC
          )
          ELSE NULL
        END AS kw_rank
      FROM matched
    )
    SELECT
      "product_id",
      "categorySlug",
      "brandId",
      "name",
      "description",
      "price",
      "image_url",
      "createdAt",
      "updatedAt"
    FROM ranked
    ORDER BY ${orderBySql}
    LIMIT ${safeLimit}
    OFFSET ${offset}
  `;

  if (!includeCount) {
    return { products: await productsPromise, usedSemantic: true };
  }

  const countPromise = db.$queryRaw`
    ${matchedCteSql}
    SELECT COUNT(*)::int AS count
    FROM matched
  `;

  const [products, countRows] = await Promise.all([productsPromise, countPromise]);
  return {
    products,
    totalCount: Number(countRows[0]?.count ?? 0),
    usedSemantic: true,
  };
}

async function countSemanticProducts({ userQuery, filters = {}, db = prisma }) {
  const prepared = await prepareSemanticSearch(userQuery, filters, db);
  if (!prepared) return null;

  const rows = await db.$queryRaw`
    ${prepared.matchedCteSql}
    SELECT COUNT(*)::int AS count
    FROM matched
  `;

  return { count: Number(rows[0]?.count ?? 0), usedSemantic: true };
}

async function getSimilarProducts({ productId, limit = 6, db = prisma }) {
  if (!productId || typeof productId !== "string" || !productId.trim()) {
    throw new BadRequestError("Invalid product ID");
  }

  const product = await db.product.findUnique({
    where: { product_id: productId },
    select: { product_id: true },
  });
  if (!product) {
    return null;
  }

  if (!isEmbeddingEnabled()) {
    return [];
  }

  const { modelId, maxDistance } = getEmbeddingConfig();
  // Product-to-product distances sit tighter than short query-to-product distances.
  const similarMaxDistance = Math.min(maxDistance, DEFAULT_SIMILAR_MAX_DISTANCE);
  const safeLimit = Math.max(1, Math.min(Number(limit) || 6, 12));

  try {
    const products = await db.$queryRaw`
      SELECT
        p."product_id",
        p."categorySlug",
        p."brandId",
        p."name",
        p."description",
        p."price",
        p."image_url",
        p."createdAt",
        p."updatedAt"
      FROM "productembedding" target
      INNER JOIN "productembedding" pe
        ON pe."model" = target."model"
       AND pe."status" = 'READY'::"embedding_status"
       AND pe."product_id" <> target."product_id"
      INNER JOIN "product" p
        ON p."product_id" = pe."product_id"
      WHERE target."product_id" = ${productId}
        AND target."status" = 'READY'::"embedding_status"
        AND target."model" = ${modelId}
        AND (pe."embedding" <=> target."embedding") <= ${similarMaxDistance}
      ORDER BY (pe."embedding" <=> target."embedding") ASC, p."product_id" ASC
      LIMIT ${safeLimit}
    `;
    return products;
  } catch (err) {
    console.warn(
      "[semanticSearch] Similar products lookup failed:",
      err.message || err.name
    );
    return [];
  }
}

module.exports = {
  RRF_K,
  SEMANTIC_WEIGHT,
  KEYWORD_WEIGHT,
  EXACT_NAME_BOOST,
  DEFAULT_SIMILAR_MAX_DISTANCE,
  escapeLikePattern,
  validateAndParseFilters,
  buildWhereClause,
  buildOrderByClause,
  buildMatchedCte,
  prepareSemanticSearch,
  searchSemanticProducts,
  countSemanticProducts,
  getSimilarProducts,
};
