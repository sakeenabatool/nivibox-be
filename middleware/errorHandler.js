const ApiError = require("../utils/ApiError");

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

module.exports = { notFound, errorHandler };
