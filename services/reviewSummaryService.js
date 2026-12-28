const axios = require("axios");
const prisma = require("../prismaClient");

const TAVILY_SEARCH_URL = "https://api.tavily.com/search";
const GROQ_CHAT_URL = "https://api.groq.com/openai/v1/chat/completions";
const DEFAULT_GROQ_MODEL = "openai/gpt-oss-20b";
const DEFAULT_TTL_DAYS = 30;
const FAILED_RETRY_MS = 60 * 60 * 1000;
const HTTP_TIMEOUT_MS = 15000;
const MAX_SOURCES = 5;
const MAX_SNIPPET_CHARS = 900;
const MAX_SUMMARY_CHARS = 1000;
const MAX_LIST_ITEMS = 5;
const MAX_ITEM_CHARS = 140;
const GROQ_MAX_RETRIES = 2;
const DEFAULT_GROQ_RETRY_MS = 18000;

function getReviewSummaryConfig() {
  const tavilyApiKey = (process.env.TAVILY_API_KEY || "").trim();
  const groqApiKey = (process.env.GROQ_API_KEY || "").trim();
  const groqModel = (process.env.GROQ_MODEL || DEFAULT_GROQ_MODEL).trim();
  const rawTtl = Number(process.env.REVIEW_SUMMARY_TTL_DAYS);
  const ttlDays =
    Number.isInteger(rawTtl) && rawTtl >= 1 && rawTtl <= 90
      ? rawTtl
      : DEFAULT_TTL_DAYS;

  return {
    tavilyApiKey,
    groqApiKey,
    groqModel,
    ttlDays,
  };
}

function isReviewSummaryConfigured(config = getReviewSummaryConfig()) {
  return Boolean(config.tavilyApiKey && config.groqApiKey);
}

function sanitizePlainText(input, maxLen) {
  if (!input || typeof input !== "string") return "";
  const cleaned = input.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
  return maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

function isSafeHttpUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return false;
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function buildReviewSearchQuery(product) {
  if (!product?.name || typeof product.name !== "string") return "";
  const brandName =
    typeof product.brand === "string"
      ? product.brand.trim()
      : product.brand?.name?.trim() || "";

  // Drop marketing boilerplate after ":" or "|" and clean corrupted "??" tokens.
  let coreName = product.name.split(/\s*[:|]\s*/)[0].trim();
  if (brandName) {
    coreName = coreName
      .split(/\s+/)
      .filter((token) => !/\?{2,}/.test(token))
      .join(" ");
  } else {
    coreName = coreName.replace(/\?{2,}/g, "");
  }

  coreName = coreName.replace(/\s+/g, " ").trim();
  if (coreName.length > 90) {
    coreName = coreName.slice(0, 90).replace(/\s+\S*$/, "").trim();
  }

  const base =
    brandName && !coreName.toLowerCase().includes(brandName.toLowerCase())
      ? `${brandName} ${coreName}`
      : coreName || brandName;

  return sanitizePlainText(`${base} review pros cons`, 280);
}

function normalizeSources(rawResults) {
  if (!Array.isArray(rawResults)) return [];
  const seen = new Set();
  const sources = [];

  for (const item of rawResults) {
    const url = typeof item?.url === "string" ? item.url.trim() : "";
    const content = sanitizePlainText(item?.content, MAX_SNIPPET_CHARS);
    if (!isSafeHttpUrl(url) || !content || seen.has(url)) continue;

    seen.add(url);
    const title = sanitizePlainText(item?.title, 180) || new URL(url).hostname;
    sources.push({ title, url, content });
    if (sources.length >= MAX_SOURCES) break;
  }

  return sources;
}

async function fetchTavilyReviews(
  searchQuery,
  config = getReviewSummaryConfig(),
  httpClient = axios
) {
  const response = await httpClient.post(
    TAVILY_SEARCH_URL,
    {
      query: searchQuery,
      search_depth: "basic",
      max_results: MAX_SOURCES,
      include_answer: false,
    },
    {
      timeout: HTTP_TIMEOUT_MS,
      headers: {
        Authorization: `Bearer ${config.tavilyApiKey}`,
        "Content-Type": "application/json",
      },
    }
  );

  return normalizeSources(response?.data?.results);
}

function parseAndValidateSummary(rawContent) {
  if (!rawContent || typeof rawContent !== "string") {
    throw new Error("Groq returned an empty response");
  }

  let candidate = rawContent.trim();
  const fencedMatch = candidate.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fencedMatch) {
    candidate = fencedMatch[1].trim();
  } else {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start !== -1 && end > start) {
      candidate = candidate.slice(start, end + 1);
    }
  }

  let parsed;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    throw new Error("Groq returned invalid JSON");
  }

  if (!parsed || typeof parsed !== "object") {
    throw new Error("Groq JSON payload must be an object");
  }

  const found = parsed.found === true;
  if (!found) {
    return { found: false, summary: "", pros: [], cons: [] };
  }

  const summary = sanitizePlainText(parsed.summary, MAX_SUMMARY_CHARS);
  const cleanList = (arr) =>
    Array.isArray(arr)
      ? arr
          .map((item) => sanitizePlainText(item, MAX_ITEM_CHARS))
          .filter(Boolean)
          .slice(0, MAX_LIST_ITEMS)
      : [];

  const pros = cleanList(parsed.pros);
  const cons = cleanList(parsed.cons);

  if (!summary) {
    return { found: false, summary: "", pros: [], cons: [] };
  }

  return { found: true, summary, pros, cons };
}

async function summarizeWithGroq(
  productName,
  sources,
  config = getReviewSummaryConfig(),
  httpClient = axios
) {
  const snippetBlock = sources
    .map((s, idx) => `[${idx + 1}] ${s.title} (${s.url})\n${s.content}`)
    .join("\n\n");

  const systemPrompt = [
    "You summarize public web reviews for an ecommerce product page.",
    "Use ONLY facts explicitly supported by the provided web snippets.",
    "Do NOT invent ratings, prices, specs, URLs, or claims.",
    "Respond strictly with a single valid JSON object (no markdown fences, no commentary) matching:",
    '{"found": boolean, "summary": string, "pros": string[], "cons": string[]}',
    "- If snippets clearly review this product, set found=true, write a neutral 1-2 sentence summary, 3-5 short pros, and 2-4 short cons.",
    "- If snippets are unrelated or lack real review feedback for this product, set found=false with empty summary/arrays.",
  ].join("\n");

  const userPrompt = `Product: ${productName}\n\nWeb snippets:\n${snippetBlock}`;

  let response;
  for (let attempt = 0; attempt <= GROQ_MAX_RETRIES; attempt++) {
    try {
      response = await httpClient.post(
        GROQ_CHAT_URL,
        {
          model: config.groqModel,
          temperature: 0.2,
          max_tokens: 1500,
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userPrompt },
          ],
        },
        {
          timeout: HTTP_TIMEOUT_MS,
          headers: {
            Authorization: `Bearer ${config.groqApiKey}`,
            "Content-Type": "application/json",
          },
        }
      );
      break;
    } catch (err) {
      const status = err?.response?.status;
      if (status !== 429 || attempt === GROQ_MAX_RETRIES) {
        throw err;
      }
      const retryAfterSec = Number(err?.response?.headers?.["retry-after"]);
      const waitMs =
        Number.isFinite(retryAfterSec) && retryAfterSec > 0
          ? Math.min(Math.ceil(retryAfterSec * 1000) + 1000, 65000)
          : DEFAULT_GROQ_RETRY_MS;
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }

  const rawContent = response?.data?.choices?.[0]?.message?.content;
  return parseAndValidateSummary(rawContent);
}

function formatPublicSummary(row) {
  if (!row || row.status !== "READY") return null;
  const safeSources = Array.isArray(row.sources)
    ? row.sources
        .filter((s) => s && isSafeHttpUrl(s.url) && typeof s.title === "string")
        .map((s) => ({ title: s.title, url: s.url }))
        .slice(0, MAX_SOURCES)
    : [];

  return {
    product_id: row.product_id,
    summary: row.summary,
    pros: Array.isArray(row.pros) ? row.pros : [],
    cons: Array.isArray(row.cons) ? row.cons : [],
    sources: safeSources,
    fetched_at: row.fetched_at,
    updatedAt: row.updatedAt,
  };
}

function truncateSafeError(err, config) {
  let message =
    err?.response?.data?.error?.message ||
    err?.response?.data?.error ||
    err?.message ||
    err?.name ||
    "Unknown error";
  if (typeof message !== "string") message = String(message);
  if (config?.tavilyApiKey) message = message.replaceAll(config.tavilyApiKey, "[redacted]");
  if (config?.groqApiKey) message = message.replaceAll(config.groqApiKey, "[redacted]");
  return message.slice(0, 500);
}

async function getCachedReviewSummary(productId, { db = prisma } = {}) {
  const product = await db.product.findUnique({
    where: { product_id: productId },
    select: {
      product_id: true,
      reviewSummary: true,
    },
  });

  if (!product) {
    return null;
  }

  return {
    reviewSummary: formatPublicSummary(product.reviewSummary),
  };
}

async function refreshProductReviewSummary(
  productId,
  {
    db = prisma,
    httpClient = axios,
    force = false,
    now = new Date(),
  } = {}
) {
  const product = await db.product.findUnique({
    where: { product_id: productId },
    select: {
      product_id: true,
      name: true,
      brand: { select: { name: true } },
      reviewSummary: true,
    },
  });

  if (!product) {
    return null;
  }

  const existing = product.reviewSummary;
  const isFresh =
    existing &&
    (existing.status === "READY" || existing.status === "NOT_FOUND") &&
    existing.expires_at &&
    existing.expires_at.getTime() > now.getTime();

  if (!force && isFresh) {
    return {
      skipped: true,
      status: existing.status,
      reviewSummary: formatPublicSummary(existing),
    };
  }

  const config = getReviewSummaryConfig();
  if (!isReviewSummaryConfigured(config)) {
    const err = new Error("TAVILY_API_KEY and GROQ_API_KEY must be configured");
    err.code = "REVIEW_SUMMARY_NOT_CONFIGURED";
    throw err;
  }

  const searchQuery = buildReviewSearchQuery(product);
  const expiresAt = new Date(now.getTime() + config.ttlDays * 24 * 60 * 60 * 1000);

  try {
    const sources = await fetchTavilyReviews(searchQuery, config, httpClient);
    if (sources.length === 0) {
      const saved = await db.productReviewSummary.upsert({
        where: { product_id: productId },
        create: {
          product_id: productId,
          search_query: searchQuery,
          status: "NOT_FOUND",
          model: config.groqModel,
          fetched_at: now,
          expires_at: expiresAt,
          last_error: null,
        },
        update: {
          search_query: searchQuery,
          summary: null,
          pros: [],
          cons: [],
          sources: [],
          status: "NOT_FOUND",
          model: config.groqModel,
          fetched_at: now,
          expires_at: expiresAt,
          last_error: null,
        },
      });
      return {
        skipped: false,
        status: saved.status,
        reviewSummary: null,
      };
    }

    const parsed = await summarizeWithGroq(product.name, sources, config, httpClient);
    if (!parsed.found) {
      const saved = await db.productReviewSummary.upsert({
        where: { product_id: productId },
        create: {
          product_id: productId,
          search_query: searchQuery,
          status: "NOT_FOUND",
          model: config.groqModel,
          fetched_at: now,
          expires_at: expiresAt,
          last_error: null,
        },
        update: {
          search_query: searchQuery,
          summary: null,
          pros: [],
          cons: [],
          sources: [],
          status: "NOT_FOUND",
          model: config.groqModel,
          fetched_at: now,
          expires_at: expiresAt,
          last_error: null,
        },
      });
      return {
        skipped: false,
        status: saved.status,
        reviewSummary: null,
      };
    }

    // Store source URLs/titles directly from Tavily (never LLM-generated URLs).
    const publicSources = sources.map((s) => ({ title: s.title, url: s.url }));
    const saved = await db.productReviewSummary.upsert({
      where: { product_id: productId },
      create: {
        product_id: productId,
        search_query: searchQuery,
        summary: parsed.summary,
        pros: parsed.pros,
        cons: parsed.cons,
        sources: publicSources,
        model: config.groqModel,
        status: "READY",
        fetched_at: now,
        expires_at: expiresAt,
        last_error: null,
      },
      update: {
        search_query: searchQuery,
        summary: parsed.summary,
        pros: parsed.pros,
        cons: parsed.cons,
        sources: publicSources,
        model: config.groqModel,
        status: "READY",
        fetched_at: now,
        expires_at: expiresAt,
        last_error: null,
      },
    });

    return {
      skipped: false,
      status: saved.status,
      reviewSummary: formatPublicSummary(saved),
    };
  } catch (err) {
    const safeError = truncateSafeError(err, config);
    if (existing?.status === "READY") {
      // Preserve an existing good cached summary if a refresh fails transiently.
      await db.productReviewSummary.update({
        where: { product_id: productId },
        data: { last_error: safeError },
      });
    } else {
      await db.productReviewSummary.upsert({
        where: { product_id: productId },
        create: {
          product_id: productId,
          search_query: searchQuery,
          status: "FAILED",
          model: config.groqModel,
          fetched_at: now,
          expires_at: new Date(now.getTime() + FAILED_RETRY_MS),
          last_error: safeError,
        },
        update: {
          search_query: searchQuery,
          status: "FAILED",
          model: config.groqModel,
          fetched_at: now,
          expires_at: new Date(now.getTime() + FAILED_RETRY_MS),
          last_error: safeError,
        },
      });
    }
    throw new Error(safeError);
  }
}

module.exports = {
  getReviewSummaryConfig,
  isReviewSummaryConfigured,
  buildReviewSearchQuery,
  normalizeSources,
  fetchTavilyReviews,
  parseAndValidateSummary,
  summarizeWithGroq,
  formatPublicSummary,
  getCachedReviewSummary,
  refreshProductReviewSummary,
};
