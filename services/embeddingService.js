const crypto = require("crypto");
const path = require("path");
const sanitizeHtml = require("sanitize-html");

const DEFAULT_MODEL = "Xenova/all-MiniLM-L6-v2";
const DEFAULT_DTYPE = "q8";
const DEFAULT_DIMENSIONS = 384;
const DEFAULT_CACHE_DIR = "./.model-cache";
const DEFAULT_MAX_DISTANCE = 0.7;
const QUERY_CACHE_MAX = 200;
const QUERY_CACHE_TTL_MS = 5 * 60 * 1000;

let extractorPromise = null;
let loadedModelId = null;

// Bounded LRU/TTL cache keyed by `${modelId}\n${normalizedQuery}`.
const queryCache = new Map();

function isEmbeddingEnabled() {
  return process.env.EMBEDDING_ENABLED === "true";
}

function getEmbeddingConfig() {
  const model = (process.env.EMBEDDING_MODEL || DEFAULT_MODEL).trim();
  const dtype = (process.env.EMBEDDING_DTYPE || DEFAULT_DTYPE).trim();

  const rawDims = Number(process.env.EMBEDDING_DIMENSIONS || DEFAULT_DIMENSIONS);
  const dimensions =
    Number.isInteger(rawDims) && rawDims > 0 ? rawDims : DEFAULT_DIMENSIONS;

  const rawMaxDist = Number(process.env.SEMANTIC_SEARCH_MAX_DISTANCE);
  const maxDistance =
    Number.isFinite(rawMaxDist) && rawMaxDist > 0 && rawMaxDist <= 2
      ? rawMaxDist
      : DEFAULT_MAX_DISTANCE;

  const cacheDir = path.resolve(
    process.env.EMBEDDING_CACHE_DIR || DEFAULT_CACHE_DIR
  );

  return {
    model,
    dtype,
    dimensions,
    modelId: `${model}@${dtype}`,
    cacheDir,
    maxDistance,
  };
}

function stripHtml(input) {
  if (!input || typeof input !== "string") return "";
  // Add spacing around block elements so "</p><p>" doesn't fuse words together.
  const spaced = input.replace(
    /<\/?(?:p|div|br|li|ul|ol|h[1-6]|tr|td|th)\b[^>]*>/gi,
    " "
  );
  const plain = sanitizeHtml(spaced, {
    allowedTags: [],
    allowedAttributes: {},
  });
  return plain.replace(/\s+/g, " ").trim();
}

function buildProductEmbeddingText(product) {
  if (!product) return "";
  const parts = [];

  if (product.name && typeof product.name === "string") {
    parts.push(`Product: ${product.name.trim()}`);
  }
  const categoryName =
    typeof product.category === "string"
      ? product.category
      : product.category?.name;
  if (categoryName && categoryName.trim()) {
    parts.push(`Category: ${categoryName.trim()}`);
  }
  const brandName =
    typeof product.brand === "string" ? product.brand : product.brand?.name;
  if (brandName && brandName.trim()) {
    parts.push(`Brand: ${brandName.trim()}`);
  }

  const description = stripHtml(product.description);
  if (description) {
    parts.push(`Description: ${description}`);
  }

  return parts.join(". ").trim();
}

function computeContentHash(text, modelId = getEmbeddingConfig().modelId) {
  return crypto
    .createHash("sha256")
    .update(`${modelId}\n${text || ""}`)
    .digest("hex");
}

function normalizeQueryText(query) {
  if (!query || typeof query !== "string") return "";
  return query.trim().toLowerCase().replace(/\s+/g, " ");
}

function toVectorLiteral(vector, expectedDims = getEmbeddingConfig().dimensions) {
  if (!Array.isArray(vector) || vector.length !== expectedDims) {
    throw new Error(
      `Expected ${expectedDims}-dimensional embedding, received ${
        Array.isArray(vector) ? vector.length : typeof vector
      }`
    );
  }
  for (let i = 0; i < vector.length; i++) {
    if (typeof vector[i] !== "number" || !Number.isFinite(vector[i])) {
      throw new Error(`Invalid embedding component at index ${i}`);
    }
  }
  return `[${vector.join(",")}]`;
}

async function getExtractor() {
  const { model, dtype, modelId, cacheDir } = getEmbeddingConfig();

  if (extractorPromise && loadedModelId === modelId) {
    return extractorPromise;
  }

  loadedModelId = modelId;
  extractorPromise = (async () => {
    // Dynamic import keeps CommonJS compatible across @huggingface/transformers versions.
    const { pipeline, env } = await import("@huggingface/transformers");
    env.cacheDir = cacheDir;
    return pipeline("feature-extraction", model, { dtype });
  })().catch((err) => {
    // Allow retries if a transient download/init error happens.
    if (loadedModelId === modelId) {
      extractorPromise = null;
      loadedModelId = null;
    }
    throw err;
  });

  return extractorPromise;
}

function assertVectorDimensions(vector, dimensions) {
  if (!Array.isArray(vector) || vector.length !== dimensions) {
    throw new Error(
      `Embedding dimension mismatch: expected ${dimensions}, got ${
        Array.isArray(vector) ? vector.length : typeof vector
      }`
    );
  }
}

async function embedText(text) {
  const normalized = typeof text === "string" ? text.trim() : "";
  if (!normalized) {
    throw new Error("Cannot embed empty text");
  }
  const { dimensions } = getEmbeddingConfig();
  const extractor = await getExtractor();
  const output = await extractor(normalized, {
    pooling: "mean",
    normalize: true,
  });
  const rows = output.tolist();
  const vector = Array.isArray(rows[0]) ? rows[0] : rows;
  assertVectorDimensions(vector, dimensions);
  return vector;
}

async function embedBatch(texts, { batchSize = 8 } = {}) {
  if (!Array.isArray(texts) || texts.length === 0) return [];
  const { dimensions } = getEmbeddingConfig();
  const size = Math.max(1, Math.min(Number(batchSize) || 8, 32));
  const extractor = await getExtractor();
  const results = [];

  for (let i = 0; i < texts.length; i += size) {
    const slice = texts
      .slice(i, i + size)
      .map((t) => (typeof t === "string" ? t.trim() : ""));
    if (slice.some((t) => !t)) {
      throw new Error("Cannot embed empty text in batch");
    }
    const output = await extractor(slice, {
      pooling: "mean",
      normalize: true,
    });
    const rows = output.tolist();
    const vectors = slice.length === 1 && !Array.isArray(rows[0]) ? [rows] : rows;
    for (const vec of vectors) {
      assertVectorDimensions(vec, dimensions);
      results.push(vec);
    }
  }

  return results;
}

function readCache(key) {
  const entry = queryCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    queryCache.delete(key);
    return null;
  }
  // Refresh insertion order for LRU eviction.
  queryCache.delete(key);
  queryCache.set(key, entry);
  return entry.vector;
}

function writeCache(key, vector) {
  if (queryCache.has(key)) queryCache.delete(key);
  while (queryCache.size >= QUERY_CACHE_MAX) {
    const oldestKey = queryCache.keys().next().value;
    queryCache.delete(oldestKey);
  }
  queryCache.set(key, { vector, expiresAt: Date.now() + QUERY_CACHE_TTL_MS });
}

async function embedQuery(query) {
  const normalized = normalizeQueryText(query);
  if (!normalized) {
    throw new Error("Cannot embed empty query");
  }
  const { modelId } = getEmbeddingConfig();
  const cacheKey = `${modelId}\n${normalized}`;
  const cached = readCache(cacheKey);
  if (cached) return cached;

  const vector = await embedText(normalized);
  writeCache(cacheKey, vector);
  return vector;
}

async function warmEmbeddingModel() {
  if (!isEmbeddingEnabled()) return false;
  await getExtractor();
  return true;
}

function clearEmbeddingCache() {
  queryCache.clear();
}

function resetModelCache() {
  extractorPromise = null;
  loadedModelId = null;
}

module.exports = {
  isEmbeddingEnabled,
  getEmbeddingConfig,
  stripHtml,
  buildProductEmbeddingText,
  computeContentHash,
  toVectorLiteral,
  embedText,
  embedBatch,
  embedQuery,
  warmEmbeddingModel,
  clearEmbeddingCache,
  resetModelCache,
};
