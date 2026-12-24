const ApiError = require("../utils/ApiError");

// Pragmatic email check: something@something.tld with no whitespace.
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const MAX_INT4 = 2147483647; // PostgreSQL INTEGER upper bound

/** Counts characters the way PostgreSQL does (Unicode code points). */
function charLength(value) {
    return Array.from(value).length;
}

/**
 * Validates and normalises req.body against a schema.
 *
 * Schema format:
 *   {
 *     fieldName: {
 *       label: "Display name",       // used in messages (defaults to field name)
 *       required: true,
 *       type: "string",
 *       trim: true,                  // default true; set false for passwords
 *       lowercase: false,
 *       minLength: 1, maxLength: 100, // in characters
 *       maxBytes: 72,                // UTF-8 bytes (bcrypt limit)
 *       email: false,                // format check
 *       oneOf: ["a", "b"]            // allowed values (after trim/lowercase)
 *     }
 *   type "id": positive INTEGER; type "boolean": exactly true or false
 *   (strings such as "true" are rejected).
 *   type "mentions": an array of at most `maxItems` (default 5) objects
 *   { userId } with userId a positive INTEGER; normalised to that shape.
 *   }
 *
 * On success, req.body is replaced with ONLY the validated fields, so
 * unexpected fields (for example a client-supplied user_id) never reach
 * controllers. On failure, responds 400 VALIDATION_ERROR with details.
 */
function validateBody(schema) {
    return (req, res, next) => {
        const source =
            req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};

        const errors = [];
        const clean = {};

        for (const [field, rules] of Object.entries(schema)) {
            const label = rules.label || field;
            let value = source[field];
            const shouldTrim = rules.trim !== false;

            const isMissing =
                value === undefined ||
                value === null ||
                (typeof value === "string" && (shouldTrim ? value.trim() : value) === "");

            if (isMissing) {
                if (rules.required) {
                    errors.push({ field, message: `${label} is required` });
                }
                continue;
            }

            if (rules.type === "string") {
                if (typeof value !== "string") {
                    errors.push({ field, message: `${label} must be a string` });
                    continue;
                }

                if (shouldTrim) value = value.trim();
                if (rules.lowercase) value = value.toLowerCase();

                const length = charLength(value);

                if (rules.minLength !== undefined && length < rules.minLength) {
                    errors.push({ field, message: `${label} must be at least ${rules.minLength} characters` });
                    continue;
                }

                if (rules.maxLength !== undefined && length > rules.maxLength) {
                    errors.push({ field, message: `${label} must be at most ${rules.maxLength} characters` });
                    continue;
                }

                if (rules.maxBytes !== undefined && Buffer.byteLength(value, "utf8") > rules.maxBytes) {
                    errors.push({ field, message: `${label} must be at most ${rules.maxBytes} bytes` });
                    continue;
                }

                if (rules.email && !EMAIL_PATTERN.test(value)) {
                    errors.push({ field, message: `${label} must be a valid email address` });
                    continue;
                }

                if (rules.oneOf && !rules.oneOf.includes(value)) {
                    errors.push({ field, message: `${label} must be one of: ${rules.oneOf.join(", ")}` });
                    continue;
                }
            } else if (rules.type === "boolean") {
                if (typeof value !== "boolean") {
                    errors.push({ field, message: `${label} must be true or false` });
                    continue;
                }
            } else if (rules.type === "mentions") {
                const maxItems = rules.maxItems ?? 5;
                const valid = Array.isArray(value) && value.length <= maxItems && value.every((m) =>
                    m && typeof m === "object" && !Array.isArray(m) &&
                    Number.isInteger(m.userId) && m.userId >= 1 && m.userId <= MAX_INT4);
                if (!valid) {
                    errors.push({ field, message: `${label} must be a list of at most ${maxItems} { userId } objects` });
                    continue;
                }
                value = value.map((m) => ({ userId: m.userId }));
            } else if (rules.type === "id") {
                if (!Number.isInteger(value) || value < 1 || value > MAX_INT4) {
                    errors.push({ field, message: `${label} must be a positive integer` });
                    continue;
                }
            }

            clean[field] = value;
        }

        if (errors.length > 0) {
            throw ApiError.validation(errors);
        }

        req.body = clean;
        next();
    };
}

/**
 * Ensures the named route parameters are positive integers that fit in a
 * PostgreSQL INTEGER, before any SQL runs. Parsed values are stored on
 * req.ids (e.g. req.ids.postId) so controllers never re-parse strings.
 */
function validateIdParams(...names) {
    return (req, res, next) => {
        const errors = [];
        req.ids = req.ids || {};

        for (const name of names) {
            const raw = req.params[name];
            const isValid = typeof raw === "string" && /^[1-9]\d{0,9}$/.test(raw) && Number(raw) <= MAX_INT4;

            if (!isValid) {
                errors.push({ field: name, message: `${name} must be a positive integer` });
            } else {
                req.ids[name] = Number(raw);
            }
        }

        if (errors.length > 0) {
            throw ApiError.validation(errors);
        }

        next();
    };
}

module.exports = { validateBody, validateIdParams, EMAIL_PATTERN };
