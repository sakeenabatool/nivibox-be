const { rateLimit, ipKeyGenerator } = require("express-rate-limit");

const { integrationConfig } = require("../config/integrations");
const ApiError = require("../utils/ApiError");

/** In-memory limiter answering 429 RATE_LIMITED with Retry-After (same behaviour as aiRateLimit.js). */
function createLimiter({ identifier, limit, windowSeconds, keyGenerator, skipSuccessfulRequests = false }) {
    return rateLimit({
        windowMs: windowSeconds * 1000,
        limit,
        standardHeaders: "draft-8",
        legacyHeaders: false,
        identifier,
        keyGenerator,
        skipSuccessfulRequests,
        handler: (req, res, next) => {
            const resetTime = req.rateLimit?.resetTime;
            const seconds = resetTime ? Math.max(1, Math.ceil((resetTime.getTime() - Date.now()) / 1000)) : windowSeconds;
            res.set("Retry-After", String(seconds));
            next(new ApiError(429, "RATE_LIMITED", `Too many attempts. Try again in ${seconds} seconds.`));
        }
    });
}

const pairingCodeLimiter = createLimiter({
    identifier: "pairing-codes", limit: integrationConfig.codeLimit, windowSeconds: 600,
    keyGenerator: (req) => `user:${req.user.id}`
});

// Only failures count, so guessing codes is stopped without limiting real pairing.
const exchangeLimiter = createLimiter({
    identifier: "pairing-exchange", limit: integrationConfig.exchangeLimit, windowSeconds: 600,
    keyGenerator: (req) => `ip:${ipKeyGenerator(req.ip)}`, skipSuccessfulRequests: true
});

const agentLimiter = createLimiter({
    identifier: "agent", limit: integrationConfig.agentLimit, windowSeconds: 60,
    keyGenerator: (req) => `connection:${req.integration.id}`
});

module.exports = { pairingCodeLimiter, exchangeLimiter, agentLimiter };
