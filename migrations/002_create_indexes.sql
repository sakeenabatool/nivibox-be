-- Nivibox: 002_create_indexes.sql
-- Secondary indexes. Run after 001_create_tables.sql.
-- Primary keys and UNIQUE constraints already create their own indexes
-- (e.g. users_email_key, uq_chat_participants, pk_blocked_users), so they are
-- not repeated here. DATABASE_DESIGN.md lists the query each index supports.

BEGIN;

-- A user's posts, newest first (profile page: GET /api/users/:id/posts).
CREATE INDEX idx_posts_user_created ON posts (user_id, created_at DESC);

-- Top-level comments of a post in order, and comment counts per post.
CREATE INDEX idx_comments_post_created ON comments (post_id, created_at);

-- Replies of one comment in order (GET /api/comments/:id/replies). Partial:
-- only replies have a parent, so top-level comments are not indexed here.
CREATE INDEX idx_comments_parent_created ON comments (parent_comment_id, created_at)
    WHERE parent_comment_id IS NOT NULL;

-- Foreign-key lookups (and ON DELETE CASCADE when a user is deleted).
CREATE INDEX idx_comments_user ON comments (user_id);
CREATE INDEX idx_sessions_user ON sessions (user_id);
CREATE INDEX idx_messages_sender ON messages (sender_id);

-- "My chats": a user can be either participant.
CREATE INDEX idx_chats_participant_one ON chats (participant_one_id);
CREATE INDEX idx_chats_participant_two ON chats (participant_two_id);

-- Messages of one chat in order, and the latest message per chat.
CREATE INDEX idx_messages_chat_created ON messages (chat_id, created_at);

-- "Has anyone blocked me?" (the primary key already covers blocker_id first).
CREATE INDEX idx_blocked_users_blocked ON blocked_users (blocked_id);

COMMIT;
