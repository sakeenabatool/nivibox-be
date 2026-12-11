const pool = require("../config/db");
const ApiError = require("../utils/ApiError");
const { isBlockedBetween } = require("./blockService");
const { SHARED_POST_VISIBLE } = require("./visibility");
const { USER_AVATAR_URL, OTHER_AVATAR_URL } = require("../utils/avatar");
const notifications = require("./notificationService");

// listMessages: a shared post (sp) links only if the viewer ($4) may see it:
// no block in either direction with its author, and published (or the
// viewer's own). Otherwise sharedPost is null and its title is not sent.

/**
 * Chat as seen by `$1` (the current user): the other participant's public
 * details, whether a block exists in either direction, and the latest message.
 * `extraWhere` / `tail` are fixed SQL fragments (never user input).
 */
function chatQuery(extraWhere = "", tail = "") {
    return `
        SELECT c.id,
               c.created_at  AS "createdAt",
               o.id          AS "otherId",
               o.name        AS "otherName",
               o.created_at  AS "otherCreatedAt",
               ${OTHER_AVATAR_URL} AS "otherAvatarUrl",
               EXISTS (
                   SELECT 1 FROM blocked_users b
                   WHERE (b.blocker_id = $1 AND b.blocked_id = o.id)
                      OR (b.blocker_id = o.id AND b.blocked_id = $1)
               ) AS "isBlocked",
               lm.id         AS "lastMessageId",
               lm.body       AS "lastMessageBody",
               lm.sender_id  AS "lastMessageSenderId",
               lm.created_at AS "lastMessageCreatedAt"
        FROM chats c
        JOIN users o
          ON o.id = CASE WHEN c.participant_one_id = $1
                         THEN c.participant_two_id
                         ELSE c.participant_one_id END
        LEFT JOIN LATERAL (
            SELECT m.id, m.body, m.sender_id, m.created_at
            FROM messages m
            WHERE m.chat_id = c.id
            ORDER BY m.created_at DESC, m.id DESC
            LIMIT 1
        ) lm ON TRUE
        WHERE (c.participant_one_id = $1 OR c.participant_two_id = $1)
        ${extraWhere}
        ${tail}`;
}

function mapChat(row) {
    return {
        id: row.id,
        createdAt: row.createdAt,
        otherParticipant: { id: row.otherId, name: row.otherName, createdAt: row.otherCreatedAt, avatarUrl: row.otherAvatarUrl },
        isBlocked: row.isBlocked,
        lastMessage: row.lastMessageId === null
            ? null
            : {
                id: row.lastMessageId,
                body: row.lastMessageBody,
                senderId: row.lastMessageSenderId,
                createdAt: row.lastMessageCreatedAt
            }
    };
}

async function getChatForUser(chatId, userId) {
    const { rows } = await pool.query(chatQuery("AND c.id = $2"), [userId, chatId]);
    return rows[0] ? mapChat(rows[0]) : null;
}

/** Smaller id first, matching CHECK (participant_one_id < participant_two_id). */
function orderedPair(a, b) {
    return a < b ? [a, b] : [b, a];
}

/**
 * Finds or creates the one-to-one chat between the caller and otherUserId.
 * Returns { chat, created }.
 *
 * Concurrency: if two requests race past the "find" step, both attempt the
 * INSERT; ON CONFLICT DO NOTHING lets exactly one create the row and the other
 * falls back to selecting it. The UNIQUE pair constraint guarantees one chat.
 */
async function findOrCreateChat(currentUserId, otherUserId) {
    if (currentUserId === otherUserId) {
        throw ApiError.validation([{ field: "userId", message: "You cannot start a chat with yourself" }]);
    }

    const other = await pool.query("SELECT account_type FROM users WHERE id = $1", [otherUserId]);

    if (other.rowCount === 0) {
        throw ApiError.notFound("USER_NOT_FOUND", "User not found");
    }
    // GPT (Assignment 6) only answers @mentions: no chats, no shared posts.
    if (other.rows[0].account_type === "ai") {
        throw ApiError.forbidden("GPT is an AI account: mention @GPT in a post or comment instead of chatting", "AI_ACCOUNT");
    }

    if (await isBlockedBetween(currentUserId, otherUserId)) {
        throw ApiError.forbidden("You cannot start a chat with this user", "USER_BLOCKED");
    }

    const [one, two] = orderedPair(currentUserId, otherUserId);

    const findExisting = () => pool.query(
        "SELECT id FROM chats WHERE participant_one_id = $1 AND participant_two_id = $2",
        [one, two]
    );

    // 1. Find an existing conversation.
    let existing = await findExisting();
    let created = false;
    let chatId;

    if (existing.rowCount > 0) {
        chatId = existing.rows[0].id;
    } else {
        // 2. Create it; a concurrent request may have just done so.
        let inserted;

        try {
            inserted = await pool.query(
                `INSERT INTO chats (participant_one_id, participant_two_id)
                 VALUES ($1, $2)
                 ON CONFLICT (participant_one_id, participant_two_id) DO NOTHING
                 RETURNING id`,
                [one, two]
            );
        } catch (err) {
            if (err.code === "23503") {
                throw ApiError.notFound("USER_NOT_FOUND", "User not found");
            }
            throw err;
        }

        if (inserted.rowCount > 0) {
            chatId = inserted.rows[0].id;
            created = true;
        } else {
            existing = await findExisting();
            chatId = existing.rows[0].id;
        }
    }

    return { chat: await getChatForUser(chatId, currentUserId), created };
}

/** The caller's chats, most recent activity first. */
async function listChats(currentUserId, { limit, offset }) {
    const countResult = await pool.query(
        "SELECT count(*)::int AS total FROM chats WHERE participant_one_id = $1 OR participant_two_id = $1",
        [currentUserId]
    );

    const { rows } = await pool.query(
        chatQuery("", "ORDER BY COALESCE(lm.created_at, c.created_at) DESC, c.id DESC LIMIT $2 OFFSET $3"),
        [currentUserId, limit, offset]
    );

    return { chats: rows.map(mapChat), total: countResult.rows[0].total };
}

/**
 * Loads a chat and confirms the caller is a participant.
 * 404 CHAT_NOT_FOUND if missing, 403 NOT_CHAT_PARTICIPANT otherwise.
 * Returns the other participant's id.
 */
async function assertParticipant(chatId, userId) {
    const { rows } = await pool.query(
        "SELECT participant_one_id, participant_two_id FROM chats WHERE id = $1",
        [chatId]
    );

    const chat = rows[0];

    if (!chat) {
        throw ApiError.notFound("CHAT_NOT_FOUND", "Chat not found");
    }

    if (chat.participant_one_id !== userId && chat.participant_two_id !== userId) {
        throw ApiError.forbidden("You are not a participant in this chat", "NOT_CHAT_PARTICIPANT");
    }

    return chat.participant_one_id === userId ? chat.participant_two_id : chat.participant_one_id;
}

function mapMessage(row) {
    return {
        id: row.id,
        chatId: row.chatId,
        senderId: row.senderId,
        sender: { id: row.senderId, name: row.senderName, createdAt: row.senderCreatedAt, avatarUrl: row.senderAvatarUrl },
        body: row.body,
        createdAt: row.createdAt,
        // Set when the message is a shared post that still exists and the viewer
        // may see it (no block with its author), otherwise null.
        sharedPost: row.sharedPostId ? { id: row.sharedPostId, title: row.sharedPostTitle } : null
    };
}

/**
 * Messages of one chat in chronological order. offset 0 returns the most
 * recent `limit` messages; larger offsets page back through older ones.
 * History remains readable even when a block exists.
 */
async function listMessages(currentUserId, chatId, { limit, offset }) {
    await assertParticipant(chatId, currentUserId);

    const countResult = await pool.query(
        "SELECT count(*)::int AS total FROM messages WHERE chat_id = $1",
        [chatId]
    );

    const { rows } = await pool.query(
        `SELECT m.id,
                m.chat_id    AS "chatId",
                m.sender_id  AS "senderId",
                m.body,
                m.created_at AS "createdAt",
                u.name       AS "senderName",
                u.created_at AS "senderCreatedAt",
                ${USER_AVATAR_URL} AS "senderAvatarUrl",
                sp.id        AS "sharedPostId",
                sp.title     AS "sharedPostTitle"
         FROM messages m
         JOIN users u ON u.id = m.sender_id
         LEFT JOIN post_shares ps ON ps.message_id = m.id
         LEFT JOIN posts sp ON sp.id = ps.post_id AND ${SHARED_POST_VISIBLE}
         WHERE m.chat_id = $1
         ORDER BY m.created_at DESC, m.id DESC
         LIMIT $2 OFFSET $3`,
        [chatId, limit, offset, currentUserId]
    );

    return { messages: rows.reverse().map(mapMessage), total: countResult.rows[0].total };
}

/**
 * Inserts a message from senderId to otherUserId in chatId and returns the raw
 * row. The block check and the insert are a single statement: the row is
 * inserted only if no block exists in either direction. `db` may be a
 * transaction client. The caller must already have checked participation.
 */
async function insertMessage(db, chatId, senderId, otherUserId, body) {
    const { rows } = await db.query(
        `INSERT INTO messages (chat_id, sender_id, body)
         SELECT $1, $2, $3
         WHERE NOT EXISTS (
             SELECT 1 FROM blocked_users
             WHERE (blocker_id = $2 AND blocked_id = $4)
                OR (blocker_id = $4 AND blocked_id = $2)
         )
         RETURNING id, chat_id AS "chatId", sender_id AS "senderId", body, created_at AS "createdAt"`,
        [chatId, senderId, body, otherUserId]
    );

    if (rows.length === 0) {
        throw ApiError.forbidden(
            "You cannot send messages in this chat because one of you has blocked the other",
            "USER_BLOCKED"
        );
    }

    return rows[0];
}

/** Sends a message as the authenticated user (sender_id is never taken from the request). */
async function sendMessage(currentUser, chatId, { body }) {
    const otherUserId = await assertParticipant(chatId, currentUser.id);
    const row = await insertMessage(pool, chatId, currentUser.id, otherUserId, body);
    notifications.notifyMessage(currentUser.id, chatId, otherUserId);   // background

    return mapMessage({
        ...row,
        senderName: currentUser.name,
        senderCreatedAt: currentUser.createdAt,
        senderAvatarUrl: currentUser.avatarUrl
    });
}

module.exports = { findOrCreateChat, listChats, listMessages, sendMessage, insertMessage };
