const pool = require("../config/db");
const ApiError = require("../utils/ApiError");

const MAX_INT4 = 2147483647;
const INT_ID = /^[1-9]\d{0,9}$/;

// Same list the trigger removes; stripped again here as defence in depth.
const SECRET_KEYS = ["password", "password_hash", "token", "token_hash", "refresh_token", "access_token", "reset_token", "api_key", "secret"];

const parseIntId = (raw) => (INT_ID.test(raw) && Number(raw) <= MAX_INT4 ? Number(raw) : null);

/** "12:7" -> [12, 7] (composite keys, in primary-key order). */
function parsePair(raw) {
    const parts = raw.split(":");
    if (parts.length !== 2) return null;
    const ids = parts.map(parseIntId);
    return ids.includes(null) ? null : ids;
}

const exists = async (sql, params) => (await pool.query(sql, params)).rowCount > 0;

/**
 * Whitelist of audited tables. For each: how its record_id looks, and whether
 * the viewer owns that record. Only owners can read a history through the API
 * (there is no admin override); a record that no longer exists has no owner.
 * Anything else -> 403, the same answer as "not yours", so record ids cannot
 * be probed. moderation_results and moderation_decisions are audited in the
 * database but not readable through this endpoint.
 *   parse(raw)          -> key value(s), or null when malformed
 *   owns(key, viewerId) -> Promise<boolean> | boolean
 */
const TABLES = {
    users: { parse: parseIntId, owns: (id, me) => id === me },
    user_profile_photos: { parse: parseIntId, owns: (userId, me) => userId === me },
    posts: { parse: parseIntId, owns: (id, me) => exists("SELECT 1 FROM posts WHERE id = $1 AND user_id = $2", [id, me]) },
    comments: { parse: parseIntId, owns: (id, me) => exists("SELECT 1 FROM comments WHERE id = $1 AND user_id = $2", [id, me]) },
    chats: {
        parse: parseIntId,
        owns: (id, me) => exists("SELECT 1 FROM chats WHERE id = $1 AND $2 IN (participant_one_id, participant_two_id)", [id, me])
    },
    messages: {
        parse: parseIntId,
        owns: (id, me) => exists(
            `SELECT 1 FROM messages m JOIN chats c ON c.id = m.chat_id
             WHERE m.id = $1 AND $2 IN (c.participant_one_id, c.participant_two_id)`,
            [id, me]
        )
    },
    post_shares: {
        parse: parseIntId,
        owns: (id, me) => exists("SELECT 1 FROM post_shares WHERE id = $1 AND $2 IN (sender_id, recipient_id)", [id, me])
    },
    // Composite keys: "postId:userId" and "blockerId:blockedId".
    post_likes: { parse: parsePair, owns: ([, userId], me) => userId === me },
    blocked_users: { parse: parsePair, owns: ([blockerId], me) => blockerId === me },
    // Shared reference data: owned by nobody, so not readable through the API.
    post_categories: { parse: (raw) => (raw.length >= 1 && raw.length <= 30 ? raw : null), owns: () => false }
};

const AUDITED_TABLES = Object.keys(TABLES);

/**
 * Audit history of one record, newest first. Validates the table against the
 * whitelist and the record id against that table's key format (400), then
 * checks access (403). Only parameterized queries; the table name is never
 * interpolated into SQL.
 */
async function getRecordHistory(viewerId, table, recordId, { limit, offset }) {
    const config = Object.hasOwn(TABLES, table) ? TABLES[table] : null;

    if (!config) {
        throw ApiError.validation([{ field: "table", message: `table must be one of: ${AUDITED_TABLES.join(", ")}` }]);
    }

    const key = typeof recordId === "string" ? config.parse(recordId) : null;

    if (key === null) {
        throw ApiError.validation([{ field: "recordId", message: `recordId is not a valid ${table} key` }]);
    }

    if ( !(await config.owns(key, viewerId))) {
        throw ApiError.forbidden("You can only view the history of your own records");
    }

    const params = [table, recordId];

    const countResult = await pool.query(
        "SELECT count(*)::int AS total FROM audit_logs WHERE table_name = $1 AND record_id = $2",
        params
    );

    const { rows } = await pool.query(
        `SELECT table_name, record_id,
                old_value - $5::text[] AS old_value,
                new_value - $5::text[] AS new_value,
                changed_by, changed_on
         FROM audit_logs
         WHERE table_name = $1 AND record_id = $2
         ORDER BY changed_on DESC, id DESC
         LIMIT $3 OFFSET $4`,
        [...params, limit, offset, SECRET_KEYS]
    );

    return { entries: rows, total: countResult.rows[0].total };
}

module.exports = { getRecordHistory, AUDITED_TABLES, SECRET_KEYS };
