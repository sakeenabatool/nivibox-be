const crypto = require("crypto");

/**
 * Creates a cryptographically secure, URL-safe session token
 * (32 random bytes = 256 bits of entropy, 43 base64url characters).
 * This raw value is only ever placed in the HttpOnly cookie.
 */
function generateSessionToken() {
    return crypto.randomBytes(32).toString("base64url");
}

/**
 * SHA-256 hex digest of a token (64 characters), matching
 * sessions.token_hash CHAR(64). Only this hash is stored in the database.
 */
function hashToken(token) {
    return crypto.createHash("sha256").update(token, "utf8").digest("hex");
}

module.exports = { generateSessionToken, hashToken };
