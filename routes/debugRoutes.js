const express = require("express");

const authenticate = require("../middleware/authenticate");

/**
 * Monitoring checks (Assignment 7). Mounted at /api/debug ONLY when
 * SENTRY_DEBUG_ROUTES=true and NODE_ENV is not production (see app.js).
 *
 * POST /api/debug/sentry-error  (signed in)
 *   Throws an unexpected error: the client gets the normal safe 500 JSON and
 *   exactly one event reaches Sentry. Whatever body or query string is sent
 *   (e.g. fake private text) must NOT appear in that event: that is the point
 *   of the privacy check.
 */
const router = express.Router();

router.post("/sentry-error", authenticate, () => {
    throw new Error("Controlled test error for Sentry monitoring (Assignment 7)");
});

module.exports = router;
