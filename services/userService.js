const pool = require("../config/db");
const ApiError = require("../utils/ApiError");
const { USER_AVATAR_URL } = require("../utils/avatar");
const { NAME_CHANGE_AVAILABLE_AT } = require("../utils/nameChange");
const { noBlockBetweenSql } = require("./blockService");
const { HAS_OFFICIAL_BADGE_SQL } = require("./paymentService");

// getUserProfile postCount: published public posts, plus all of the caller's
// own (the same posts GET /api/users/:id/posts lists for the caller, $2).
const POST_COUNTED_FOR_VIEWER = "((p.moderation_status = 'published' AND p.visibility = 'public') OR p.user_id = $2)";

// getUserProfile: the profile's posts are visible to the caller ($2) unless a
// block exists in either direction with the profile's user (u).
const NO_BLOCK_WITH_VIEWER = noBlockBetweenSql("$2", "u.id");

/** Escapes LIKE/ILIKE wildcards so user input is matched literally. */
function escapeLike(text) {
    return text.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/**
 * Lists users other than the caller, ordered by name.
 * Only public columns are selected (never email, password_hash or sessions).
 */
async function listUsers(currentUserId, { search, limit, offset }) {
    const params = [currentUserId];
    // The GPT account (Assignment 6) is not a person to find, follow or chat with.
    let where = "WHERE u.id <> $1 AND u.account_type = 'human'";

    if (search) {
        params.push(`%${escapeLike(search)}%`);
        where += ` AND u.name ILIKE $${params.length} ESCAPE '\\'`;
    }

    const countResult = await pool.query(`SELECT count(*)::int AS total FROM users u ${where}`, params);

    const { rows } = await pool.query(
        `SELECT u.id, u.name, u.created_at AS "createdAt", ${USER_AVATAR_URL} AS "avatarUrl"
         FROM users u
         ${where}
         ORDER BY u.name, u.id
         LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, limit, offset]
    );

    return { users: rows, total: countResult.rows[0].total };
}

/**
 * One user's profile.
 * - Email and nameChangeAvailableAt are returned ONLY when the requested user
 *   is the caller.
 * - isBlockedByMe is included only for other users; whether the other user
 *   has blocked the caller is never revealed.
 * - postCount counts only posts the caller may see: 0 when a block exists in
 *   either direction, and other users' unpublished posts are not counted
 *   (matching GET /api/users/:id/posts).
 * `db` may be a transaction client.
 */
async function getUserProfile(currentUserId, userId, db = pool) {
    const { rows } = await db.query(
        `SELECT u.id,
                u.name,
                CASE WHEN u.id = $2 THEN u.email END AS email,
                u.created_at AS "createdAt",
                ${USER_AVATAR_URL} AS "avatarUrl",
                CASE WHEN u.id = $2 THEN ${NAME_CHANGE_AVAILABLE_AT} END AS "nameChangeAvailableAt",
                CASE WHEN ${NO_BLOCK_WITH_VIEWER}
                     THEN (SELECT count(*)::int FROM posts p WHERE p.user_id = u.id AND ${POST_COUNTED_FOR_VIEWER})
                     ELSE 0 END AS "postCount",
                EXISTS (
                    SELECT 1 FROM blocked_users b
                    WHERE b.blocker_id = $2 AND b.blocked_id = u.id
                ) AS "isBlockedByMe",
                u.account_type = 'ai' AS "isAi",
                ${HAS_OFFICIAL_BADGE_SQL("u.id")} AS "officialBadge"
         FROM users u
         WHERE u.id = $1`,
        [userId, currentUserId]
    );

    const row = rows[0];

    if (!row) {
        throw ApiError.notFound("USER_NOT_FOUND", "User not found");
    }

    if (row.id === currentUserId) {
        return {
            id: row.id,
            name: row.name,
            email: row.email,
            createdAt: row.createdAt,
            avatarUrl: row.avatarUrl,
            postCount: row.postCount,
            nameChangeAvailableAt: row.nameChangeAvailableAt,   // null = may change now
            officialBadge: row.officialBadge   // purchased app badge (Assignment 8), NOT identity verification
        };
    }

    return {
        id: row.id,
        name: row.name,
        createdAt: row.createdAt,
        avatarUrl: row.avatarUrl,
        postCount: row.postCount,
        isBlockedByMe: row.isBlockedByMe,
        isAi: row.isAi,   // the GPT account (Assignment 6): no chat, follow or profile controls
        officialBadge: row.officialBadge
    };
}

/** Throws 404 USER_NOT_FOUND unless the user exists. */
async function assertUserExists(userId) {
    const { rowCount } = await pool.query("SELECT 1 FROM users WHERE id = $1", [userId]);

    if (rowCount === 0) {
        throw ApiError.notFound("USER_NOT_FOUND", "User not found");
    }
}

module.exports = { listUsers, getUserProfile, assertUserExists };
