const express = require("express");

const aiJobController = require("../controllers/aiJobController");
const authenticate = require("../middleware/authenticate");
const { validateIdParams } = require("../middleware/validate");
const { createAiRateLimiter } = require("../middleware/aiRateLimit");

const router = express.Router();
router.use(authenticate);

router.get("/", aiJobController.listJobs);
router.get("/:id", validateIdParams("id"), aiJobController.getJob);
// Retrying spends API credits: the same per-user limit as /api/ai/*.
router.post("/:id/retry", createAiRateLimiter(), validateIdParams("id"), aiJobController.retryJob);

module.exports = router;
