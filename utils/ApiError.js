/**
 * An error that maps directly onto the API's JSON error format:
 * { success: false, error: { code, message, details? } }
 *
 * Throw it from any controller, service or middleware. Express 5 forwards
 * errors thrown in async handlers to the central error handler automatically.
 */
class ApiError extends Error {
    constructor(status, code, message, details) {
        super(message);
        this.name = "ApiError";
        this.status = status;
        this.code = code;
        this.details = details;
    }

    static validation(details, message = "Request validation failed") {
        return new ApiError(400, "VALIDATION_ERROR", message, details);
    }

    static unauthenticated(message = "Authentication required") {
        return new ApiError(401, "UNAUTHENTICATED", message);
    }

    static forbidden(message = "You do not have permission to perform this action", code = "FORBIDDEN") {
        return new ApiError(403, code, message);
    }

    static notFound(code = "NOT_FOUND", message = "Resource not found") {
        return new ApiError(404, code, message);
    }

    static conflict(code, message) {
        return new ApiError(409, code, message);
    }
}

module.exports = ApiError;
