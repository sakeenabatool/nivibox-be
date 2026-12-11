/**
 * Admin review of content that automated moderation held back
 * (moderation_status = 'pending_review'). Only reachable through
 * routes/adminRoutes.js, which runs authenticate + requireAdmin first.
 *
 * - The queue shows pending posts AND comments, oldest first, with the
 *   author's id and name only (never email or password_hash), the content,
 *   and the latest automated check. Private posts are shown here (and only
 *   here) to admins, marked isPrivate; the same for a comment on a private post.
 * - A decision is ONE atomic UPDATE ... WHERE moderation_status =
 *   'pending_review', run through withUser(adminId), so the audit trail
 *   records the admin as changed_by together with the status, reason and
 *   reviewer columns, and a moderation_decisions row is written in the same
 *   transaction. If two admins decide at once, the row lock makes the second
 *   UPDATE re-check the condition after the first commits: it matches no row
 *   and gets 409 ALREADY_REVIEWED. Exactly one decision wins.
 */
const pool = require("../config/db");
const ApiError = require("../utils/ApiError");
const { withUser } = require("../utils/transaction");
const { invalidateDashboard } = require("./dashboardService");
const mentions = require("./mentionService");
const notifications = require("./notificationService");

const CONTENT_TYPES = ["post", "comment"];

// SHA-256 (hex) of what the admin reviews: post_content_hash(title, body)
// (migration 007) for posts, the UTF-8 body for comments.
const COMMENT_HASH_SQL = "encode(sha256(convert_to(c.body, 'UTF8')), 'hex')";

/*
 * One row per pending item, in one shape for both types. Comments carry
 * their post's id, title and visibility as context. $1 = type filter or NULL.
 */
const QUEUE_ITEMS = `
    WITH queue AS (
        SELECT 'post'::text          AS type,
               p.id,
               p.user_id,
               p.created_at,
               p.title,
               p.body,
               p.category,
               p.visibility,
               p.moderation_reason,
               post_content_hash(p.title, p.body) AS content_hash,
               NULL::integer         AS post_id,
               NULL::integer         AS parent_comment_id,
               NULL::text            AS post_title,
               NULL::text            AS post_visibility
        FROM posts p
        WHERE p.moderation_status = 'pending_review' AND ($1::text IS NULL OR $1::text = 'post')
        UNION ALL
        SELECT 'comment',
               c.id,
               c.user_id,
               c.created_at,
               NULL,
               c.body,
               NULL,
               NULL,
               c.moderation_reason,
               ${COMMENT_HASH_SQL},
               c.post_id,
               c.parent_comment_id,
               cp.title,
               cp.visibility
        FROM comments c
        JOIN posts cp ON cp.id = c.post_id
        WHERE c.moderation_status = 'pending_review' AND ($1::text IS NULL OR $1::text = 'comment')
    )`;

const QUEUE_PAGE_SQL = `${QUEUE_ITEMS}
    SELECT q.*,
           u.name          AS author_name,
           lr.flagged      AS check_flagged,
           lr.categories   AS check_categories,
           lr.scores       AS check_scores,
           lr.model        AS check_model,
           lr.error        AS check_error,
           lr.created_at   AS check_created_at
    FROM queue q
    JOIN users u ON u.id = q.user_id
    LEFT JOIN LATERAL (
        SELECT mr.flagged, mr.categories, mr.scores, mr.model, mr.error, mr.created_at
        FROM moderation_results mr
        WHERE mr.content_type = q.type AND mr.content_id = q.id
        ORDER BY mr.created_at DESC, mr.id DESC
        LIMIT 1
    ) lr ON true
    ORDER BY q.created_at ASC, q.type ASC, q.id ASC
    LIMIT $2 OFFSET $3`;

const QUEUE_COUNT_SQL = `${QUEUE_ITEMS} SELECT count(*)::int AS total FROM queue`;

/** The latest automated check, as the queue shows it, or null if there is none. */
function mapCheck(row) {
    if (!row.check_created_at) return null;

    if (row.check_error) {
        return { status: "error", error: row.check_error, model: row.check_model, checkedAt: row.check_created_at };
    }

    const categories = row.check_categories || {};
    const scores = row.check_scores || {};
    const flaggedCategories = Object.keys(categories).filter((k) => categories[k] === true).sort();
    // Highest scores first, so the reason for a flag is at the top.
    const topScores = Object.entries(scores)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5)
        .map(([category, score]) => ({ category, score }));

    return {
        status: row.check_flagged ? "flagged" : "clean",
        flaggedCategories,
        topScores,
        scores,
        model: row.check_model,
        checkedAt: row.check_created_at
    };
}

function mapQueueItem(row) {
    const isPost = row.type === "post";
    const isPrivate = (isPost ? row.visibility : row.post_visibility) === "private";

    return {
        type: row.type,
        id: row.id,
        createdAt: row.created_at,
        author: { id: row.user_id, name: row.author_name },
        content: isPost
            ? { title: row.title, body: row.body, category: row.category, visibility: row.visibility }
            : {
                body: row.body,
                postId: row.post_id,
                parentCommentId: row.parent_comment_id,
                post: { id: row.post_id, title: row.post_title, visibility: row.post_visibility }
            },
        isPrivate,
        moderationReason: row.moderation_reason,
        contentHash: row.content_hash,
        latestCheck: mapCheck(row)
    };
}

/**
 * GET /api/admin/moderation/queue: pending posts and comments, oldest first.
 * `type` ('post' | 'comment' | undefined) narrows the list.
 */
async function listQueue({ limit, offset, type }) {
    const filter = type ?? null;
    const [{ rows }, count] = await Promise.all([
        pool.query(QUEUE_PAGE_SQL, [filter, limit, offset]),
        pool.query(QUEUE_COUNT_SQL, [filter])
    ]);

    return { items: rows.map(mapQueueItem), total: count.rows[0].total };
}

/*
 * The atomic decision, one fixed statement per type (no table name is ever
 * interpolated). $1 id, $2 new status, $3 reason, $4 admin id,
 * $5 expected content hash or NULL. Matches only while the item is still
 * pending (and, with $5, still exactly the content the admin reviewed).
 */
const DECIDE_SQL = {
    post: `
        UPDATE posts p
        SET moderation_status = $2, moderation_reason = $3, reviewed_by = $4, reviewed_at = now()
        WHERE p.id = $1 AND p.moderation_status = 'pending_review'
          AND ($5::text IS NULL OR post_content_hash(p.title, p.body) = $5::text)
        RETURNING p.id, p.user_id AS "authorId", p.user_id AS "dashboardOwnerId",
                  p.moderation_status AS status, p.moderation_reason AS reason, p.reviewed_at AS "reviewedAt"`,
    comment: `
        UPDATE comments c
        SET moderation_status = $2, moderation_reason = $3, reviewed_by = $4, reviewed_at = now()
        WHERE c.id = $1 AND c.moderation_status = 'pending_review'
          AND ($5::text IS NULL OR ${COMMENT_HASH_SQL} = $5::text)
        RETURNING c.id, c.user_id AS "authorId",
                  (SELECT po.user_id FROM posts po WHERE po.id = c.post_id) AS "dashboardOwnerId",
                  c.moderation_status AS status, c.moderation_reason AS reason, c.reviewed_at AS "reviewedAt"`
};

// Why a decision matched nothing: the current state of the item.
const CURRENT_STATE_SQL = {
    post: `SELECT p.user_id AS "authorId", p.moderation_status AS status,
                  post_content_hash(p.title, p.body) AS hash
           FROM posts p WHERE p.id = $1`,
    comment: `SELECT c.user_id AS "authorId", c.moderation_status AS status,
                     ${COMMENT_HASH_SQL} AS hash
              FROM comments c WHERE c.id = $1`
};

const STATUS_FOR = { approved: "published", rejected: "rejected" };

/**
 * POST /api/admin/moderation/:type/:id/decision.
 * - 400 if a rejection has no reason (or the type is invalid: checked by the controller).
 * - 404 if the item does not exist.
 * - 403 CANNOT_REVIEW_OWN_CONTENT for an admin's own post or comment.
 * - 409 ALREADY_REVIEWED if it is no longer pending (another admin won),
 *   409 CONTENT_CHANGED if contentHash was sent and the author edited it since.
 * Returns { type, id, decision, status, reason, reviewedAt, reviewedBy: { id, name } }.
 */
async function decide(admin, type, id, { decision, reason, contentHash }) {
    if (decision === "rejected" && !reason) {
        throw ApiError.validation([{ field: "reason", message: "A reason is required to reject content" }]);
    }

    const status = STATUS_FOR[decision];

    const result = await withUser(admin.id, async (client) => {
        // Admins never decide on their own content (checked before the update
        // so the attempt changes nothing).
        const own = await client.query(CURRENT_STATE_SQL[type], [id]);
        if (own.rows.length === 0) {
            throw ApiError.notFound(`${type.toUpperCase()}_NOT_FOUND`, `${type === "post" ? "Post" : "Comment"} not found`);
        }
        if (own.rows[0].authorId === admin.id) {
            throw ApiError.forbidden("You cannot review your own content", "CANNOT_REVIEW_OWN_CONTENT");
        }

        const { rows } = await client.query(DECIDE_SQL[type], [id, status, reason ?? null, admin.id, contentHash ?? null]);

        if (rows.length === 0) {
            // Re-read the committed state: the competing transaction has finished by now.
            const now = (await client.query(CURRENT_STATE_SQL[type], [id])).rows[0];
            if (!now) {
                throw ApiError.notFound(`${type.toUpperCase()}_NOT_FOUND`, `${type === "post" ? "Post" : "Comment"} not found`);
            }
            if (now.status !== "pending_review") {
                throw ApiError.conflict("ALREADY_REVIEWED", `This ${type} was already reviewed (it is now ${now.status}).`);
            }
            throw ApiError.conflict("CONTENT_CHANGED", `The author changed this ${type} after you loaded it. Reload the queue and review it again.`);
        }

        const decided = rows[0];
        await client.query(
            `INSERT INTO moderation_decisions (content_type, content_id, decision, reason, reviewed_by, reviewed_at)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [type, id, decision, reason ?? null, admin.id, decided.reviewedAt]
        );

        // Held content with a selected @GPT mention is answered only once an
        // admin approves it (Assignment 6).
        decided.jobId = decision === "approved" ? await mentions.enqueueIfDue(client, type, id) : null;
        return decided;
    });

    if (result.jobId) mentions.jobsQueued();

    // The item became visible (approved) or stays hidden (rejected): either
    // way the dashboard that counts it must be recomputed.
    await invalidateDashboard(result.dashboardOwnerId);

    // Background: tell the author their post was approved or rejected.
    if (type === "post") notifications.notifyPostDecision(id, decision, result.reason);

    return {
        type,
        id,
        decision,
        status: result.status,
        reason: result.reason,
        reviewedAt: result.reviewedAt,
        reviewedBy: { id: admin.id, name: admin.name }
    };
}

module.exports = { listQueue, decide, CONTENT_TYPES };
