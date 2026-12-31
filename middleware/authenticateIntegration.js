const Sentry = require("@sentry/node");

const ApiError = require("../utils/ApiError");
const integrationService = require("../services/integrationService");

/**
 * Protects /api/agent with "Authorization: Bearer <integration token>".
 * The session cookie is never read here, and this token is never accepted by
 * the cookie routes. The bridge names its provider in X-Nivibox-Provider, which
 * must be the one the token was issued for. The user comes from the connection
 * row, never from the request.
 */
async function authenticateIntegration(req, res, next) {
    const match = /^Bearer (\S{1,128})$/.exec(req.get("authorization") || "");
    const { user, connection } = await integrationService.authenticateToken(match && match[1], req.get("x-nivibox-provider"));

    req.user = user;
    req.integration = connection;
    Sentry.setUser({ id: String(user.id) });
    next();
}

/** 403 unless the connection was granted `scope`. */
function requireScope(scope) {
    return (req, res, next) => {
        if (!req.integration.scopes.includes(scope)) {
            throw ApiError.forbidden(`This connection does not have the ${scope} permission`, "SCOPE_REQUIRED");
        }
        next();
    };
}

module.exports = { authenticateIntegration, requireScope };
