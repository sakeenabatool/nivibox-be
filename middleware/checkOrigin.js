const ApiError = require("../utils/ApiError");

const STATE_CHANGING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * CSRF defence in depth (alongside SameSite=Lax cookies and strict CORS).
 * Browsers always send an Origin header on cross-origin POST/PUT/PATCH/DELETE
 * requests. If one is present and is not the configured frontend origin, the
 * request is rejected before any handler runs.
 *
 * Requests without an Origin header (curl, Postman, server-to-server) are
 * allowed; they do not carry a victim's browser cookies automatically.
 */
function checkOrigin(allowedOrigin) {
    return (req, res, next) => {
        const origin = req.headers.origin;

        if (STATE_CHANGING_METHODS.has(req.method) && origin && origin !== allowedOrigin) {
            throw new ApiError(403, "FORBIDDEN_ORIGIN", "Requests from this origin are not allowed");
        }

        next();
    };
}

module.exports = checkOrigin;
