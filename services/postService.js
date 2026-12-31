const pool = require("../config/db");
const ApiError = require("../utils/ApiError");
const { withTransaction, withUser } = require("../utils/transaction");
const userService = require("./userService");
const chatService = require("./chatService");
const { POST_VISIBLE_TO_VIEWER, POST_OPEN_TO_VIEWER, POST_OPEN_TO_RECIPIENT, COMMENT_VISIBLE_TO_VIEWER } = require("./visibility");
const moderation = require("./moderationService");
const { invalidateDashboard } = require("./dashboardService");
const notifications = require("./notificationService");
const mentions = require("./mentionService");
const { USER_AVATAR_URL } = require("../utils/avatar");

/**
 * Post plus the author's PUBLIC fields only, as seen by the viewer.
 * Every query using it passes the viewer's user id as $1 (likedByMe, the
 * visible-comment count and POST_VISIBLE_TO_VIEWER: posts by anyone blocked
 * in either direction, and other users' unpublished posts, are hidden).
 * commentCount counts the comments and replies the viewer can reach: visible
 * ones whose ancestors are all visible. shareCount counts every share.
 * moderation_status/reason are selected for the author's own view only (mapPost).
 */
const POST_SELECT = `
    SELECT p.id,
           p.title,
           p.body,
           p.category,
           p.created_at AS "createdAt",
           p.moderation_status AS "moderationStatus",
           p.moderation_reason AS "moderationReason",
           p.visibility,
           p.summary,
           p.summary_status AS "summaryStatus",
           p.summary_generated_at AS "summaryGeneratedAt",
           p.gpt_consent AS "gptConsent",
           (SELECT COALESCE(json_agg(json_build_object('userId', mu.id, 'name', mu.name, 'type', mu.account_type)
                                     ORDER BY mu.id), '[]'::json)
            FROM post_mentions pm JOIN users mu ON mu.id = pm.mentioned_user_id
            WHERE pm.post_id = p.id) AS mentions,
           u.id         AS "authorId",
           u.name       AS "authorName",
           u.created_at AS "authorCreatedAt",
           ${USER_AVATAR_URL} AS "authorAvatarUrl",
           (WITH RECURSIVE visible_comments AS (
                SELECT c.id FROM comments c
                WHERE c.post_id = p.id AND c.parent_comment_id IS NULL AND ${COMMENT_VISIBLE_TO_VIEWER}
                UNION ALL
                SELECT c.id FROM comments c
                JOIN visible_comments vc ON c.parent_comment_id = vc.id
                WHERE ${COMMENT_VISIBLE_TO_VIEWER}
            ) SELECT count(*)::int FROM visible_comments) AS "commentCount",
           (SELECT count(*)::int FROM post_likes pl WHERE pl.post_id = p.id) AS "likeCount",
           EXISTS (SELECT 1 FROM post_likes pl WHERE pl.post_id = p.id AND pl.user_id = $1) AS "likedByMe",
           (SELECT count(*)::int FROM post_shares ps WHERE ps.post_id = p.id) AS "shareCount"
    FROM posts p
    JOIN users u ON u.id = p.user_id`;

const NEWEST_FIRST = "ORDER BY p.created_at DESC, p.id DESC";

const recheckPath = (postId) => `/api/posts/${postId}/moderation/recheck`;

/**
 * API shape of a post. visibility, moderationStatus, moderationReason and the
 * summary fields are added ONLY when the viewer is the author; everyone else
 * only ever sees published public posts, so the shape for them is unchanged.
 * summaryStatus is 'none' | 'draft_saved' (matches the current text) |
 * 'outdated' (the title or body changed since; derived by the database),
 * and summaryOutdated is the same as a boolean for the UI.
 */
function mapPost(row, viewerId) {
    const post = {
        id: row.id,
        title: row.title,
        body: row.body,
        category: row.category,
        createdAt: row.createdAt,
        author: { id: row.authorId, name: row.authorName, createdAt: row.authorCreatedAt, avatarUrl: row.authorAvatarUrl },
        commentCount: row.commentCount,
        likeCount: row.likeCount,
        likedByMe: row.likedByMe,
        shareCount: row.shareCount,
        mentions: row.mentions
    };

    if (row.authorId === viewerId) {
        post.visibility = row.visibility;
        post.gptConsent = row.gptConsent;
        post.moderationStatus = row.moderationStatus;
        post.moderationReason = row.moderationReason;
        post.summary = row.summary;
        post.summaryStatus = row.summaryStatus;
        post.summaryOutdated = row.summaryStatus === "outdated";
        post.summaryGeneratedAt = row.summaryGeneratedAt;
    }

    return post;
}

/** All posts the viewer may see, newest first, optionally in one category. */
async function listPosts(viewerId, { limit, offset, category }) {
    if (category) await assertCategoryExists(category);

    const countResult = category
        ? await pool.query(
            `SELECT count(*)::int AS total FROM posts p WHERE p.category = $2 AND ${POST_VISIBLE_TO_VIEWER}`,
            [viewerId, category]
        )
        : await pool.query(
            `SELECT count(*)::int AS total FROM posts p WHERE ${POST_VISIBLE_TO_VIEWER}`,
            [viewerId]
        );

    const { rows } = category
        ? await pool.query(
            `${POST_SELECT} WHERE p.category = $2 AND ${POST_VISIBLE_TO_VIEWER} ${NEWEST_FIRST} LIMIT $3 OFFSET $4`,
            [viewerId, category, limit, offset]
        )
        : await pool.query(
            `${POST_SELECT} WHERE ${POST_VISIBLE_TO_VIEWER} ${NEWEST_FIRST} LIMIT $2 OFFSET $3`,
            [viewerId, limit, offset]
        );

    return { posts: rows.map((row) => mapPost(row, viewerId)), total: countResult.rows[0].total };
}

async function listCategories() {
    const { rows } = await pool.query("SELECT name FROM post_categories ORDER BY name");
    return rows.map((r) => r.name);
}

async function assertCategoryExists(category) {
    const { rows } = await pool.query("SELECT 1 FROM post_categories WHERE name = $1", [category]);

    if (rows.length === 0) {
        throw ApiError.validation([{ field: "category", message: "Unknown category" }]);
    }
}

/**
 * One user's posts, newest first. 404 if the user does not exist.
 * Empty (total 0) when a block exists in either direction: the profile itself
 * stays visible, and it is not revealed which of the two placed the block.
 * Other users' unpublished posts are not listed; your own are.
 */
async function listPostsByUser(viewerId, userId, { limit, offset }) {
    await userService.assertUserExists(userId);

    const countResult = await pool.query(
        `SELECT count(*)::int AS total FROM posts p WHERE p.user_id = $2 AND ${POST_VISIBLE_TO_VIEWER}`,
        [viewerId, userId]
    );
    const { rows } = await pool.query(
        `${POST_SELECT} WHERE p.user_id = $2 AND ${POST_VISIBLE_TO_VIEWER} ${NEWEST_FIRST} LIMIT $3 OFFSET $4`,
        [viewerId, userId, limit, offset]
    );

    return { posts: rows.map((row) => mapPost(row, viewerId)), total: countResult.rows[0].total };
}

/**
 * One post as seen by the viewer, or 404 POST_NOT_FOUND (also when hidden by a
 * block or unpublished and not the viewer's own). `db` may be a transaction client.
 */
async function getPost(viewerId, postId, db = pool) {
    const { rows } = await db.query(`${POST_SELECT} WHERE p.id = $2 AND ${POST_VISIBLE_TO_VIEWER}`, [viewerId, postId]);

    if (rows.length === 0) {
        throw ApiError.notFound("POST_NOT_FOUND", "Post not found");
    }

    return mapPost(rows[0], viewerId);
}

/**
 * Creates a post authored by the authenticated user (never a client-supplied id).
 * Without a category the column default ("General") applies.
 *
 * The text is moderated BEFORE the row is written, outside any transaction
 * (no database connection is held during the API call). The post is then
 * inserted with its final status and the check is stored in
 * moderation_results, in one transaction: clean -> published, flagged or
 * moderation failure -> pending_review. Never published unchecked.
 * Returns { post, moderation }. Invalidates the author's dashboard.
 *
 * `guard(client)`, here and in updatePost, deletePost and createTopLevelComment,
 * is an optional extra check run INSIDE the write transaction; if it throws,
 * nothing is written. Agent requests use it to re-check their connection.
 */
async function createPost(user, { title, body, category, visibility, mentions: requested, gptConsent }, { guard } = {}) {
    if (category !== undefined) await assertCategoryExists(category);

    const selected = await mentions.prepareMentions(user.id, {
        text: body, mentions: requested, isPrivate: visibility === "private", gptConsent: gptConsent === true
    });

    const check = await moderation.checkText(moderation.postText(title, body));
    const { status, reason } = moderation.resolveStatus(check, false);

    const row = await withUser(user.id, async (client) => {
        if (guard) await guard(client);
        const { rows } = await client.query(
            `INSERT INTO posts (user_id, title, body, category, moderation_status, moderation_reason, visibility, gpt_consent)
             VALUES ($1, $2, $3, COALESCE($4, 'General'), $5, $6, COALESCE($7, 'public'), $8)
             RETURNING id, title, body, category, visibility, gpt_consent AS "gptConsent", created_at AS "createdAt",
                       moderation_status AS "moderationStatus", moderation_reason AS "moderationReason"`,
            [user.id, title, body, category ?? null, status, reason, visibility ?? null, gptConsent === true]
        );
        await moderation.recordCheck(client, "post", rows[0].id, check);
        await mentions.replaceMentions(client, "post", rows[0].id, selected.mentionIds, 1);
        // Flagged posts wait for an admin; the job is queued on approval.
        rows[0].jobId = status === "published" ? await mentions.enqueueIfDue(client, "post", rows[0].id) : null;
        return rows[0];
    });

    if (row.jobId) mentions.jobsQueued();
    await invalidateDashboard(user.id);

    const post = {
        id: row.id,
        title: row.title,
        body: row.body,
        category: row.category,
        createdAt: row.createdAt,
        author: { id: user.id, name: user.name, createdAt: user.createdAt, avatarUrl: user.avatarUrl },
        commentCount: 0,
        likeCount: 0,
        likedByMe: false,
        shareCount: 0,
        mentions: selected.mentions,
        visibility: row.visibility,
        gptConsent: row.gptConsent,
        // A new post has no summary yet (same author-only fields as mapPost).
        summary: null,
        summaryStatus: "none",
        summaryOutdated: false,
        summaryGeneratedAt: null,
        moderationStatus: row.moderationStatus,
        moderationReason: row.moderationReason
    };

    return { post, moderation: moderation.describeCheck(check, row.moderationStatus, "post", recheckPath(row.id)) };
}

/**
 * Checks ownership and returns the post's current text and status.
 * 404 if missing; 403 if owned by someone else, except that another user's
 * UNPUBLISHED post answers 404, so its existence is not revealed.
 * With `lock`, the row is locked FOR UPDATE for the rest of the transaction.
 */
const OWN_POST_SQL = "SELECT user_id, title, body, moderation_status, moderation_reason, visibility, gpt_consent FROM posts WHERE id = $1";
const OWN_POST_LOCKED_SQL = "SELECT user_id, title, body, moderation_status, moderation_reason, visibility, gpt_consent FROM posts WHERE id = $1 FOR UPDATE";

async function loadOwnPost(db, postId, userId, action, { lock = false } = {}) {
    const { rows } = await db.query(lock ? OWN_POST_LOCKED_SQL : OWN_POST_SQL, [postId]);

    if (rows.length === 0 || (rows[0].user_id !== userId && rows[0].moderation_status !== "published")) {
        throw ApiError.notFound("POST_NOT_FOUND", "Post not found");
    }

    if (rows[0].user_id !== userId) {
        throw ApiError.forbidden(`You can only ${action} your own posts`);
    }

    return rows[0];
}

/** True when title or body differ by more than whitespace. */
function textChanged(current, title, body) {
    return moderation.normalizeText(current.title) !== moderation.normalizeText(title) ||
        moderation.normalizeText(current.body) !== moderation.normalizeText(body);
}

// Thrown inside the transaction when the post's text changed after the
// moderation decision was made; the edit is then retried from the start.
class StaleEdit extends Error {}
const EDIT_ATTEMPTS = 2;

/**
 * Full replacement of title and body, owner only. The category and the
 * visibility change only when sent; neither re-runs moderation.
 *
 * A meaningful text edit (anything beyond whitespace) is moderated again,
 * including edits of published posts: the new text is checked BEFORE it is
 * written and is stored with the resulting status in the same UPDATE, so
 * edited text is never 'published' unchecked. A whitespace-only, no-op or
 * category-only edit keeps the current status and is not re-checked.
 * An item an admin rejected never becomes published through an edit alone
 * (see moderationService.adminReviewRequired).
 *
 * If the text changes between the check and the write (a concurrent edit),
 * the edit starts over once, then fails with 409 EDIT_CONFLICT.
 * All writes go through withUser, so the audit trail records the author.
 * Returns { post, moderation }. Invalidates the owner's dashboard.
 */
async function updatePost(userId, postId, { title, body, category, visibility, mentions: requested, gptConsent }, { guard } = {}) {
    if (category !== undefined) await assertCategoryExists(category);

    for (let attempt = 1; attempt <= EDIT_ATTEMPTS; attempt += 1) {
        const current = await loadOwnPost(pool, postId, userId, "edit");
        const selected = await mentions.prepareMentions(userId, {
            text: body,
            mentions: requested,
            isPrivate: (visibility ?? current.visibility) === "private",
            gptConsent: gptConsent ?? current.gpt_consent,
            alreadyMentioned: await mentions.mentionsGpt(pool, "post", postId)
        });
        const check = textChanged(current, title, body) ? await moderation.checkText(moderation.postText(title, body)) : null;

        try {
            const result = await withUser(userId, async (client) => {
                const locked = await loadOwnPost(client, postId, userId, "edit", { lock: true });
                if (guard) await guard(client);
                const changed = textChanged(locked, title, body);

                if (changed && !check) throw new StaleEdit();

                let { moderation_status: status, moderation_reason: reason } = locked;
                if (changed) {
                    const needsAdmin = await moderation.adminReviewRequired(client, "post", postId, locked.moderation_status);
                    ({ status, reason } = moderation.resolveStatus(check, needsAdmin));
                }

                // content_version counts meaningful text edits (Assignment 6).
                const { rows: [saved] } = await client.query(
                    `UPDATE posts SET title = $1, body = $2, category = COALESCE($3, category),
                                      moderation_status = $4, moderation_reason = $5,
                                      visibility = COALESCE($7, visibility),
                                      gpt_consent = COALESCE($8, gpt_consent),
                                      content_version = content_version + $9
                     WHERE id = $6
                     RETURNING content_version AS version`,
                    [title, body, category ?? null, status, reason, postId, visibility ?? null, gptConsent ?? null, changed ? 1 : 0]
                );
                if (changed) await moderation.recordCheck(client, "post", postId, check);
                await mentions.replaceMentions(client, "post", postId, selected.mentionIds, saved.version);
                const jobId = status === "published" ? await mentions.enqueueIfDue(client, "post", postId) : null;

                return {
                    post: await getPost(userId, postId, client),
                    moderation: moderation.describeCheck(changed ? check : null, status, "post", recheckPath(postId)),
                    jobId
                };
            });

            if (result.jobId) mentions.jobsQueued();
            await invalidateDashboard(userId);
            return { post: result.post, moderation: result.moderation };
        } catch (err) {
            if (!(err instanceof StaleEdit)) throw err;
        }
    }

    throw ApiError.conflict("EDIT_CONFLICT", "The post was changed by another request while saving. Please try again.");
}

/**
 * Repeats automated moderation of the author's own post after a failed check
 * (POST /api/posts/:id/moderation/recheck).
 * - 409 MODERATION_NOT_PENDING unless the post is pending_review.
 * - 409 MODERATION_NOT_RETRYABLE when its latest check succeeded (it was
 *   flagged: only an admin can publish it now).
 * - 503 MODERATION_UNAVAILABLE if the check fails again; the failure is
 *   recorded and the post stays pending_review.
 * Returns { post, moderation }.
 */
async function recheckPost(userId, postId) {
    const current = await loadOwnPost(pool, postId, userId, "re-check");
    await assertRecheckAllowed(current.moderation_status, await moderation.latestCheck(pool, "post", postId));

    const check = await moderation.checkText(moderation.postText(current.title, current.body));

    const result = await withUser(userId, async (client) => {
        const locked = await loadOwnPost(client, postId, userId, "re-check", { lock: true });

        if (textChanged(locked, current.title, current.body) || locked.moderation_status !== current.moderation_status) {
            throw ApiError.conflict("EDIT_CONFLICT", "The post changed while it was being checked. Please try again.");
        }

        await moderation.recordCheck(client, "post", postId, check);
        if (check.outcome === "error") return null;   // stays pending_review; reported below

        const needsAdmin = await moderation.adminReviewRequired(client, "post", postId, locked.moderation_status);
        const { status, reason } = moderation.resolveStatus(check, needsAdmin);
        await client.query("UPDATE posts SET moderation_status = $1, moderation_reason = $2 WHERE id = $3", [status, reason, postId]);
        const jobId = status === "published" ? await mentions.enqueueIfDue(client, "post", postId) : null;

        return {
            post: await getPost(userId, postId, client),
            moderation: moderation.describeCheck(check, status, "post", recheckPath(postId)),
            jobId
        };
    });

    if (!result) throw moderationUnavailable("post");

    if (result.jobId) mentions.jobsQueued();
    await invalidateDashboard(userId);
    return { post: result.post, moderation: result.moderation };
}

/** Shared by post and comment re-checks. */
async function assertRecheckAllowed(status, latest) {
    if (status !== "pending_review") {
        throw ApiError.conflict("MODERATION_NOT_PENDING", "Only content that is pending review can be checked again");
    }
    if (latest && !latest.failed) {
        throw ApiError.conflict(
            "MODERATION_NOT_RETRYABLE",
            "This content was already checked and is waiting for an admin to review it"
        );
    }
}

function moderationUnavailable(noun) {
    return new ApiError(
        503,
        "MODERATION_UNAVAILABLE",
        `Automated moderation is still unavailable. Your ${noun} stays hidden from other users; please try again in a minute.`
    );
}

/**
 * Deletes a post, owner only. Its comments, replies, likes and shares go by
 * ON DELETE CASCADE. Invalidates the owner's dashboard after the commit.
 */
async function deletePost(userId, postId, { guard } = {}) {
    const result = await withTransaction(async (client) => {
        await loadOwnPost(client, postId, userId, "delete", { lock: true });
        if (guard) await guard(client);
        await client.query("DELETE FROM posts WHERE id = $1", [postId]);
        return { id: postId, deleted: true };
    });

    await invalidateDashboard(userId);
    return result;
}

/** 404 POST_NOT_FOUND unless the post exists and the viewer may see it. `db` may be a transaction client. */
async function assertPostVisible(viewerId, postId, db = pool) {
    const { rowCount } = await db.query(
        `SELECT 1 FROM posts p WHERE p.id = $2 AND ${POST_VISIBLE_TO_VIEWER}`,
        [viewerId, postId]
    );

    if (rowCount === 0) {
        throw ApiError.notFound("POST_NOT_FOUND", "Post not found");
    }
}

/**
 * For likes, shares, comments and replies: 404 POST_NOT_FOUND unless the viewer
 * may see the post, 409 POST_NOT_PUBLISHED when it is visible (the viewer's
 * own) but not published. Other users never get the 409.
 */
async function assertPostOpen(viewerId, postId, db = pool) {
    const { rows } = await db.query(
        `SELECT p.moderation_status = 'published' AS published FROM posts p WHERE p.id = $2 AND ${POST_VISIBLE_TO_VIEWER}`,
        [viewerId, postId]
    );

    if (rows.length === 0) {
        throw ApiError.notFound("POST_NOT_FOUND", "Post not found");
    }
    if (!rows[0].published) {
        throw ApiError.conflict("POST_NOT_PUBLISHED", "This post is not published yet, so it cannot be liked, shared or commented on");
    }
}

/** The like state of one post for one user: { postId, likeCount, likedByMe }. */
async function likeState(userId, postId) {
    const { rows } = await pool.query(
        `SELECT count(*)::int AS "likeCount", COALESCE(bool_or(user_id = $2), false) AS "likedByMe"
         FROM post_likes WHERE post_id = $1`,
        [postId, userId]
    );

    return { postId, ...rows[0] };
}

/**
 * Likes a post. Idempotent: liking an already-liked post changes nothing.
 * Any user may like any PUBLISHED post they can see, including their own. A
 * block in either direction with the author makes the post 404; an unpublished
 * own post is 409 POST_NOT_PUBLISHED. The check and the insert are one
 * statement, so a like cannot slip in as a block is made.
 * A new like invalidates the POST OWNER's dashboard (not the liker's); the
 * owner comes from the same statement.
 */
async function likePost(userId, postId) {
    let inserted;

    try {
        inserted = await pool.query(
            `INSERT INTO post_likes (post_id, user_id)
             SELECT p.id, $1 FROM posts p
             WHERE p.id = $2 AND ${POST_OPEN_TO_VIEWER}
             ON CONFLICT (post_id, user_id) DO NOTHING
             RETURNING (SELECT po.user_id FROM posts po WHERE po.id = post_likes.post_id) AS "ownerId"`,
            [userId, postId]
        );
    } catch (err) {
        // fk_post_likes_post: the post was deleted concurrently.
        if (err.code === "23503") throw ApiError.notFound("POST_NOT_FOUND", "Post not found");
        throw err;
    }

    // Nothing inserted: either already liked (fine, nothing changed) or missing/hidden/unpublished.
    if (inserted.rowCount === 0) await assertPostOpen(userId, postId);
    else {
        await invalidateDashboard(inserted.rows[0].ownerId);
        notifications.notifyLike(userId, postId);   // background
    }

    return likeState(userId, postId);
}

/**
 * Removes the caller's like. Idempotent: unliking a post that is not liked
 * changes nothing. 404 if the post is missing or hidden from the caller.
 * A removed like invalidates the POST OWNER's dashboard.
 */
async function unlikePost(userId, postId) {
    await assertPostVisible(userId, postId);
    const deleted = await pool.query(
        `DELETE FROM post_likes pl WHERE pl.post_id = $1 AND pl.user_id = $2
         RETURNING (SELECT po.user_id FROM posts po WHERE po.id = pl.post_id) AS "ownerId"`,
        [postId, userId]
    );
    if (deleted.rowCount > 0) await invalidateDashboard(deleted.rows[0].ownerId);
    return likeState(userId, postId);
}

/**
 * Who may see the post: { recipientCanSee }, or null when the post is
 * missing, hidden from the sender or unpublished. Sender = $1, recipient = $2, post = $3.
 */
async function shareAccess(db, senderId, recipientId, postId) {
    const { rows } = await db.query(
        `SELECT ${POST_OPEN_TO_RECIPIENT} AS "recipientCanSee"
         FROM posts p
         WHERE p.id = $3 AND ${POST_OPEN_TO_VIEWER}`,
        [senderId, recipientId, postId]
    );

    return rows[0] || null;
}

/** 403 SHARE_NOT_ALLOWED if the recipient cannot see the post (access must be non-null). */
function assertShareable(access) {
    if (!access.recipientCanSee) {
        throw ApiError.forbidden("This post can't be shared with this user", "SHARE_NOT_ALLOWED");
    }
}

/**
 * Shares a post with another user by sending it to them as a chat message
 * (the chat is found or created). The usual chat rules apply: not with
 * yourself, and not while a block exists in either direction between sender
 * and recipient. In addition, the post must be published and both must be
 * able to see it: no block in either direction between the author and the
 * sender (404) or the recipient (403 SHARE_NOT_ALLOWED); an unpublished own
 * post is 409 POST_NOT_PUBLISHED.
 *
 * The message text is the fixed "Shared a post": the title is NOT copied
 * into the message, because a copy would stay readable in the chat after the
 * post is hidden by moderation. The chat shows the title from the post
 * itself, only while the viewer may see it (chatService).
 *
 * The message and the share row are written in one transaction, and the share
 * insert re-checks visibility, so a share cannot slip in as a block is made.
 */
async function sharePost(sender, postId, recipientId) {
    const access = await shareAccess(pool, sender.id, recipientId, postId);
    if (!access) await assertPostOpen(sender.id, postId);   // throws 404 or 409
    assertShareable(access);

    // Validates the recipient (exists, not yourself, no block) and finds or creates the chat.
    const { chat } = await chatService.findOrCreateChat(sender.id, recipientId);

    const share = await withTransaction(async (client) => {
        const message = await chatService.insertMessage(client, chat.id, sender.id, recipientId, "Shared a post");

        let inserted;
        try {
            inserted = await client.query(
                `INSERT INTO post_shares (post_id, sender_id, recipient_id, message_id)
                 SELECT p.id, $1, $2, $4 FROM posts p
                 WHERE p.id = $3 AND ${POST_OPEN_TO_VIEWER} AND ${POST_OPEN_TO_RECIPIENT}
                 RETURNING id, created_at AS "createdAt"`,
                [sender.id, recipientId, postId, message.id]
            );
        } catch (err) {
            // The post was deleted after the first check; the message rolls back too.
            if (err.code === "23503") throw ApiError.notFound("POST_NOT_FOUND", "Post not found");
            throw err;
        }

        // Deleted, hidden or unpublished since the first check: report why (the message rolls back).
        if (inserted.rowCount === 0) {
            const again = await shareAccess(client, sender.id, recipientId, postId);
            if (!again) await assertPostOpen(sender.id, postId, client);
            if (again) assertShareable(again);
            throw ApiError.notFound("POST_NOT_FOUND", "Post not found");
        }

        return {
            id: inserted.rows[0].id,
            postId,
            recipient: chat.otherParticipant,
            chatId: chat.id,
            messageId: message.id,
            createdAt: inserted.rows[0].createdAt
        };
    });

    notifications.notifyShare(sender.id, postId, recipientId, share.chatId);   // background

    const { rows } = await pool.query("SELECT count(*)::int AS n FROM post_shares WHERE post_id = $1", [postId]);

    return { share, shareCount: rows[0].n };
}

module.exports = {
    listPosts, listCategories, listPostsByUser, getPost, createPost, updatePost, recheckPost, deletePost,
    likePost, unlikePost, sharePost, assertPostVisible, assertPostOpen, assertRecheckAllowed, moderationUnavailable
};
