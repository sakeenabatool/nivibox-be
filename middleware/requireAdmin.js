const pool = require("../config/db");
const ApiError = require("../utils/ApiError");

/**
 * Allows the request only if the signed-in user is CURRENTLY an admin.
 * Must run after `authenticate` (which sets req.user).
 *
 * The role is read from the users table on every call. It is never taken from
 * req.user, the session, a cookie, a header or the request body, so promoting
 * or demoting a user (npm run seed:admin, or SQL) takes effect on that user's
 * very next request without logging them out.
 *
 * 401 if there is no authenticated user (middleware order mistake or no
 * session), 403 ADMIN_REQUIRED otherwise. The 403 is the same whether the
 * account is a normal user or was deleted mid-session.
 */
async function requireAdmin(req, res, next) {
    const userId = req.user && req.user.id;

    if (!Number.isInteger(userId) || userId < 1) {
        throw ApiError.unauthenticated();
    }

    const { rows } = await pool.query("SELECT role FROM users WHERE id = $1", [userId]);

    if (rows.length === 0 || rows[0].role !== "admin") {
        throw ApiError.forbidden("Admin access required", "ADMIN_REQUIRED");
    }

    // Refresh the request's copy so later handlers see the role just checked.
    req.user = { ...req.user, role: "admin" };
    next();
}

module.exports = requireAdmin;
