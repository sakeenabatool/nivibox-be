const Sentry = require("@sentry/node");

const ApiError = require("../utils/ApiError");

// 5xx answers that describe a known, expected state, not a bug: not reported.
const EXPECTED_SERVER_CODES = new Set(["AI_NOT_CONFIGURED", "PAYMENTS_NOT_CONFIGURED"]);

/**
 * True when the error must be reported to Sentry: unexpected server errors
 * only (status >= 500). Routine 400/401/403/404/409/413/429 outcomes never are.
 */
function shouldReport(apiError) {
    return apiError.status >= 500 && !EXPECTED_SERVER_CODES.has(apiError.code);
}

/** "GET /api/posts/:id" (the route pattern, never the real URL), or "unmatched". */
function routeName(req) {
    if (!req.route || typeof req.route.path !== "string") return `${req.method} unmatched`;
    // Express has already reset req.baseUrl when the error reaches this
    // handler, so the router's mount path is rebuilt from the original URL:
    // drop as many trailing segments as the route pattern has.
    const segments = (s) => s.split("/").filter(Boolean);
    const urlSegments = segments((req.originalUrl || "").split(/[?#]/, 1)[0]);
    const routeSegments = segments(req.route.path);
    const base = urlSegments.slice(0, Math.max(0, urlSegments.length - routeSegments.length));
    return `${req.method} /${[...base, ...routeSegments].join("/")}`;
}

/**
 * The single place where request errors are sent to Sentry (Assignment 7).
 * Express's own automatic capture is off (config/sentry.js), so each error is
 * reported once. Only bounded tags are added: route pattern, error code and
 * status. Request bodies, headers and query strings are never attached.
 */
function report(err, apiError, req) {
    Sentry.withScope((scope) => {
        scope.setTag("route", routeName(req));
        scope.setTag("error.code", apiError.code);
        scope.setTag("http.status_code", String(apiError.status));
        Sentry.captureException(err instanceof Error ? err : new Error(`Non-error thrown: ${typeof err}`));
    });
}

/** 404 for any route that no router handled. */
function notFound(req, res, next) {
    next(new ApiError(404, "ROUTE_NOT_FOUND", `Route ${req.method} ${req.originalUrl} not found`));
}

/**
 * Converts any error into the standard JSON error format.
 * Internal details (SQL, stack traces) are logged on the server only and
 * never sent to the client.
 */
// eslint-disable-next-line no-unused-vars
function errorHandler(err, req, res, next) {
    let apiError;

    if (err instanceof ApiError) {
        apiError = err;
    } else if (err && err.type === "entity.parse.failed") {
        // Malformed JSON body (from express.json()).
        apiError = new ApiError(400, "INVALID_JSON", "Request body must be valid JSON");
    } else if (err && err.type === "entity.too.large") {
        apiError = new ApiError(413, "PAYLOAD_TOO_LARGE", "Request body is too large");
    } else if (err && Number.isInteger(err.status) && err.status >= 400 && err.status < 500) {
        // Other client errors raised by Express / body-parser, e.g. a malformed
        // percent-encoding in the URL (400) or an unsupported charset (415).
        // Their original messages are replaced with fixed, safe ones.
        apiError = err.status === 415
            ? new ApiError(415, "UNSUPPORTED_MEDIA_TYPE", "Unsupported request encoding; send UTF-8 JSON")
            : new ApiError(400, "BAD_REQUEST", "The request is malformed");
    } else if (err && typeof err.code === "string" && /^[0-9A-Z]{5}$/.test(err.code)) {
        // PostgreSQL errors that slipped past application validation.
        switch (err.code) {
            case "23505": // unique_violation
                apiError = new ApiError(409, "CONFLICT", "The resource already exists");
                break;
            case "23503": // foreign_key_violation
                apiError = new ApiError(404, "NOT_FOUND", "A referenced resource does not exist");
                break;
            case "23514": // check_violation
            case "22P02": // invalid_text_representation
            case "22001": // string_data_right_truncation
                apiError = ApiError.validation(undefined, "The request contains invalid data");
                break;
            default:
                apiError = null;
        }
    }

    if (!apiError) {
        console.error("Unhandled error:", err);
        apiError = new ApiError(500, "INTERNAL_ERROR", "Something went wrong. Please try again later.");
    }

    if (shouldReport(apiError)) report(err, apiError, req);

    if (res.headersSent) {
        return next(err);
    }

    const body = {
        success: false,
        error: { code: apiError.code, message: apiError.message }
    };

    if (apiError.details) {
        body.error.details = apiError.details;
    }

    res.status(apiError.status).json(body);
}

module.exports = { notFound, errorHandler, shouldReport };
