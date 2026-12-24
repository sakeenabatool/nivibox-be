const express = require("express");

const authenticate = require("../middleware/authenticate");
const requireAdmin = require("../middleware/requireAdmin");
const { validateBody, validateIdParams } = require("../middleware/validate");
const { decisionSchema } = require("../utils/schemas");
const adminController = require("../controllers/adminController");

/**
 * Admin API, mounted at /api/admin.
 *
 * authenticate + requireAdmin are applied to the WHOLE router here, before
 * any route is registered, so every admin endpoint (including ones added
 * later) is protected: anonymous -> 401, signed-in non-admin -> 403
 * ADMIN_REQUIRED, and the role is re-read from the database on every request.
 * They run before validation, so a non-admin learns nothing about the
 * endpoints' rules.
 *
 * Deliberately no "assign role" endpoint: admins are created only with the
 * CLI (npm run seed:admin).
 */
const router = express.Router();

router.use(authenticate, requireAdmin);

router.get("/moderation/queue", adminController.getQueue);
router.post(
    "/moderation/:type/:id/decision",
    validateIdParams("id"),
    validateBody(decisionSchema),
    adminController.decide
);

// Stripe SANDBOX payments (Assignment 8): who paid, how much, when.
router.get("/payments", adminController.listPayments);
router.get("/payments/:id", validateIdParams("id"), adminController.getPayment);

module.exports = router;
