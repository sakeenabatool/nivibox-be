const ApiError = require("./ApiError");

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const MAX_OFFSET = 2147483647;

function parseIntParam(raw, { name, fallback, min, max }, errors) {
    if (raw === undefined || raw === "") {
        return fallback;
    }

    // Repeated parameters (?limit=1&limit=2) arrive as arrays and are rejected.
    if (typeof raw !== "string" || !/^\d{1,10}$/.test(raw) || Number(raw) < min || Number(raw) > max) {
        errors.push({ field: name, message: `${name} must be an integer between ${min} and ${max}` });
        return fallback;
    }

    return Number(raw);
}

/**
 * Reads ?limit (1-100, default 20) and ?offset (>= 0, default 0).
 * Throws 400 VALIDATION_ERROR for invalid values.
 */
function parsePagination(query = {}) {
    const errors = [];

    const limit = parseIntParam(query.limit, { name: "limit", fallback: DEFAULT_LIMIT, min: 1, max: MAX_LIMIT }, errors);
    const offset = parseIntParam(query.offset, { name: "offset", fallback: 0, min: 0, max: MAX_OFFSET }, errors);

    if (errors.length > 0) {
        throw ApiError.validation(errors);
    }

    return { limit, offset };
}

/** Builds the `meta` block returned by list endpoints. */
function buildMeta(total, { limit, offset }) {
    return { total, limit, offset };
}

module.exports = { parsePagination, buildMeta, DEFAULT_LIMIT, MAX_LIMIT };
