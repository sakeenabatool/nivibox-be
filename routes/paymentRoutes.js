const express = require("express");

const authenticate = require("../middleware/authenticate");
const { validateBody } = require("../middleware/validate");
const paymentController = require("../controllers/paymentController");

/**
 * User payment API, mounted at /api/payments (Assignment 8, Stripe sandbox).
 * Every route here needs a signed-in user. The Stripe webhook is NOT in this
 * router: it is mounted separately in app.js (raw body, no cookie, verified
 * by its Stripe signature instead).
 *
 * There is deliberately no endpoint that sets a payment to paid or grants a
 * badge: only verified Stripe webhooks do that.
 */
const router = express.Router();

router.use(authenticate);

// validateBody({}) drops EVERY body field: a client-sent amount, currency,
// userId or product is never seen by the controller.
router.post("/badge/checkout", validateBody({}), paymentController.createBadgeCheckout);
router.get("/me", paymentController.getMyPayments);

module.exports = router;
