/**
 * Who may see posts and comments: ONE place for the SQL conditions, so every
 * read path (feed, profile, post detail, comments, replies, counts, chat
 * links, likes, shares) applies the same rules.
 *
 * A post is VISIBLE to a viewer when
 *   - no block exists in either direction between the viewer and the author, and
 *   - it is 'published' AND 'public', OR the viewer is its author (authors
 *     always see their own private, pending_review and rejected posts).
 * A post is OPEN (can be liked, commented on) only when it is visible AND
 * published, even for its author. A private post is therefore open to its
 * author only, and can never be shared (the recipient could not see it).
 *
 * A comment is VISIBLE when it is 'published' or the viewer wrote it; it is
 * reachable only if its post and every ancestor comment are visible too
 * (checked in commentService).
 *
 * Admins get no extra visibility here; they see unpublished content only
 * through the admin review queue.
 *
 * Every condition is fixed SQL written in code; the viewer is always a bound
 * placeholder ($1 unless stated), never request data.
 */
const { noBlockBetweenSql } = require("./blockService");

/** Post `p` visible to the viewer in $1. */
const POST_VISIBLE_TO_VIEWER =
    `(${noBlockBetweenSql("$1", "p.user_id")}
      AND ((p.moderation_status = 'published' AND p.visibility = 'public') OR p.user_id = $1))`;

/** Post `p` visible to the viewer in $1 AND published: likes, shares, comments, replies. */
const POST_OPEN_TO_VIEWER =
    `(${noBlockBetweenSql("$1", "p.user_id")}
      AND p.moderation_status = 'published' AND (p.visibility = 'public' OR p.user_id = $1))`;

/** Post `p` can be shared with the recipient in $2 (no block with the author, published, public). */
const POST_OPEN_TO_RECIPIENT =
    `(${noBlockBetweenSql("$2", "p.user_id")} AND p.moderation_status = 'published' AND p.visibility = 'public')`;

/** Shared post `sp` (chat messages) visible to the viewer in $4. */
const SHARED_POST_VISIBLE =
    `(${noBlockBetweenSql("$4", "sp.user_id")}
      AND ((sp.moderation_status = 'published' AND sp.visibility = 'public') OR sp.user_id = $4))`;

/** Comment `c` visible to the viewer in $1 (published, or written by the viewer). */
const COMMENT_VISIBLE_TO_VIEWER = "(c.moderation_status = 'published' OR c.user_id = $1)";

/** Reply `r` visible to the viewer in $1 (used for replyCount). */
const REPLY_VISIBLE_TO_VIEWER = "(r.moderation_status = 'published' OR r.user_id = $1)";

module.exports = {
    POST_VISIBLE_TO_VIEWER,
    POST_OPEN_TO_VIEWER,
    POST_OPEN_TO_RECIPIENT,
    SHARED_POST_VISIBLE,
    COMMENT_VISIBLE_TO_VIEWER,
    REPLY_VISIBLE_TO_VIEWER
};
