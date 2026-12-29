const express = require("express");
const { body } = require("express-validator");
const rateLimit = require("express-rate-limit");
const { StatusCodes } = require("http-status-codes");

const assistantController = require("../controllers/assistantController");
const {
  MAX_MESSAGE_CHARS,
  MAX_HISTORY_MESSAGES,
} = require("../services/shoppingAssistant");

const MAX_HISTORY_CONTENT_CHARS = 600;

// Protect Groq free-tier quota from abusive bursts.
const assistantLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) => {
    res.status(StatusCodes.TOO_MANY_REQUESTS).json({
      message: "Too many assistant messages. Please wait a minute and try again.",
      errors: [
        {
          message:
            "Too many assistant messages. Please wait a minute and try again.",
        },
      ],
    });
  },
});

const chatValidators = [
  body("message")
    .isString()
    .withMessage("Message must be a string")
    .trim()
    .isLength({ min: 1, max: MAX_MESSAGE_CHARS })
    .withMessage(`Message must be between 1 and ${MAX_MESSAGE_CHARS} characters`),
  body("history")
    .optional()
    .isArray({ max: MAX_HISTORY_MESSAGES })
    .withMessage(`History must be an array with at most ${MAX_HISTORY_MESSAGES} messages`),
  body("history.*.role")
    .isIn(["user", "assistant"])
    .withMessage("Each history role must be 'user' or 'assistant'"),
  body("history.*.content")
    .isString()
    .withMessage("Each history content must be a string")
    .trim()
    .isLength({ min: 1, max: MAX_HISTORY_CONTENT_CHARS })
    .withMessage(
      `Each history message must be between 1 and ${MAX_HISTORY_CONTENT_CHARS} characters`
    ),
  body("currentProductId")
    .optional({ nullable: true })
    .isString()
    .withMessage("currentProductId must be a string")
    .trim()
    .isLength({ max: 100 })
    .withMessage("currentProductId is too long"),
];

const router = new express.Router();

router.post("/chat", assistantLimiter, chatValidators, assistantController.chat);
router.post(
  "/chat/stream",
  assistantLimiter,
  chatValidators,
  assistantController.chatStream
);

module.exports = router;
