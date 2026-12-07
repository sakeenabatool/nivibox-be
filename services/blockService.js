const pool = require("../config/db");
const ApiError = require("../utils/ApiError");
const { USER_AVATAR_URL } = require("../utils/avatar");

/**
 * SQL condition that is true when NO block exists, in either direction,
 * between the user in `userExpr` and the user in `otherExpr`. Both arguments
 * are fixed SQL written in code (e.g. "$1" and "p.user_id"), never request data.
 */
function noBlockBetweenSql(userExpr, otherExpr) {
    return `NOT EXISTS (
                SELECT 1 FROM blocked_users bu
                WHERE (bu.blocker_id = ${userExpr} AND bu.blocked_id = ${otherExpr})
                   OR (bu.blocker_id = ${otherExpr} AND bu.blocked_id = ${userExpr}))`;
}

// Post and comment visibility (blocks AND moderation status) is defined in
// services/visibility.js; use those conditions, never a block check alone.
// Hidden posts behave as if they do not exist (404 POST_NOT_FOUND), so a user
// never learns that someone has blocked them.

/**
 * True if a block exists in EITHER direction between users a and b.
 * `db` may be a transaction client.
 */
async function isBlockedBetween(a, b, db = pool) {
    const { rows } = await db.query(
        `SELECT EXISTS (
             SELECT 1 FROM blocked_users
             WHERE (blocker_id = $1 AND blocked_id = $2)
                OR (blocker_id = $2 AND blocked_id = $1)
         ) AS blocked`,
        [a, b]
    );

    return rows[0].blocked;
}

function rejectSelf(currentUserId, targetUserId, message) {
    if (currentUserId === targetUserId) {
        throw ApiError.validation([{ field: "userId", message }]);
    }
}

/**
 * Blocks targetUserId on behalf of currentUserId.
 * - 400 for self-blocking (the DB CHECK constraint would also reject it).
 * - 404 if the target user does not exist.
 * - 409 ALREADY_BLOCKED for a duplicate; ON CONFLICT DO NOTHING makes
 *   concurrent duplicate requests safe instead of raising a unique violation.
 * Existing chats and messages are never touched.
 */
async function blockUser(currentUserId, targetUserId) {
    rejectSelf(currentUserId, targetUserId, "You cannot block yourself");

    const target = await pool.query(
        `SELECT u.id, u.name, u.created_at AS "createdAt", ${USER_AVATAR_URL} AS "avatarUrl" FROM users u WHERE u.id = $1`,
        [targetUserId]
    );

    if (target.rowCount === 0) {
        throw ApiError.notFound("USER_NOT_FOUND", "User not found");
    }

    let inserted;

    try {
        inserted = await pool.query(
            `INSERT INTO blocked_users (blocker_id, blocked_id)
             VALUES ($1, $2)
             ON CONFLICT (blocker_id, blocked_id) DO NOTHING
             RETURNING created_at AS "blockedAt"`,
            [currentUserId, targetUserId]
        );
    } catch (err) {
        // Target deleted between the existence check and the insert.
        if (err.code === "23503") {
            throw ApiError.notFound("USER_NOT_FOUND", "User not found");
        }
        throw err;
    }

    if (inserted.rowCount === 0) {
        throw ApiError.conflict("ALREADY_BLOCKED", "You have already blocked this user");
    }

    return { user: target.rows[0], blockedAt: inserted.rows[0].blockedAt };
}

/**
 * Removes the caller's own block on targetUserId. A block placed by the
 * other user is unaffected. 404 BLOCK_NOT_FOUND if no such block exists.
 */
async function unblockUser(currentUserId, targetUserId) {
    rejectSelf(currentUserId, targetUserId, "You cannot unblock yourself");

    const { rowCount } = await pool.query(
        "DELETE FROM blocked_users WHERE blocker_id = $1 AND blocked_id = $2",
        [currentUserId, targetUserId]
    );

    if (rowCount === 0) {
        throw ApiError.notFound("BLOCK_NOT_FOUND", "You have not blocked this user");
    }

    return { userId: targetUserId, unblocked: true };
}

/** Users the caller has blocked, most recent first. */
async function listBlocks(currentUserId, { limit, offset }) {
    const countResult = await pool.query(
        "SELECT count(*)::int AS total FROM blocked_users WHERE blocker_id = $1",
        [currentUserId]
    );

    const { rows } = await pool.query(
        `SELECT u.id, u.name, u.created_at AS "createdAt", ${USER_AVATAR_URL} AS "avatarUrl", b.created_at AS "blockedAt"
         FROM blocked_users b
         JOIN users u ON u.id = b.blocked_id
         WHERE b.blocker_id = $1
         ORDER BY b.created_at DESC, u.id DESC
         LIMIT $2 OFFSET $3`,
        [currentUserId, limit, offset]
    );

    const blocks = rows.map((row) => ({
        user: { id: row.id, name: row.name, createdAt: row.createdAt, avatarUrl: row.avatarUrl },
        blockedAt: row.blockedAt
    }));

    return { blocks, total: countResult.rows[0].total };
}

module.exports = { noBlockBetweenSql, isBlockedBetween, blockUser, unblockUser, listBlocks };
