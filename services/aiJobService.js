/**
 * Read and retry GPT mention jobs (Assignment 6). There is deliberately no
 * endpoint that takes free text and calls OpenAI: jobs are only created by
 * saving content with a selected @GPT mention (mentionService).
 *
 *   listForPost   jobs of a post and of its comments the viewer may see
 *   getJob        one job, for the person who requested it only
 *   retryJob      a FAILED job back to 'queued' (requester only)
 */
const pool = require("../config/db");
const ApiError = require("../utils/ApiError");
const { assertPostVisible } = require("./postService");
const mentions = require("./mentionService");

const JOB_COLUMNS = `
    j.id,
    CASE WHEN j.post_id IS NOT NULL THEN 'post' ELSE 'comment' END AS "sourceType",
    COALESCE(j.post_id, j.comment_id) AS "sourceId",
    j.status, j.response_comment_id AS "responseCommentId", j.last_error AS "lastError",
    j.requested_by AS "requestedBy", j.created_at AS "createdAt", j.updated_at AS "updatedAt"`;

/** API shape. error is a fixed, safe sentence (never provider text). */
function mapJob(row, viewerId) {
    return {
        id: row.id,
        sourceType: row.sourceType,
        sourceId: row.sourceId,
        status: row.status,
        responseCommentId: row.responseCommentId,
        error: row.status === "failed" || row.status === "cancelled" ? row.lastError : null,
        canRetry: row.status === "failed" && row.requestedBy === viewerId,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt
    };
}

async function listForPost(viewerId, postId) {
    await assertPostVisible(viewerId, postId);   // 404 for hidden posts and blocks
    const { rows } = await pool.query(
        `SELECT ${JOB_COLUMNS}
         FROM ai_mention_jobs j
         LEFT JOIN comments c ON c.id = j.comment_id
         WHERE (j.post_id = $2 OR c.post_id = $2)
           AND (j.comment_id IS NULL OR c.moderation_status = 'published' OR c.user_id = $1)
         ORDER BY j.id`,
        [viewerId, postId]
    );
    return rows.map((row) => mapJob(row, viewerId));
}

async function getJob(viewerId, jobId) {
    const { rows } = await pool.query(`SELECT ${JOB_COLUMNS} FROM ai_mention_jobs j WHERE j.id = $1 AND j.requested_by = $2`, [jobId, viewerId]);
    if (!rows[0]) throw ApiError.notFound("JOB_NOT_FOUND", "GPT job not found");
    return mapJob(rows[0], viewerId);
}

async function retryJob(viewerId, jobId) {
    const { rows } = await pool.query(
        `UPDATE ai_mention_jobs j
         SET status = 'queued', attempts = 0, next_attempt_at = now(), last_error = NULL, updated_at = now()
         WHERE j.id = $1 AND j.requested_by = $2 AND j.status = 'failed'
         RETURNING ${JOB_COLUMNS}`,
        [jobId, viewerId]
    );
    if (!rows[0]) {
        const job = await getJob(viewerId, jobId);   // 404 if not theirs
        throw ApiError.conflict("JOB_NOT_RETRYABLE", `Only a failed GPT job can be retried (this one is ${job.status}).`);
    }
    mentions.jobsQueued();
    return mapJob(rows[0], viewerId);
}

/** GET /api/mentionables?query=: the AI accounts whose name starts with query. */
async function listMentionables(query) {
    const ai = await mentions.getAiUser();
    const { isAiAvailable } = require("./aiClient");
    const q = String(query || "").trim().replace(/^@/, "").toLowerCase();
    if (!ai || !isAiAvailable() || !ai.name.toLowerCase().startsWith(q)) return [];
    return [{ id: ai.id, name: ai.name, type: "ai" }];
}

module.exports = { listForPost, getJob, retryJob, listMentionables };
