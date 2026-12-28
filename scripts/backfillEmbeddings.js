require("dotenv").config(
  process.env.NODE_ENV === "production" ? { path: ".env.production" } : {}
);

const prisma = require("../prismaClient");
const {
  getEmbeddingConfig,
  buildProductEmbeddingText,
  computeContentHash,
  toVectorLiteral,
  embedBatch,
} = require("../services/embeddingService");

const SCAN_PAGE_SIZE = 50;
const DEFAULT_BATCH_SIZE = 8;

function parseArgs(argv) {
  const options = {
    batchSize: DEFAULT_BATCH_SIZE,
    limit: null,
    dryRun: false,
    force: false,
  };

  for (const arg of argv) {
    if (arg === "--dry-run") {
      options.dryRun = true;
    } else if (arg === "--force") {
      options.force = true;
    } else if (arg.startsWith("--batch-size=")) {
      const value = Number(arg.split("=")[1]);
      if (!Number.isInteger(value) || value < 1 || value > 32) {
        throw new Error("--batch-size must be an integer between 1 and 32");
      }
      options.batchSize = value;
    } else if (arg.startsWith("--limit=")) {
      const value = Number(arg.split("=")[1]);
      if (!Number.isInteger(value) || value < 1) {
        throw new Error("--limit must be a positive integer");
      }
      options.limit = value;
    } else {
      throw new Error(`Unknown flag: ${arg}`);
    }
  }

  return options;
}

async function upsertReadyEmbedding(db, productId, vector, dimensions, contentHash, modelId) {
  const literal = toVectorLiteral(vector, dimensions);
  await db.$executeRaw`
    INSERT INTO "productembedding" (
      "product_id",
      "embedding",
      "content_hash",
      "model",
      "status",
      "attempts",
      "next_retry_at",
      "last_error",
      "updatedAt"
    )
    VALUES (
      ${productId},
      ${literal}::vector,
      ${contentHash},
      ${modelId},
      'READY'::"embedding_status",
      0,
      NULL,
      NULL,
      NOW()
    )
    ON CONFLICT ("product_id") DO UPDATE SET
      "embedding" = EXCLUDED."embedding",
      "content_hash" = EXCLUDED."content_hash",
      "model" = EXCLUDED."model",
      "status" = 'READY'::"embedding_status",
      "attempts" = 0,
      "next_retry_at" = NULL,
      "last_error" = NULL,
      "updatedAt" = NOW()
  `;
}

async function backfillEmbeddings({
  db = prisma,
  embedBatchFn = embedBatch,
  batchSize = DEFAULT_BATCH_SIZE,
  limit = null,
  dryRun = false,
  force = false,
  logger = console,
} = {}) {
  const startedAt = Date.now();
  const safeBatchSize = Math.max(1, Math.min(Number(batchSize) || DEFAULT_BATCH_SIZE, 32));
  const { modelId, dimensions } = getEmbeddingConfig();

  const stats = {
    modelId,
    dryRun,
    force,
    scanned: 0,
    pending: 0,
    embedded: 0,
    skipped: 0,
    empty: 0,
    failed: 0,
    durationMs: 0,
    rssMb: 0,
  };

  let cursorId = null;

  while (true) {
    const query = {
      orderBy: { product_id: "asc" },
      take: SCAN_PAGE_SIZE,
      select: {
        product_id: true,
        name: true,
        description: true,
        category: { select: { name: true } },
        brand: { select: { name: true } },
        embedding: {
          select: {
            content_hash: true,
            model: true,
            status: true,
          },
        },
      },
    };
    if (cursorId) {
      query.cursor = { product_id: cursorId };
      query.skip = 1;
    }

    const products = await db.product.findMany(query);
    if (products.length === 0) break;

    const toProcess = [];
    for (const product of products) {
      if (limit !== null && stats.pending + toProcess.length >= limit) {
        break;
      }
      stats.scanned += 1;

      const text = buildProductEmbeddingText(product);
      if (!text) {
        stats.empty += 1;
        logger.warn(`[backfill] Skipping product with empty text: ${product.product_id}`);
        continue;
      }

      const contentHash = computeContentHash(text, modelId);
      const existing = product.embedding;
      const isUpToDate =
        existing &&
        existing.status === "READY" &&
        existing.model === modelId &&
        existing.content_hash === contentHash;

      if (!force && isUpToDate) {
        stats.skipped += 1;
        continue;
      }

      toProcess.push({
        product_id: product.product_id,
        text,
        contentHash,
      });
    }

    stats.pending += toProcess.length;

    if (!dryRun) {
      for (let i = 0; i < toProcess.length; i += safeBatchSize) {
        const chunk = toProcess.slice(i, i + safeBatchSize);
        let vectors;
        try {
          vectors = await embedBatchFn(
            chunk.map((item) => item.text),
            { batchSize: safeBatchSize }
          );
          if (!Array.isArray(vectors) || vectors.length !== chunk.length) {
            throw new Error(
              `Embedding batch size mismatch: expected ${chunk.length}, got ${
                Array.isArray(vectors) ? vectors.length : typeof vectors
              }`
            );
          }
        } catch (err) {
          logger.error(
            `[backfill] Failed batch of ${chunk.length} products:`,
            err.message || err.name
          );
          stats.failed += chunk.length;
          continue;
        }

        for (let j = 0; j < chunk.length; j++) {
          const item = chunk[j];
          try {
            await upsertReadyEmbedding(
              db,
              item.product_id,
              vectors[j],
              dimensions,
              item.contentHash,
              modelId
            );
            stats.embedded += 1;
          } catch (err) {
            logger.error(
              `[backfill] Failed saving ${item.product_id}:`,
              err.message || err.name
            );
            stats.failed += 1;
          }
        }
      }
    }

    if (limit !== null && stats.pending >= limit) break;
    cursorId = products[products.length - 1].product_id;
  }

  stats.durationMs = Date.now() - startedAt;
  stats.rssMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1));
  return stats;
}

if (require.main === module) {
  (async () => {
    const options = parseArgs(process.argv.slice(2));
    const stats = await backfillEmbeddings(options);
    console.log("[backfill] Summary:", JSON.stringify(stats));
    if (stats.failed > 0) {
      process.exitCode = 1;
    }
  })()
    .catch((err) => {
      console.error("[backfill] Error:", err.message || err.name);
      process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
}

module.exports = {
  parseArgs,
  backfillEmbeddings,
};
