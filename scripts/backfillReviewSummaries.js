require("dotenv").config(
  process.env.NODE_ENV === "production" ? { path: ".env.production" } : {}
);

const prisma = require("../prismaClient");
const {
  isReviewSummaryConfigured,
  refreshProductReviewSummary,
} = require("../services/reviewSummaryService");

const DEFAULT_DELAY_MS = 12000;

function parseArgs(argv) {
  const options = {
    limit: null,
    delayMs: DEFAULT_DELAY_MS,
    dryRun: false,
    force: false,
  };

  for (const arg of argv) {
    if (arg === "--dry-run") {
      options.dryRun = true;
    } else if (arg === "--force") {
      options.force = true;
    } else if (arg.startsWith("--limit=")) {
      const value = Number(arg.split("=")[1]);
      if (!Number.isInteger(value) || value < 1) {
        throw new Error("--limit must be a positive integer");
      }
      options.limit = value;
    } else if (arg.startsWith("--delay-ms=")) {
      const value = Number(arg.split("=")[1]);
      if (!Number.isInteger(value) || value < 0 || value > 60000) {
        throw new Error("--delay-ms must be an integer between 0 and 60000");
      }
      options.delayMs = value;
    } else {
      throw new Error(`Unknown flag: ${arg}`);
    }
  }

  return options;
}

function sleep(ms) {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

async function backfillReviewSummaries({
  db = prisma,
  limit = null,
  delayMs = DEFAULT_DELAY_MS,
  dryRun = false,
  force = false,
  now = new Date(),
  logger = console,
} = {}) {
  if (!dryRun && !isReviewSummaryConfigured()) {
    throw new Error("Set TAVILY_API_KEY and GROQ_API_KEY before running backfill");
  }

  const products = await db.product.findMany({
    orderBy: { product_id: "asc" },
    ...(limit ? { take: limit } : {}),
    select: {
      product_id: true,
      name: true,
      reviewSummary: {
        select: { status: true, expires_at: true },
      },
    },
  });

  const stats = {
    dryRun,
    force,
    scanned: products.length,
    due: 0,
    ready: 0,
    notFound: 0,
    skipped: 0,
    failed: 0,
  };

  for (let i = 0; i < products.length; i++) {
    const product = products[i];
    const existing = product.reviewSummary;
    const isFresh =
      existing &&
      (existing.status === "READY" || existing.status === "NOT_FOUND") &&
      existing.expires_at &&
      existing.expires_at.getTime() > now.getTime();

    if (!force && isFresh) {
      stats.skipped += 1;
      continue;
    }

    stats.due += 1;
    if (dryRun) {
      logger.log(`[review-backfill] Would refresh: ${product.name}`);
      continue;
    }

    try {
      const result = await refreshProductReviewSummary(product.product_id, {
        db,
        force,
        now,
      });
      if (result.skipped) {
        stats.skipped += 1;
      } else if (result.status === "READY") {
        stats.ready += 1;
        logger.log(`[review-backfill] READY: ${product.name}`);
      } else {
        stats.notFound += 1;
        logger.log(`[review-backfill] NOT_FOUND: ${product.name}`);
      }
    } catch (err) {
      stats.failed += 1;
      logger.error(`[review-backfill] FAILED: ${product.name} -> ${err.message}`);
    }

    if (i < products.length - 1 && delayMs > 0) {
      await sleep(delayMs);
    }
  }

  return stats;
}

if (require.main === module) {
  (async () => {
    const options = parseArgs(process.argv.slice(2));
    const stats = await backfillReviewSummaries(options);
    console.log("[review-backfill] Summary:", JSON.stringify(stats));
    if (stats.failed > 0) {
      process.exitCode = 1;
    }
  })()
    .catch((err) => {
      console.error("[review-backfill] Error:", err.message || err.name);
      process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
}

module.exports = {
  parseArgs,
  backfillReviewSummaries,
};
