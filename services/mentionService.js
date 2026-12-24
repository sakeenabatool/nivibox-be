/**
 * @GPT mentions (Assignment 6): validation of the mention metadata the editor
 * submits, the mention rows, and queueing of GPT jobs.
 *
 * The rules, in one place:
 * - A mention counts only when the editor SELECTED it: the request carries
 *   mentions: [{ userId }] with the GPT account's id. Typing the letters
 *   "@GPT" without selecting the suggestion is plain text and never reaches
 *   OpenAI. A selected mention must also appear in the saved text as "@GPT".
 * - GPT is the only mentionable account (more could be added later).
 * - Private posts (and comments on them) may mention GPT only when the post
 *   owner opted in (posts.gpt_consent).
 * - Mention rows are replaced on every save; a row keeps the version in which
 *   it was first added (added_in_version).
 * - enqueueIfDue() runs INSIDE the save/approval transaction, with the source
 *   row locked or freshly inserted. It creates a job only when the content is
 *   published, written by a human, readable by GPT, and no job exists yet for
 *   this mention (a job for any version >= added_in_version). The unique
 *   (source, version) indexes make a retried or concurrent save a no-op.
 *   Editing without newly adding the mention therefore never adds a job.
 */
const { EventEmitter } = require("events");

const pool = require("../config/db");
const ApiError = require("../utils/ApiError");
const { mentionConfig } = require("../config/mentions");
const { isAiAvailable } = require("./aiClient");

const MAX_MENTIONS = 5;

// "@GPT" as a token: not part of an email address or a longer word.
const GPT_TOKEN = /(^|[^\w@.])@GPT(?![\w-])/i;

const events = new EventEmitter();
let aiUserCache = null;

/** The AI account { id, name }, or null if migration 010 has not seeded it. */
async function getAiUser(db = pool) {
    if (aiUserCache) return aiUserCache;
    const { rows } = await db.query("SELECT id, name FROM users WHERE account_type = 'ai' ORDER BY id LIMIT 1");
    if (rows[0]) aiUserCache = Object.freeze({ id: rows[0].id, name: rows[0].name });
    return rows[0] ? aiUserCache : null;
}

/** True when `text` contains an @GPT token. */
function hasGptToken(text) {
    return GPT_TOKEN.test(String(text || ""));
}

/** The API shape of a mention list, e.g. [{ userId, name: "GPT", type: "ai" }]. */
function describeMentions(ai, mentionIds) {
    return ai && mentionIds.includes(ai.id) ? [{ userId: ai.id, name: ai.name, type: "ai" }] : [];
}

/**
 * Validates the mention metadata of one save and returns
 * { mentionIds, mentions } (mentions = the API shape).
 *
 *   userId          the author (from the session)
 *   text            the text the token must appear in (post body / comment body)
 *   mentions        the request's [{ userId }] (undefined = none)
 *   isPrivate       the post (or the commented post) is private
 *   gptConsent      the post owner's opt-in for that post
 *   alreadyMentioned  the saved version already mentions GPT (edits): no new
 *                   job can result, so the hourly limit is not checked
 *
 * 400 VALIDATION_ERROR (mentions / gptConsent), 503 AI_NOT_CONFIGURED,
 * 429 GPT_MENTION_LIMIT.
 */
async function prepareMentions(userId, { text, mentions, isPrivate, gptConsent, alreadyMentioned = false }) {
    const requested = mentions ?? [];
    if (requested.length === 0) return { mentionIds: [], mentions: [] };

    const ai = await getAiUser();
    const ids = [...new Set(requested.map((m) => m.userId))];

    if (!ai || ids.some((id) => id !== ai.id)) {
        throw ApiError.validation([{ field: "mentions", message: "Only GPT can be mentioned" }]);
    }
    if (!isAiAvailable()) {
        throw new ApiError(503, "AI_NOT_CONFIGURED", "GPT is not available on this server.");
    }
    if (!hasGptToken(text)) {
        throw ApiError.validation([{ field: "mentions", message: "The selected @GPT mention must appear in the text" }]);
    }
    if (isPrivate && !gptConsent) {
        throw ApiError.validation([{
            field: "gptConsent",
            message: "This post is private. Its owner must allow GPT to read it before GPT can be mentioned."
        }]);
    }

    if (!alreadyMentioned) {
        const { rows } = await pool.query(
            "SELECT count(*)::int AS n FROM ai_mention_jobs WHERE requested_by = $1 AND created_at > now() - interval '1 hour'",
            [userId]
        );
        if (rows[0].n >= mentionConfig.hourlyLimit) {
            throw new ApiError(429, "GPT_MENTION_LIMIT",
                `You can ask GPT ${mentionConfig.hourlyLimit} times per hour. Please try again later.`);
        }
    }

    return { mentionIds: ids, mentions: describeMentions(ai, ids) };
}

// Fixed statements per table: no table name is ever interpolated.
const REPLACE_SQL = {
    post: {
        remove: "DELETE FROM post_mentions WHERE post_id = $1 AND NOT (mentioned_user_id = ANY($2::int[]))",
        add: `INSERT INTO post_mentions (post_id, mentioned_user_id, added_in_version)
              SELECT $1, m, $3 FROM unnest($2::int[]) AS m
              ON CONFLICT (post_id, mentioned_user_id) DO NOTHING`,
        current: "SELECT mentioned_user_id AS id FROM post_mentions WHERE post_id = $1"
    },
    comment: {
        remove: "DELETE FROM comment_mentions WHERE comment_id = $1 AND NOT (mentioned_user_id = ANY($2::int[]))",
        add: `INSERT INTO comment_mentions (comment_id, mentioned_user_id, added_in_version)
              SELECT $1, m, $3 FROM unnest($2::int[]) AS m
              ON CONFLICT (comment_id, mentioned_user_id) DO NOTHING`,
        current: "SELECT mentioned_user_id AS id FROM comment_mentions WHERE comment_id = $1"
    }
};

/** Replaces the mention rows of a post or comment with `mentionIds` (saved `version`). */
async function replaceMentions(client, type, id, mentionIds, version) {
    const sql = REPLACE_SQL[type];
    await client.query(sql.remove, [id, mentionIds]);
    if (mentionIds.length > 0) await client.query(sql.add, [id, mentionIds, version]);
}

/** True when the saved post/comment currently mentions the AI account. */
async function mentionsGpt(db, type, id) {
    const ai = await getAiUser(db);
    if (!ai) return false;
    const { rows } = await db.query(REPLACE_SQL[type].current, [id]);
    return rows.some((r) => r.id === ai.id);
}

const ENQUEUE_SQL = {
    post: `
        INSERT INTO ai_mention_jobs (post_id, source_version, requested_by)
        SELECT p.id, p.content_version, p.user_id
        FROM posts p
        JOIN users author ON author.id = p.user_id AND author.account_type = 'human'
        JOIN post_mentions m ON m.post_id = p.id
        JOIN users g ON g.id = m.mentioned_user_id AND g.account_type = 'ai'
        WHERE p.id = $1
          AND p.moderation_status = 'published'
          AND (p.visibility = 'public' OR p.gpt_consent)
          AND NOT EXISTS (SELECT 1 FROM ai_mention_jobs j
                          WHERE j.post_id = p.id AND j.source_version >= m.added_in_version)
        ON CONFLICT DO NOTHING
        RETURNING id`,
    comment: `
        INSERT INTO ai_mention_jobs (comment_id, source_version, requested_by)
        SELECT c.id, c.content_version, c.user_id
        FROM comments c
        JOIN users author ON author.id = c.user_id AND author.account_type = 'human'
        JOIN posts p ON p.id = c.post_id
        JOIN comment_mentions m ON m.comment_id = c.id
        JOIN users g ON g.id = m.mentioned_user_id AND g.account_type = 'ai'
        WHERE c.id = $1
          AND c.moderation_status = 'published'
          AND p.moderation_status = 'published'
          AND (p.visibility = 'public' OR p.gpt_consent)
          AND NOT EXISTS (SELECT 1 FROM ai_mention_jobs j
                          WHERE j.comment_id = c.id AND j.source_version >= m.added_in_version)
        ON CONFLICT DO NOTHING
        RETURNING id`
};

/**
 * Queues a GPT job for a post or comment if one is due (see the rules at the
 * top). Call inside the transaction that saved or published the source.
 * Returns the new job id, or null. Call jobsQueued() after the commit.
 */
async function enqueueIfDue(client, type, id) {
    const { rows } = await client.query(ENQUEUE_SQL[type], [id]);
    return rows[0] ? rows[0].id : null;
}

/** Tells a running worker (if any) that new jobs are waiting. Call after COMMIT. */
function jobsQueued() {
    events.emit("queued");
}

module.exports = {
    getAiUser, hasGptToken, prepareMentions, replaceMentions, mentionsGpt, enqueueIfDue, jobsQueued,
    describeMentions, events, MAX_MENTIONS
};
