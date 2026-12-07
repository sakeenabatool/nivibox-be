const express = require("express");

const authenticate = require("../middleware/authenticate");
const { createAiRateLimiter } = require("../middleware/aiRateLimit");
const { validateBody, validateIdParams } = require("../middleware/validate");
const { categorySuggestionSchema, summarySuggestionSchema } = require("../utils/schemas");
const aiController = require("../controllers/aiController");

/**
 * AI endpoints, mounted at /api/ai. Every route: signed in (401 otherwise),
 * then the per-user AI rate limit (429 RATE_LIMITED), then validation.
 * One limiter for the whole router: all AI endpoints share a user's budget.
 */
const router = express.Router();

router.use(authenticate, createAiRateLimiter());

router.post("/category-suggestions", validateBody(categorySuggestionSchema), aiController.suggestCategories);
router.post(
    "/posts/:id/summary-suggestion",
    validateIdParams("id"),
    validateBody(summarySuggestionSchema),
    aiController.suggestSummary
);

module.exports = router;
