const Sentry = require("@sentry/node");

const ApiError = require("../utils/ApiError");
const authService = require("../services/authService");
const { SESSION_COOKIE_NAME, clearSessionCookie } = require("../utils/sessionCookie");

/**
 * Protects a route with the HttpOnly session cookie.
 *
 * 1. Reads the raw token from the cookie (never from the body, query or a
 *    client-supplied user id).
 * 2. Hashes it with SHA-256 and looks the hash up in `sessions`.
 * 3. Rejects missing, unknown or expired sessions with 401 and clears the
 *    stale cookie.
 * 4. Attaches the authenticated user to req.user and the session id to
 *    req.sessionId (used by logout).
 */
async function authenticate(req, res, next) {
    const token = req.cookies ? req.cookies[SESSION_COOKIE_NAME] : undefined;

    // Real tokens are 43 base64url characters; reject anything malformed early.
    if (typeof token !== "string" || token.length === 0 || token.length > 128) {
        if (token !== undefined) clearSessionCookie(res);
        throw ApiError.unauthenticated();
    }

    const session = await authService.findSessionByToken(token);

    if (!session) {
        clearSessionCookie(res);
        throw ApiError.unauthenticated("Your session is invalid or has expired. Please log in again.");
    }

    req.user = session.user;          // { id, name, email, createdAt, avatarUrl } — never password_hash
    req.sessionId = session.sessionId;
    // Monitoring sees the internal id only (no name, e-mail or IP). The scope
    // belongs to this request, so the next request starts without a user.
    Sentry.setUser({ id: String(session.user.id) });
    next();
}

module.exports = authenticate;
