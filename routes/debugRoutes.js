const express = require("express");
const Sentry = require("@sentry/node");

const authenticate = require("../middleware/authenticate");
const pool = require("../config/db");

/**
 * Monitoring checks (Assignment 7). Mounted at /api/debug ONLY when
 * SENTRY_DEBUG_ROUTES=true and NODE_ENV is not production (see app.js).
 * Every route needs a session.
 *
 * POST /api/debug/sentry-error
 *   Throws an unexpected error: the client gets the normal safe 500 JSON and
 *   exactly one event reaches Sentry. Whatever body or query string is sent
 *   (e.g. fake private text) must NOT appear in that event: that is the point
 *   of the privacy check.
 *
 * POST /api/debug/db-error
 *   Runs a query against a table that does not exist. The PostgreSQL error
 *   (42P01) is not one the API maps to a 4xx, so it becomes a 500 and the
 *   Sentry issue shows the failing pg span in its trace.
 *
 * POST /api/debug/background-error
 *   Answers 202 at once, then fails in background work after the response,
 *   the way an e-mail or AI job can. Errors there never reach errorHandler,
 *   so they are captured explicitly (component=background-demo) and the
 *   server keeps running.
 */
const router = express.Router();

router.use(authenticate);

router.post("/sentry-error", () => {
    throw new Error("Controlled test error for Sentry monitoring (Assignment 7)");
});

router.post("/db-error", async (req, res) => {
    await pool.query("SELECT id FROM sentry_demo_missing_table WHERE id = $1", [1]);
    res.json({ success: true });
});

router.post("/background-error", (req, res) => {
    res.status(202).json({ success: true, message: "Background job started; it will fail on purpose." });

    setTimeout(() => {
        Promise.resolve()
            .then(() => {
                throw new Error("Controlled background job failure for Sentry monitoring (Assignment 7)");
            })
            .catch((err) => {
                Sentry.withScope((scope) => {
                    scope.setTag("component", "background-demo");
                    scope.setTag("error.code", "UNEXPECTED");
                    Sentry.captureException(err);
                });
            });
    }, 500);
});

module.exports = router;
