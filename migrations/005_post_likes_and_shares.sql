-- Nivibox: 005_post_likes_and_shares.sql
-- Adds likes and shares on posts.
--
-- Run ONCE, after 001-004. It only CREATES two new tables and their indexes;
-- no existing table, column or row is changed. Wrapped in a transaction: if
-- any statement fails, nothing is created.

BEGIN;

-- One row per (post, user) who likes it. The primary key makes a like
-- idempotent: a user can like a post at most once.
CREATE TABLE post_likes (
    post_id    integer     NOT NULL,
    user_id    integer     NOT NULL,
    created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT pk_post_likes PRIMARY KEY (post_id, user_id),
    CONSTRAINT fk_post_likes_post FOREIGN KEY (post_id) REFERENCES posts (id) ON DELETE CASCADE,
    CONSTRAINT fk_post_likes_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);

-- FK lookups and ON DELETE CASCADE when a user is deleted. The primary key
-- already serves "likes of this post" and "has this user liked this post".
CREATE INDEX idx_post_likes_user ON post_likes (user_id);

-- Every time a post is shared with another user. A share is delivered as a
-- chat message to the recipient; message_id links the share to that message
-- so the chat can show the post. Every share counts, including repeat shares
-- of the same post to the same person.
CREATE TABLE post_shares (
    id           integer     GENERATED ALWAYS AS IDENTITY,
    post_id      integer     NOT NULL,
    sender_id    integer     NOT NULL,
    recipient_id integer     NOT NULL,
    message_id   integer     NOT NULL,
    created_at   timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT pk_post_shares PRIMARY KEY (id),
    CONSTRAINT uq_post_shares_message UNIQUE (message_id),
    CONSTRAINT chk_post_share_not_self CHECK (sender_id <> recipient_id),
    CONSTRAINT fk_post_shares_post FOREIGN KEY (post_id) REFERENCES posts (id) ON DELETE CASCADE,
    CONSTRAINT fk_post_shares_sender FOREIGN KEY (sender_id) REFERENCES users (id) ON DELETE CASCADE,
    CONSTRAINT fk_post_shares_recipient FOREIGN KEY (recipient_id) REFERENCES users (id) ON DELETE CASCADE,
    CONSTRAINT fk_post_shares_message FOREIGN KEY (message_id) REFERENCES messages (id) ON DELETE CASCADE
);

-- shareCount per post, and FK/cascade lookups for the two user columns.
CREATE INDEX idx_post_shares_post ON post_shares (post_id);
CREATE INDEX idx_post_shares_sender ON post_shares (sender_id);
CREATE INDEX idx_post_shares_recipient ON post_shares (recipient_id);

COMMIT;
