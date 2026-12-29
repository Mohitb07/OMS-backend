const { StatusCodes } = require("http-status-codes");
const { validationResult } = require("express-validator");
const ValidationError = require("../errors/ValidationError");
const {
  isAssistantConfigured,
  runShoppingAssistant,
  streamShoppingAssistant,
} = require("../services/shoppingAssistant");

function validateChatRequest(req) {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    const result = errors.formatWith(({ msg, param }) => {
      return { message: msg, property: param };
    });
    throw new ValidationError("Incorrect data", result.array());
  }
}

const chat = async (req, res, next) => {
  validateChatRequest(req);
  const { message, history, currentProductId } = req.body;

  try {
    const result = await runShoppingAssistant({
      message,
      history,
      currentProductId,
    });
    return res.status(StatusCodes.OK).json(result);
  } catch (error) {
    if (error.code === "ASSISTANT_NOT_CONFIGURED") {
      return res.status(StatusCodes.SERVICE_UNAVAILABLE).json({
        message: "AI Shopping Assistant is currently unavailable.",
      });
    }
    if (error.code === "ASSISTANT_INVALID_INPUT") {
      return res.status(StatusCodes.BAD_REQUEST).json({
        message: error.message,
      });
    }
    if (error.code === "ASSISTANT_RATE_LIMITED") {
      return res.status(StatusCodes.TOO_MANY_REQUESTS).json({
        message: "The assistant is busy right now. Please try again in a moment.",
      });
    }
    if (error.code === "ASSISTANT_UPSTREAM_ERROR") {
      console.error("[assistant] Upstream error:", error.message);
      return res.status(StatusCodes.BAD_GATEWAY).json({
        message: "Unable to generate a response right now. Please try again.",
      });
    }
    return next(error);
  }
};

const chatStream = async (req, res) => {
  validateChatRequest(req);

  if (!isAssistantConfigured()) {
    return res.status(StatusCodes.SERVICE_UNAVAILABLE).json({
      message: "AI Shopping Assistant is currently unavailable.",
    });
  }

  const { message, history, currentProductId } = req.body;
  const abortController = new AbortController();

  // Listen on res (not req) because req emits "close" after POST body parsing in Node 20.
  res.on("close", () => {
    if (!res.writableEnded) {
      abortController.abort();
    }
  });

  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  if (typeof res.flushHeaders === "function") {
    res.flushHeaders();
  }

  const writeEvent = (event, data) => {
    if (res.writableEnded || abortController.signal.aborted) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  writeEvent("status", { label: "Thinking..." });

  try {
    await streamShoppingAssistant({
      message,
      history,
      currentProductId,
      signal: abortController.signal,
      onEvent: ({ event, data }) => writeEvent(event, data),
    });
  } catch (error) {
    if (error.name === "AbortError" || abortController.signal.aborted) {
      return;
    }
    if (error.code === "ASSISTANT_RATE_LIMITED") {
      writeEvent("error", {
        message: "The assistant is busy right now. Please try again in a moment.",
      });
    } else if (error.code === "ASSISTANT_INVALID_INPUT") {
      writeEvent("error", { message: error.message });
    } else {
      console.error("[assistant] Stream error:", error.message);
      writeEvent("error", {
        message: "Unable to generate a response right now. Please try again.",
      });
    }
  } finally {
    if (!res.writableEnded) {
      res.end();
    }
  }
};

module.exports = {
  chat,
  chatStream,
};
