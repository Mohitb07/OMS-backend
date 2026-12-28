const prisma = require("../prismaClient");
const {
  isEmbeddingEnabled,
  getEmbeddingConfig,
  buildProductEmbeddingText,
  computeContentHash,
  toVectorLiteral,
  embedBatch,
} = require("./embeddingService");

const SECOND_MS = 1000;
const MINUTE_MS = 60 * SECOND_MS;
const INTERVAL_MS = MINUTE_MS;
const BASE_RETRY_DELAY_MS = MINUTE_MS;
const MAX_RETRY_DELAY_MS = 60 * MINUTE_MS;
const MAX_ATTEMPTS = 5;
const DEFAULT_BATCH_SIZE = 4;
const MAX_BATCHES_PER_RUN = 20;
const MAX_ERROR_LENGTH = 500;

let activeRun = null;
let rerunRequested = false;

function nextRetryDelayMs(attempts) {
  const safeAttempts = Math.max(0, Number(attempts) || 0);
  return Math.min(
    MAX_RETRY_DELAY_MS,
    BASE_RETRY_DELAY_MS * 2 ** Math.min(safeAttempts, 6)
  );
}

function truncateError(err) {
  const msg = err?.message || err?.name || String(err || "Unknown error");
  return msg.slice(0, MAX_ERROR_LENGTH);
}

function needsRelationHydration(product) {
  const missingCategory =
    Boolean(product.categorySlug) && product.category === undefined;
  const missingBrand = Boolean(product.brandId) && product.brand === undefined;
  return missingCategory || missingBrand;
}

async function hydrateProduct(product, db) {
  if (!needsRelationHydration(product)) return product;
  const loaded = await db.product.findUnique({
    where: { product_id: product.product_id },
    select: {
      product_id: true,
      name: true,
      description: true,
      categorySlug: true,
      brandId: true,
      category: { select: { name: true } },
      brand: { select: { name: true } },
    },
  });
  return loaded || product;
}

async function enqueueProductEmbedding(
  product,
  { db = prisma, trigger = true, logger = console } = {}
) {
  if (!product?.product_id) {
    return { queued: false, reason: "missing_product_id" };
  }

  const hydrated = await hydrateProduct(product, db);
  const { modelId } = getEmbeddingConfig();
  const text = buildProductEmbeddingText(hydrated);
  const contentHash = computeContentHash(text, modelId);

  const existing = await db.productEmbedding.findUnique({
    where: { product_id: hydrated.product_id },
    select: { content_hash: true, model: true, status: true },
  });

  if (
    existing &&
    existing.content_hash === contentHash &&
    existing.model === modelId
  ) {
    return { queued: false, reason: "unchanged", contentHash, modelId };
  }

  await db.productEmbedding.upsert({
    where: { product_id: hydrated.product_id },
    create: {
      product_id: hydrated.product_id,
      content_hash: contentHash,
      model: modelId,
      status: "PENDING",
      attempts: 0,
      next_retry_at: null,
      last_error: null,
    },
    update: {
      content_hash: contentHash,
      model: modelId,
      status: "PENDING",
      attempts: 0,
      next_retry_at: null,
      last_error: null,
    },
  });

  if (trigger && isEmbeddingEnabled()) {
    triggerEmbeddingSync({ logger });
  }

  return { queued: true, contentHash, modelId };
}

async function markRowFailed({
  db,
  item,
  errorMessage,
  now,
  forceExhaust = false,
}) {
  const nextAttempts = forceExhaust
    ? MAX_ATTEMPTS
    : (item.attempts || 0) + 1;
  const exhausted = nextAttempts >= MAX_ATTEMPTS;
  const nextRetryAt = exhausted
    ? null
    : new Date(now.getTime() + nextRetryDelayMs(item.attempts || 0));

  await db.productEmbedding.updateMany({
    where: {
      product_id: item.product_id,
      content_hash: item.rowHash,
      model: item.rowModel,
    },
    data: {
      status: "FAILED",
      attempts: nextAttempts,
      next_retry_at: nextRetryAt,
      last_error: errorMessage.slice(0, MAX_ERROR_LENGTH),
    },
  });
}

async function syncPendingEmbeddings({
  db = prisma,
  embedBatchFn = embedBatch,
  batchSize = DEFAULT_BATCH_SIZE,
  now = new Date(),
  logger = console,
} = {}) {
  const safeBatchSize = Math.max(1, Math.min(Number(batchSize) || DEFAULT_BATCH_SIZE, 32));
  const { modelId, dimensions } = getEmbeddingConfig();

  const rows = await db.productEmbedding.findMany({
    where: {
      OR: [
        { status: "PENDING" },
        {
          status: "FAILED",
          attempts: { lt: MAX_ATTEMPTS },
          next_retry_at: { lte: now },
        },
      ],
    },
    orderBy: [
      { status: "asc" },
      { next_retry_at: { sort: "asc", nulls: "first" } },
      { updatedAt: "asc" },
      { product_id: "asc" },
    ],
    take: safeBatchSize,
    select: {
      product_id: true,
      content_hash: true,
      model: true,
      attempts: true,
      product: {
        select: {
          product_id: true,
          name: true,
          description: true,
          category: { select: { name: true } },
          brand: { select: { name: true } },
        },
      },
    },
  });

  if (rows.length === 0) {
    return { processed: 0, succeeded: 0, failed: 0 };
  }

  let succeeded = 0;
  let failed = 0;
  const readyToEmbed = [];

  for (const row of rows) {
    const text = buildProductEmbeddingText(row.product);
    const contentHash = computeContentHash(text, modelId);
    const item = {
      product_id: row.product_id,
      rowHash: row.content_hash,
      rowModel: row.model,
      attempts: row.attempts,
      text,
      contentHash,
    };

    if (!text) {
      await markRowFailed({
        db,
        item,
        errorMessage: "Empty product embedding text",
        now,
        forceExhaust: true,
      });
      failed += 1;
      continue;
    }

    readyToEmbed.push(item);
  }

  if (readyToEmbed.length === 0) {
    return { processed: rows.length, succeeded, failed };
  }

  let vectors;
  try {
    vectors = await embedBatchFn(
      readyToEmbed.map((item) => item.text),
      { batchSize: safeBatchSize }
    );
    if (!Array.isArray(vectors) || vectors.length !== readyToEmbed.length) {
      throw new Error(
        `Embedding batch size mismatch: expected ${readyToEmbed.length}, got ${
          Array.isArray(vectors) ? vectors.length : typeof vectors
        }`
      );
    }
  } catch (err) {
    const errorMessage = truncateError(err);
    logger.warn("[embedding-sync] Batch embedding failed:", errorMessage);
    for (const item of readyToEmbed) {
      try {
        await markRowFailed({ db, item, errorMessage, now });
      } catch (updateErr) {
        logger.error(
          "[embedding-sync] Failed to record retry state:",
          item.product_id,
          truncateError(updateErr)
        );
      }
      failed += 1;
    }
    return { processed: rows.length, succeeded, failed };
  }

  for (let i = 0; i < readyToEmbed.length; i++) {
    const item = readyToEmbed[i];
    try {
      const literal = toVectorLiteral(vectors[i], dimensions);
      // Guard on content_hash and model so concurrent product edits are not overwritten.
      const updatedCount = await db.$executeRaw`
        UPDATE "productembedding"
        SET
          "embedding" = ${literal}::vector,
          "content_hash" = ${item.contentHash},
          "model" = ${modelId},
          "status" = 'READY'::"embedding_status",
          "attempts" = 0,
          "next_retry_at" = NULL,
          "last_error" = NULL,
          "updatedAt" = NOW()
        WHERE "product_id" = ${item.product_id}
          AND "content_hash" = ${item.rowHash}
          AND "model" = ${item.rowModel}
      `;
      if (updatedCount > 0) {
        succeeded += 1;
      }
    } catch (err) {
      const errorMessage = truncateError(err);
      logger.error(
        "[embedding-sync] Failed to save embedding:",
        item.product_id,
        errorMessage
      );
      try {
        await markRowFailed({ db, item, errorMessage, now });
      } catch (updateErr) {
        logger.error(
          "[embedding-sync] Failed to record retry state:",
          item.product_id,
          truncateError(updateErr)
        );
      }
      failed += 1;
    }
  }

  return { processed: rows.length, succeeded, failed };
}

function triggerEmbeddingSync({ logger = console } = {}) {
  if (!isEmbeddingEnabled()) return false;
  if (activeRun) {
    rerunRequested = true;
    return true;
  }

  activeRun = (async () => {
    try {
      let batches = 0;
      do {
        rerunRequested = false;
        const result = await syncPendingEmbeddings({ logger });
        batches += 1;
        if (result.processed > 0) {
          logger.log(
            `[embedding-sync] Processed ${result.processed} (ready=${result.succeeded}, failed=${result.failed}).`
          );
        }
        if (result.processed === 0 || result.succeeded === 0) {
          break;
        }
        if (batches >= MAX_BATCHES_PER_RUN) {
          break;
        }
        rerunRequested = true;
      } while (rerunRequested);
    } catch (err) {
      logger.error("[embedding-sync] Job failed:", truncateError(err));
    } finally {
      activeRun = null;
    }
  })();

  return true;
}

function startEmbeddingSyncJob({
  intervalMs = INTERVAL_MS,
  logger = console,
} = {}) {
  if (!isEmbeddingEnabled()) return null;
  void triggerEmbeddingSync({ logger });
  const timer = setInterval(() => {
    void triggerEmbeddingSync({ logger });
  }, intervalMs);
  timer.unref();
  return timer;
}

module.exports = {
  MAX_ATTEMPTS,
  INTERVAL_MS,
  DEFAULT_BATCH_SIZE,
  nextRetryDelayMs,
  enqueueProductEmbedding,
  syncPendingEmbeddings,
  triggerEmbeddingSync,
  startEmbeddingSyncJob,
};
