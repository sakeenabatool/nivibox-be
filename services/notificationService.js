/**
 * Email notifications for account and social events, sent through Brevo
 * (services/emailClient.js).
 *
 * Every notify*() call is FIRE-AND-FORGET: it returns immediately, the request
 * that triggered it never waits for Brevo, and any failure (database, Brevo,
 * timeout) is logged with its code only and never reaches the user. When
 * BREVO_API_KEY is not set the calls do nothing at all.
 *
 * Nobody is emailed when:
 *   - they turned email notifications off (users.email_notifications, migration 009),
 *   - they acted on their own content (liking or commenting on their own post),
 *   - a block exists in either direction between them and the actor,
 *   - the content is not visible to them (a comment held for review, a private post).
 * Moderation decisions (notifyPostDecision) go to the post's author whatever
 * blocks exist, since they are about the author's own post; the opt-out still applies.
 * Likes and chat messages are throttled in memory so repeated likes or a
 * burst of messages do not flood an inbox (LIKE_DEDUPE_MS, MESSAGE_THROTTLE_MS).
 *
 * flushNotifications() waits for every email in flight (tests, shutdown).
 */
const pool = require("../config/db");
const { withUser } = require("../utils/transaction");
const { sendEmail, isEmailEnabled } = require("./emailClient");
const templates = require("./emailTemplates");

const LIKE_DEDUPE_MS = 24 * 60 * 60 * 1000;   // one email per (post, liker) per day
const MESSAGE_THROTTLE_MS = 10 * 60 * 1000;   // at most one email per chat and recipient per 10 minutes
const MAX_THROTTLE_ENTRIES = 10000;

const pending = new Set();
const recent = new Map();   // throttle key -> time of the last email

/** Runs `work` in the background; logs failures (code only), never throws. */
function dispatch(label, work) {
    if (!isEmailEnabled()) return;

    const job = Promise.resolve()
        .then(work)
        .catch((err) => {
            const code = (err && err.code) || (err && err.name) || "ERROR";
            const status = err && Number.isInteger(err.status) ? ` (HTTP ${err.status})` : "";
            console.warn(`[email] ${label} failed: ${code}${status}`);
        })
        .finally(() => pending.delete(job));

    pending.add(job);
}

/** Resolves once every email currently in flight has finished (or failed). */
async function flushNotifications() {
    while (pending.size > 0) await Promise.allSettled([...pending]);
}

/** True (and records the time) unless an email with this key went out within `windowMs`. */
function claimThrottle(key, windowMs, now = Date.now()) {
    const last = recent.get(key);
    if (last !== undefined && now - last < windowMs) return false;

    if (recent.size >= MAX_THROTTLE_ENTRIES) {
        for (const [k, t] of recent) if (now - t >= Math.max(LIKE_DEDUPE_MS, MESSAGE_THROTTLE_MS)) recent.delete(k);
        if (recent.size >= MAX_THROTTLE_ENTRIES) recent.clear();
    }
    recent.set(key, now);
    return true;
}

/** Forgets throttle state (tests). */
function resetThrottle() {
    recent.clear();
}

/**
 * The recipient's name/email if they should get an email about something
 * `actorId` did, else null. Also returns the actor's current name.
 */
async function loadRecipient(recipientId, actorId) {
    if (!recipientId || recipientId === actorId) return null;

    const { rows } = await pool.query(
        `SELECT u.name, u.email, u.email_notifications AS "enabled",
                (SELECT a.name FROM users a WHERE a.id = $2) AS "actorName",
                EXISTS (SELECT 1 FROM blocked_users b
                        WHERE (b.blocker_id = $1 AND b.blocked_id = $2)
                           OR (b.blocker_id = $2 AND b.blocked_id = $1)) AS "blocked"
         FROM users u WHERE u.id = $1`,
        [recipientId, actorId]
    );

    const row = rows[0];
    if (!row || !row.enabled || row.blocked || !row.email || !row.actorName) return null;
    return row;
}

async function deliver(recipient, message, tag) {
    await sendEmail({ to: { email: recipient.email, name: recipient.name }, ...message, tags: [tag] });
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

/** Welcome email after registration. `user` is the new account ({ id, name, email }). */
function notifyWelcome(user) {
    dispatch("welcome", async () => {
        await deliver(user, templates.welcome({ name: user.name }), "welcome");
    });
}

/**
 * A new comment or reply. Top-level comments notify the post's author;
 * replies notify the parent comment's author. Only published comments on
 * public, published posts are announced.
 */
function notifyComment(actorId, commentId) {
    dispatch("comment", async () => {
        const { rows } = await pool.query(
            `SELECT c.body, c.post_id AS "postId", c.parent_comment_id AS "parentId",
                    c.moderation_status AS "status",
                    p.title, p.user_id AS "postOwnerId", p.visibility,
                    p.moderation_status AS "postStatus",
                    pc.user_id AS "parentAuthorId"
             FROM comments c
             JOIN posts p ON p.id = c.post_id
             LEFT JOIN comments pc ON pc.id = c.parent_comment_id
             WHERE c.id = $1`,
            [commentId]
        );
        const c = rows[0];
        if (!c || c.status !== "published" || c.postStatus !== "published" || c.visibility !== "public") return;

        const isReply = c.parentId !== null;
        const recipient = await loadRecipient(isReply ? c.parentAuthorId : c.postOwnerId, actorId);
        if (!recipient) return;

        const data = { recipientName: recipient.name, actorName: recipient.actorName, postTitle: c.title, postId: c.postId, body: c.body };
        await deliver(recipient, isReply ? templates.newReply(data) : templates.newComment(data), isReply ? "reply" : "comment");
    });
}

/** A new like on a post: emails the post's author (once per liker and post per day). */
function notifyLike(actorId, postId) {
    dispatch("like", async () => {
        const { rows } = await pool.query(
            "SELECT title, user_id AS \"ownerId\", visibility, moderation_status AS \"status\" FROM posts WHERE id = $1",
            [postId]
        );
        const post = rows[0];
        if (!post || post.status !== "published" || post.visibility !== "public") return;

        const recipient = await loadRecipient(post.ownerId, actorId);
        if (!recipient || !claimThrottle(`like:${postId}:${actorId}`, LIKE_DEDUPE_MS)) return;

        await deliver(recipient, templates.postLiked({
            recipientName: recipient.name, actorName: recipient.actorName, postTitle: post.title, postId
        }), "like");
    });
}

/** A new chat message: emails the other participant (throttled per chat). The text is never emailed. */
function notifyMessage(actorId, chatId, recipientId) {
    dispatch("message", async () => {
        const recipient = await loadRecipient(recipientId, actorId);
        if (!recipient || !claimThrottle(`message:${chatId}:${recipientId}`, MESSAGE_THROTTLE_MS)) return;

        await deliver(recipient, templates.newMessage({ recipientName: recipient.name, actorName: recipient.actorName, chatId }), "message");
    });
}

/** A post shared with someone: emails the recipient. */
function notifyShare(actorId, postId, recipientId, chatId) {
    dispatch("share", async () => {
        const { rows } = await pool.query("SELECT title FROM posts WHERE id = $1", [postId]);
        if (!rows[0]) return;

        const recipient = await loadRecipient(recipientId, actorId);
        if (!recipient) return;

        await deliver(recipient, templates.postShared({
            recipientName: recipient.name, actorName: recipient.actorName, postTitle: rows[0].title, chatId
        }), "share");
    });
}

/**
 * An admin approved or rejected a post held for review: emails the post's
 * author. `decision` is "approved" or "rejected"; `reason` is the admin's
 * reason (required for rejections).
 */
function notifyPostDecision(postId, decision, reason) {
    dispatch(`post ${decision}`, async () => {
        const { rows } = await pool.query(
            `SELECT p.title, u.name, u.email, u.email_notifications AS "enabled"
             FROM posts p JOIN users u ON u.id = p.user_id
             WHERE p.id = $1`,
            [postId]
        );
        const row = rows[0];
        if (!row || !row.enabled || !row.email) return;

        const data = { recipientName: row.name, postTitle: row.title, postId, reason };
        if (decision === "approved") await deliver(row, templates.postApproved(data), "post-approved");
        else if (decision === "rejected") await deliver(row, templates.postRejected(data), "post-rejected");
    });
}

// ---------------------------------------------------------------------------
// Preferences (the caller's own account only)
// ---------------------------------------------------------------------------

/** { emailNotifications } for the user. */
async function getPreferences(userId) {
    const { rows } = await pool.query("SELECT email_notifications AS \"emailNotifications\" FROM users WHERE id = $1", [userId]);
    return { emailNotifications: rows[0] ? rows[0].emailNotifications : false };
}

/** Turns all notification emails on or off for the user (audited like other edits). */
async function setPreferences(userId, { emailNotifications }) {
    return withUser(userId, async (client) => {
        const { rows } = await client.query(
            "UPDATE users SET email_notifications = $2 WHERE id = $1 RETURNING email_notifications AS \"emailNotifications\"",
            [userId, emailNotifications]
        );
        return rows[0];
    });
}

module.exports = {
    notifyWelcome, notifyComment, notifyLike, notifyMessage, notifyShare, notifyPostDecision,
    getPreferences, setPreferences, flushNotifications, resetThrottle,
    LIKE_DEDUPE_MS, MESSAGE_THROTTLE_MS
};
