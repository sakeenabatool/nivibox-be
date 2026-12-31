const pool = require("../config/db");
const ApiError = require("../utils/ApiError");
const { withTransaction, withUser } = require("../utils/transaction");
const { USER_AVATAR_URL } = require("../utils/avatar");
const { POST_VISIBLE_TO_VIEWER, COMMENT_VISIBLE_TO_VIEWER, REPLY_VISIBLE_TO_VIEWER } = require("./visibility");
const moderation = require("./moderationService");
const { assertPostOpen, assertRecheckAllowed, moderationUnavailable } = require("./postService");
const { invalidateDashboard } = require("./dashboardService");
const notifications = require("./notificationService");
const mentions = require("./mentionService");

/**
 * Comment/reply plus the author's PUBLIC fields, as seen by the viewer in $1.
 * replyCount = direct replies the viewer may see. moderation_status/reason
 * are selected for the author's own view only (mapComment).
 */
const COMMENT_SELECT = `
    SELECT c.id,
           c.post_id           AS "postId",
           c.parent_comment_id AS "parentCommentId",
           c.body,
           c.created_at        AS "createdAt",
           c.moderation_status AS "moderationStatus",
           c.moderation_reason AS "moderationReason",
           u.account_type = 'ai' AS "aiGenerated",
           (SELECT COALESCE(json_agg(json_build_object('userId', mu.id, 'name', mu.name, 'type', mu.account_type)
                                     ORDER BY mu.id), '[]'::json)
            FROM comment_mentions cm JOIN users mu ON mu.id = cm.mentioned_user_id
            WHERE cm.comment_id = c.id) AS mentions,
           u.id                AS "authorId",
           u.name              AS "authorName",
           u.created_at        AS "authorCreatedAt",
           ${USER_AVATAR_URL}  AS "authorAvatarUrl",
           (SELECT count(*)::int FROM comments r
            WHERE r.parent_comment_id = c.id AND ${REPLY_VISIBLE_TO_VIEWER}) AS "replyCount"
    FROM comments c
    JOIN users u ON u.id = c.user_id`;

const OLDEST_FIRST = "ORDER BY c.created_at ASC, c.id ASC";

const recheckPath = (commentId) => `/api/comments/${commentId}/moderation/recheck`;

/**
 * API shape of a comment. moderationStatus and moderationReason are added
 * ONLY when the viewer wrote it; others only ever see published comments.
 */
function mapComment(row, viewerId) {
    const comment = {
        id: row.id,
        postId: row.postId,
        parentCommentId: row.parentCommentId,
        body: row.body,
        createdAt: row.createdAt,
        author: { id: row.authorId, name: row.authorName, createdAt: row.authorCreatedAt, avatarUrl: row.authorAvatarUrl },
        replyCount: row.replyCount,
        aiGenerated: row.aiGenerated,
        mentions: row.mentions
    };

    if (row.authorId === viewerId) {
        comment.moderationStatus = row.moderationStatus;
        comment.moderationReason = row.moderationReason;
    }

    return comment;
}

/** Shapes a freshly inserted row (from RETURNING) using the authenticated author. */
function mapNewComment(row, user, mentionList = []) {
    return {
        id: row.id,
        postId: row.postId,
        parentCommentId: row.parentCommentId,
        body: row.body,
        createdAt: row.createdAt,
        author: { id: user.id, name: user.name, createdAt: user.createdAt, avatarUrl: user.avatarUrl },
        replyCount: 0,
        aiGenerated: false,
        mentions: mentionList,
        moderationStatus: row.moderationStatus,
        moderationReason: row.moderationReason
    };
}

// postOwnerId: whose dashboard the new comment or reply changes (not part of the API response).
const RETURNING_COMMENT = `RETURNING id, post_id AS "postId", parent_comment_id AS "parentCommentId",
                                    body, created_at AS "createdAt",
                                    moderation_status AS "moderationStatus", moderation_reason AS "moderationReason",
                                    (SELECT po.user_id FROM posts po WHERE po.id = comments.post_id) AS "postOwnerId"`;

/** One comment as its author sees it (used after the author's own writes). */
async function getComment(viewerId, commentId, db = pool) {
    const { rows } = await db.query(`${COMMENT_SELECT} WHERE c.id = $2`, [viewerId, commentId]);

    if (rows.length === 0) {
        throw ApiError.notFound("COMMENT_NOT_FOUND", "Comment not found");
    }

    return mapComment(rows[0], viewerId);
}

// ---------------------------------------------------------------------------
// Top-level comments (parent_comment_id IS NULL)
// ---------------------------------------------------------------------------

/**
 * Top-level comments of a post the viewer may see, oldest first. Replies are
 * never included. Other users' unpublished comments are left out; your own
 * are included with their status. 404 POST_NOT_FOUND if the post is missing
 * or hidden from the viewer (block, or another user's unpublished post).
 */
async function listTopLevelComments(viewerId, postId, { limit, offset }) {
    const post = await pool.query(`SELECT 1 FROM posts p WHERE p.id = $2 AND ${POST_VISIBLE_TO_VIEWER}`, [viewerId, postId]);

    if (post.rowCount === 0) {
        throw ApiError.notFound("POST_NOT_FOUND", "Post not found");
    }

    const countResult = await pool.query(
        `SELECT count(*)::int AS total FROM comments c
         WHERE c.post_id = $2 AND c.parent_comment_id IS NULL AND ${COMMENT_VISIBLE_TO_VIEWER}`,
        [viewerId, postId]
    );

    const { rows } = await pool.query(
        `${COMMENT_SELECT}
         WHERE c.post_id = $2 AND c.parent_comment_id IS NULL AND ${COMMENT_VISIBLE_TO_VIEWER}
         ${OLDEST_FIRST}
         LIMIT $3 OFFSET $4`,
        [viewerId, postId, limit, offset]
    );

    return { comments: rows.map((row) => mapComment(row, viewerId)), total: countResult.rows[0].total };
}

/** The post's visibility and GPT opt-in, for validating an @GPT mention in a comment on it. */
async function postPrivacy(postId) {
    const { rows } = await pool.query("SELECT visibility, gpt_consent FROM posts WHERE id = $1", [postId]);
    return rows[0] ? { isPrivate: rows[0].visibility === "private", gptConsent: rows[0].gpt_consent } : { isPrivate: false, gptConsent: false };
}

/**
 * Creates a top-level comment on a PUBLISHED post the author can see
 * (404 POST_NOT_FOUND / 409 POST_NOT_PUBLISHED otherwise).
 * The text is moderated first; the comment is inserted with the resulting
 * status (clean -> published, flagged/error -> pending_review) and the check
 * is stored, in one withUser transaction. The INSERT ... SELECT re-checks the
 * post in the same statement. parent_comment_id is always NULL here.
 * Returns { comment, moderation }.
 */
async function createTopLevelComment(user, postId, { body, mentions: requested }, { guard } = {}) {
    await assertPostOpen(user.id, postId);
    const selected = await mentions.prepareMentions(user.id, { text: body, mentions: requested, ...(await postPrivacy(postId)) });

    const check = await moderation.checkText(body);
    const { status, reason } = moderation.resolveStatus(check, false);

    const row = await withUser(user.id, async (client) => {
        if (guard) await guard(client);
        const { rows } = await client.query(
            `INSERT INTO comments (post_id, user_id, body, parent_comment_id, moderation_status, moderation_reason)
             SELECT p.id, $1, $3, NULL, $4, $5
             FROM posts p
             WHERE p.id = $2 AND ${POST_VISIBLE_TO_VIEWER} AND p.moderation_status = 'published'
             ${RETURNING_COMMENT}`,
            [user.id, postId, body, status, reason]
        );

        if (rows.length === 0) {
            await assertPostOpen(user.id, postId, client);   // throws 404 or 409
            throw ApiError.notFound("POST_NOT_FOUND", "Post not found");
        }

        await moderation.recordCheck(client, "comment", rows[0].id, check);
        await mentions.replaceMentions(client, "comment", rows[0].id, selected.mentionIds, 1);
        rows[0].jobId = status === "published" ? await mentions.enqueueIfDue(client, "comment", rows[0].id) : null;
        return rows[0];
    });

    if (row.jobId) mentions.jobsQueued();
    await invalidateDashboard(row.postOwnerId);
    if (status === "published") notifications.notifyComment(user.id, row.id);   // background
    return { comment: mapNewComment(row, user, selected.mentions), moderation: moderation.describeCheck(check, status, "comment", recheckPath(row.id)) };
}

// ---------------------------------------------------------------------------
// Replies (parent_comment_id = parent's id)
// ---------------------------------------------------------------------------

/**
 * Loads a comment for the viewer: { id, post_id, open }, or 404
 * COMMENT_NOT_FOUND unless the comment, every comment above it and its post
 * are all visible to the viewer. `open` is true when the post and the whole
 * chain are published (a reply may be added).
 */
async function findVisibleComment(viewerId, commentId, message = "Comment not found") {
    const { rows } = await pool.query(
        `WITH RECURSIVE chain AS (
             SELECT c.id, c.parent_comment_id, c.user_id, c.moderation_status
             FROM comments c WHERE c.id = $2
             UNION ALL
             SELECT c.id, c.parent_comment_id, c.user_id, c.moderation_status
             FROM comments c JOIN chain ch ON c.id = ch.parent_comment_id
         )
         SELECT t.id, t.post_id,
                ${POST_VISIBLE_TO_VIEWER} AS "postVisible",
                p.moderation_status = 'published' AS "postPublished",
                (SELECT bool_and(ch.moderation_status = 'published' OR ch.user_id = $1) FROM chain ch) AS "chainVisible",
                (SELECT bool_and(ch.moderation_status = 'published') FROM chain ch) AS "chainPublished"
         FROM comments t
         JOIN posts p ON p.id = t.post_id
         WHERE t.id = $2`,
        [viewerId, commentId]
    );

    const row = rows[0];

    if (!row || !row.postVisible || !row.chainVisible) {
        throw ApiError.notFound("COMMENT_NOT_FOUND", message);
    }

    return { id: row.id, post_id: row.post_id, open: row.postPublished && row.chainPublished };
}

/** Direct replies to a comment the viewer may see, oldest first. 404 if the comment is not reachable. */
async function listReplies(viewerId, parentCommentId, { limit, offset }) {
    await findVisibleComment(viewerId, parentCommentId);

    const countResult = await pool.query(
        `SELECT count(*)::int AS total FROM comments c WHERE c.parent_comment_id = $2 AND ${COMMENT_VISIBLE_TO_VIEWER}`,
        [viewerId, parentCommentId]
    );

    const { rows } = await pool.query(
        `${COMMENT_SELECT}
         WHERE c.parent_comment_id = $2 AND ${COMMENT_VISIBLE_TO_VIEWER}
         ${OLDEST_FIRST}
         LIMIT $3 OFFSET $4`,
        [viewerId, parentCommentId, limit, offset]
    );

    return { replies: rows.map((row) => mapComment(row, viewerId)), total: countResult.rows[0].total };
}

/**
 * Creates a reply to `parentCommentId`.
 * - The parent, its ancestors and its post must be visible to the caller
 *   (404 COMMENT_NOT_FOUND, also when a block hides the post), and published
 *   (409 COMMENT_NOT_PUBLISHED, e.g. replying to your own pending comment).
 * - If the request names a postId, the parent must belong to that post
 *   (400 VALIDATION_ERROR otherwise).
 * - The reply's post_id is always the parent's post_id; the composite FK
 *   (parent_comment_id, post_id) -> comments(id, post_id) enforces this in
 *   the database as well.
 * - The reply is moderated like a top-level comment.
 * Returns { comment, moderation }.
 */
async function createReply(user, parentCommentId, { body, postId, mentions: requested }) {
    const parent = await findVisibleComment(user.id, parentCommentId, "Parent comment not found");

    if (postId !== undefined && postId !== parent.post_id) {
        throw ApiError.validation([
            { field: "postId", message: `Parent comment ${parentCommentId} does not belong to post ${postId}` }
        ]);
    }

    if (!parent.open) {
        throw ApiError.conflict("COMMENT_NOT_PUBLISHED", "You can only reply to published comments on published posts");
    }

    const selected = await mentions.prepareMentions(user.id, { text: body, mentions: requested, ...(await postPrivacy(parent.post_id)) });

    const check = await moderation.checkText(body);
    const { status, reason } = moderation.resolveStatus(check, false);

    try {
        const row = await withUser(user.id, async (client) => {
            const { rows } = await client.query(
                `INSERT INTO comments (post_id, user_id, body, parent_comment_id, moderation_status, moderation_reason)
                 VALUES ($1, $2, $3, $4, $5, $6)
                 ${RETURNING_COMMENT}`,
                [parent.post_id, user.id, body, parent.id, status, reason]
            );
            await moderation.recordCheck(client, "comment", rows[0].id, check);
            await mentions.replaceMentions(client, "comment", rows[0].id, selected.mentionIds, 1);
            rows[0].jobId = status === "published" ? await mentions.enqueueIfDue(client, "comment", rows[0].id) : null;
            return rows[0];
        });

        if (row.jobId) mentions.jobsQueued();
        // Replies count in commentsOverTime too: invalidate the post owner.
        await invalidateDashboard(row.postOwnerId);
        if (status === "published") notifications.notifyComment(user.id, row.id);   // background
        return { comment: mapNewComment(row, user, selected.mentions), moderation: moderation.describeCheck(check, status, "comment", recheckPath(row.id)) };
    } catch (err) {
        // The parent was deleted between the check and the insert.
        if (err.code === "23503" && err.constraint === "fk_comments_parent_same_post") {
            throw ApiError.notFound("COMMENT_NOT_FOUND", "Parent comment not found");
        }
        throw err;
    }
}

// ---------------------------------------------------------------------------
// Edit / delete / re-check (comments and replies alike), author only
// ---------------------------------------------------------------------------

/**
 * Checks that the caller wrote the comment and returns its body, status and
 * post owner. Post owners get no extra rights. 404 if missing; 403 if someone
 * else's, except another user's UNPUBLISHED comment answers 404.
 * With `lock`, the row is locked FOR UPDATE for the rest of the transaction.
 */
async function loadOwnComment(db, commentId, userId, action, { lock = false } = {}) {
    if (lock) {
        // Lock the comment row first; the read below then sees its committed state.
        await db.query("SELECT id FROM comments WHERE id = $1 FOR UPDATE", [commentId]);
    }

    const { rows } = await db.query(
        `SELECT c.user_id, c.body, c.moderation_status, p.user_id AS post_owner_id,
                p.visibility AS post_visibility, p.gpt_consent AS post_gpt_consent
         FROM comments c JOIN posts p ON p.id = c.post_id
         WHERE c.id = $1`,
        [commentId]
    );

    if (rows.length === 0 || (rows[0].user_id !== userId && rows[0].moderation_status !== "published")) {
        throw ApiError.notFound("COMMENT_NOT_FOUND", "Comment not found");
    }

    if (rows[0].user_id !== userId) {
        throw ApiError.forbidden(`You can only ${action} your own comments`);
    }

    return rows[0];
}

class StaleEdit extends Error {}
const EDIT_ATTEMPTS = 2;

/**
 * Updates only the body; post_id and parent_comment_id can never change.
 * A meaningful edit (more than whitespace) is moderated again before it is
 * written, including edits of published comments, exactly like posts (see
 * postService.updatePost). A whitespace-only or no-op edit keeps the status.
 * The post owner's dashboard is invalidated only when the comment's status
 * changed (it became hidden from, or visible to, the dashboard's counts);
 * a text change alone changes no dashboard metric.
 * Returns { comment, moderation }.
 */
async function updateComment(userId, commentId, { body, mentions: requested }) {
    for (let attempt = 1; attempt <= EDIT_ATTEMPTS; attempt += 1) {
        const current = await loadOwnComment(pool, commentId, userId, "edit");
        const selected = await mentions.prepareMentions(userId, {
            text: body,
            mentions: requested,
            isPrivate: current.post_visibility === "private",
            gptConsent: current.post_gpt_consent,
            alreadyMentioned: await mentions.mentionsGpt(pool, "comment", commentId)
        });
        const check = moderation.normalizeText(current.body) !== moderation.normalizeText(body)
            ? await moderation.checkText(body)
            : null;

        try {
            const result = await withUser(userId, async (client) => {
                const locked = await loadOwnComment(client, commentId, userId, "edit", { lock: true });
                const changed = moderation.normalizeText(locked.body) !== moderation.normalizeText(body);

                if (changed && !check) throw new StaleEdit();

                let status = locked.moderation_status;
                let reason;
                if (changed) {
                    const needsAdmin = await moderation.adminReviewRequired(client, "comment", commentId, locked.moderation_status);
                    ({ status, reason } = moderation.resolveStatus(check, needsAdmin));
                    // content_version counts meaningful text edits (Assignment 6).
                    await client.query(
                        `UPDATE comments SET body = $1, moderation_status = $2, moderation_reason = $3,
                                             content_version = content_version + 1
                         WHERE id = $4`,
                        [body, status, reason, commentId]
                    );
                    await moderation.recordCheck(client, "comment", commentId, check);
                } else {
                    await client.query("UPDATE comments SET body = $1 WHERE id = $2", [body, commentId]);
                }

                const { rows: [saved] } = await client.query("SELECT content_version AS version FROM comments WHERE id = $1", [commentId]);
                await mentions.replaceMentions(client, "comment", commentId, selected.mentionIds, saved.version);
                const jobId = status === "published" ? await mentions.enqueueIfDue(client, "comment", commentId) : null;

                return {
                    jobId,
                    comment: await getComment(userId, commentId, client),
                    moderation: moderation.describeCheck(changed ? check : null, status, "comment", recheckPath(commentId)),
                    postOwnerId: locked.post_owner_id,
                    statusChanged: status !== locked.moderation_status
                };
            });

            if (result.jobId) mentions.jobsQueued();
            if (result.statusChanged) await invalidateDashboard(result.postOwnerId);
            return { comment: result.comment, moderation: result.moderation };
        } catch (err) {
            if (!(err instanceof StaleEdit)) throw err;
        }
    }

    throw ApiError.conflict("EDIT_CONFLICT", "The comment was changed by another request while saving. Please try again.");
}

/**
 * Repeats automated moderation of the author's own comment after a failed
 * check (POST /api/comments/:id/moderation/recheck). Same rules and errors as
 * postService.recheckPost. Returns { comment, moderation }.
 */
async function recheckComment(userId, commentId) {
    const current = await loadOwnComment(pool, commentId, userId, "re-check");
    await assertRecheckAllowed(current.moderation_status, await moderation.latestCheck(pool, "comment", commentId));

    const check = await moderation.checkText(current.body);

    const result = await withUser(userId, async (client) => {
        const locked = await loadOwnComment(client, commentId, userId, "re-check", { lock: true });

        if (moderation.normalizeText(locked.body) !== moderation.normalizeText(current.body) ||
            locked.moderation_status !== current.moderation_status) {
            throw ApiError.conflict("EDIT_CONFLICT", "The comment changed while it was being checked. Please try again.");
        }

        await moderation.recordCheck(client, "comment", commentId, check);
        if (check.outcome === "error") return null;

        const needsAdmin = await moderation.adminReviewRequired(client, "comment", commentId, locked.moderation_status);
        const { status, reason } = moderation.resolveStatus(check, needsAdmin);
        await client.query("UPDATE comments SET moderation_status = $1, moderation_reason = $2 WHERE id = $3", [status, reason, commentId]);
        const jobId = status === "published" ? await mentions.enqueueIfDue(client, "comment", commentId) : null;

        return {
            jobId,
            comment: await getComment(userId, commentId, client),
            moderation: moderation.describeCheck(check, status, "comment", recheckPath(commentId)),
            postOwnerId: locked.post_owner_id,
            statusChanged: status !== locked.moderation_status
        };
    });

    if (!result) throw moderationUnavailable("comment");

    if (result.jobId) mentions.jobsQueued();
    if (result.statusChanged) await invalidateDashboard(result.postOwnerId);
    return { comment: result.comment, moderation: result.moderation };
}

/**
 * Deletes a comment or reply. All descendants are removed by the
 * self-referencing ON DELETE CASCADE; they are counted first, in the same
 * transaction, so the response can report how many were removed.
 * Invalidates the dashboard of the POST OWNER (not the comment's author)
 * after the commit.
 */
async function deleteComment(userId, commentId) {
    const { result, postOwnerId } = await withTransaction(async (client) => {
        await loadOwnComment(client, commentId, userId, "delete", { lock: true });

        const descendants = await client.query(
            `WITH RECURSIVE tree AS (
                 SELECT id FROM comments WHERE parent_comment_id = $1
                 UNION ALL
                 SELECT c.id FROM comments c JOIN tree t ON c.parent_comment_id = t.id
             )
             SELECT count(*)::int AS n FROM tree`,
            [commentId]
        );

        const deleted = await client.query(
            `DELETE FROM comments c WHERE c.id = $1
             RETURNING (SELECT po.user_id FROM posts po WHERE po.id = c.post_id) AS "postOwnerId"`,
            [commentId]
        );

        return {
            result: { id: commentId, deleted: true, deletedReplies: descendants.rows[0].n },
            postOwnerId: deleted.rows[0].postOwnerId
        };
    });

    await invalidateDashboard(postOwnerId);
    return result;
}

module.exports = {
    listTopLevelComments,
    createTopLevelComment,
    listReplies,
    createReply,
    updateComment,
    recheckComment,
    deleteComment
};
