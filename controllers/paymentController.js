const paymentService = require("../services/paymentService");
const { constructWebhookEvent } = require("../services/stripeClient");
const { sendSuccess } = require("../utils/respond");
const { parsePagination, buildMeta } = require("../utils/pagination");
const ApiError = require("../utils/ApiError");

// POST /api/payments/badge/checkout   (body ignored: no amount, user or product from the browser)
async function createBadgeCheckout(req, res) {
    const result = await paymentService.createBadgeCheckout(req.user.id);
    res.set("Cache-Control", "private, no-store");
    sendSuccess(res, result.reused ? 200 : 201, result);
}

// GET /api/payments/me — own offer, badge state and transactions (newest first)
async function getMyPayments(req, res) {
    const pagination = parsePagination(req.query);
    const { total, ...data } = await paymentService.getMyPayments(req.user.id, pagination);
    res.set("Cache-Control", "private, no-store");
    sendSuccess(res, 200, data, buildMeta(total, pagination));
}

/**
 * POST /api/payments/stripe/webhook — called by Stripe, not the browser (no
 * session cookie). Mounted in app.js BEFORE express.json() with
 * express.raw(), so req.body is the exact bytes Stripe signed.
 */
async function stripeWebhook(req, res) {
    const signature = req.headers["stripe-signature"];
    if (typeof signature !== "string" || signature.length === 0 || signature.length > 2000 || !Buffer.isBuffer(req.body)) {
        throw new ApiError(400, "WEBHOOK_SIGNATURE_INVALID", "Missing or invalid Stripe signature");
    }

    let event;
    try {
        event = constructWebhookEvent(req.body, signature);
    } catch (err) {
        if (err instanceof ApiError) throw err;   // 503: webhook secret not configured
        // Forged, altered or too old: never processed. No body is logged.
        console.warn("Stripe webhook rejected: signature verification failed.");
        throw new ApiError(400, "WEBHOOK_SIGNATURE_INVALID", "Missing or invalid Stripe signature");
    }

    if (typeof event.id !== "string" || !/^evt_[A-Za-z0-9_]{1,250}$/.test(event.id) || typeof event.type !== "string") {
        throw new ApiError(400, "WEBHOOK_EVENT_INVALID", "Unexpected Stripe event");
    }

    const result = await paymentService.handleWebhookEvent(event);
    // Ids and outcome only: no payload, customer or card data in logs.
    console.log(`Stripe webhook ${event.type} ${event.id}: ${result.outcome}${result.transactionId ? ` (transaction ${result.transactionId})` : ""}`);
    res.json({ received: true, duplicate: result.duplicate });
}

module.exports = { createBadgeCheckout, getMyPayments, stripeWebhook };
