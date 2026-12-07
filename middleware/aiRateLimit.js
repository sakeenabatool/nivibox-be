const { rateLimit } = require("express-rate-limit");

const { aiConfig } = require("../config/ai");
const ApiError = require("../utils/ApiError");

/**
 * Per-user rate limit for the AI endpoints (/api/ai/*): at most
 * AI_RATE_LIMIT_MAX requests per AI_RATE_LIMIT_WINDOW_SECONDS for each
 * signed-in user (defaults: 10 per 60 s). It runs AFTER authenticate, so the
 * key is the user id, never the IP address: users behind one NAT do not share
 * a budget, and changing IP does not reset it.
 *
 * Every request counts, including rejected ones (validation errors, provider
 * failures): each one is work for the server, and a failing provider must not
 * be hammered.
 *
 * Over the limit: 429 RATE_LIMITED in the API's normal error format, with
 * Retry-After (seconds) and the standard RateLimit / RateLimit-Policy headers.
 *
 * The counters live in this process's memory, so they reset on restart and
 * are not shared between several server processes (fine for this app's one
 * process; a shared store such as Redis would be needed to scale out).
 */
function createAiRateLimiter({ max = aiConfig.rateLimitMax, windowSeconds = aiConfig.rateLimitWindowSeconds } = {}) {
    return rateLimit({
        windowMs: windowSeconds * 1000,
        limit: max,
        standardHeaders: "draft-8",
        legacyHeaders: false,
        identifier: "ai",
        keyGenerator: (req) => `user:${req.user.id}`,
        handler: (req, res, next) => {
            const resetTime = req.rateLimit?.resetTime;
            const seconds = resetTime
                ? Math.max(1, Math.ceil((resetTime.getTime() - Date.now()) / 1000))
                : windowSeconds;
            res.set("Retry-After", String(seconds));
            next(new ApiError(429, "RATE_LIMITED",
                `Too many AI requests. You can make ${max} every ${windowSeconds} seconds; try again in ${seconds} seconds.`));
        }
    });
}

module.exports = { createAiRateLimiter };
