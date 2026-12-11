-- Nivibox: 010_gpt_mentions.sql   (Assignment 6: mention GPT in posts and comments)
--
--   users.account_type    'human' (default) or 'ai'. AI accounts have no
--                         password (CHECK), can never get a session (trigger),
--                         are never admins (CHECK), and there is exactly one
--                         (unique partial index). The GPT account is seeded below.
--   posts.gpt_consent     the owner's explicit opt-in to send this post (when
--                         private) and its comments to OpenAI. Public posts
--                         need no opt-in.
--   content_version       on posts and comments: starts at 1 and is
--                         incremented by the backend on every meaningful
--                         (non-whitespace) text edit.
--   post_mentions,        the mentions the author SELECTED in the editor:
--   comment_mentions      the server's evidence that GPT was chosen.
--                         added_in_version = the content_version in which the
--                         mention was first added (kept across edits that keep it).
--   ai_mention_jobs       one job per source (post or comment) and version.
--
-- Run ONCE, after 009. Undo with 010_gpt_mentions.down.sql.

BEGIN;

ALTER TABLE users
    ADD COLUMN account_type text NOT NULL DEFAULT 'human',
    ADD CONSTRAINT chk_users_account_type CHECK (account_type IN ('human', 'ai')),
    ADD CONSTRAINT chk_ai_users_have_no_password CHECK (account_type = 'human' OR password_hash IS NULL),
    ADD CONSTRAINT chk_ai_users_are_not_admins CHECK (account_type = 'human' OR role = 'user');

-- Exactly one AI account.
CREATE UNIQUE INDEX one_ai_account ON users (account_type) WHERE account_type = 'ai';

-- AI accounts can never be logged in, whatever the application code does.
CREATE FUNCTION reject_ai_sessions() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF EXISTS (SELECT 1 FROM users WHERE id = NEW.user_id AND account_type = 'ai') THEN
        RAISE EXCEPTION 'AI accounts cannot have sessions' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER sessions_for_humans_only
    BEFORE INSERT OR UPDATE OF user_id ON sessions
    FOR EACH ROW EXECUTE FUNCTION reject_ai_sessions();

ALTER TABLE posts
    ADD COLUMN content_version integer NOT NULL DEFAULT 1,
    ADD COLUMN gpt_consent boolean NOT NULL DEFAULT false,
    ADD CONSTRAINT chk_posts_content_version CHECK (content_version >= 1);

ALTER TABLE comments
    ADD COLUMN content_version integer NOT NULL DEFAULT 1,
    ADD CONSTRAINT chk_comments_content_version CHECK (content_version >= 1);

CREATE TABLE post_mentions (
    post_id           integer     NOT NULL,
    mentioned_user_id integer     NOT NULL,
    added_in_version  integer     NOT NULL DEFAULT 1,
    created_at        timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT pk_post_mentions PRIMARY KEY (post_id, mentioned_user_id),
    CONSTRAINT fk_post_mentions_post FOREIGN KEY (post_id) REFERENCES posts (id) ON DELETE CASCADE,
    CONSTRAINT fk_post_mentions_user FOREIGN KEY (mentioned_user_id) REFERENCES users (id) ON DELETE CASCADE
);
CREATE INDEX idx_post_mentions_user ON post_mentions (mentioned_user_id);

CREATE TABLE comment_mentions (
    comment_id        integer     NOT NULL,
    mentioned_user_id integer     NOT NULL,
    added_in_version  integer     NOT NULL DEFAULT 1,
    created_at        timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT pk_comment_mentions PRIMARY KEY (comment_id, mentioned_user_id),
    CONSTRAINT fk_comment_mentions_comment FOREIGN KEY (comment_id) REFERENCES comments (id) ON DELETE CASCADE,
    CONSTRAINT fk_comment_mentions_user FOREIGN KEY (mentioned_user_id) REFERENCES users (id) ON DELETE CASCADE
);
CREATE INDEX idx_comment_mentions_user ON comment_mentions (mentioned_user_id);

-- Deleting the source deletes its jobs (and GPT's reply, through the comment
-- cascades), so a deleted source can never get an answer.
CREATE TABLE ai_mention_jobs (
    id                  integer     GENERATED ALWAYS AS IDENTITY,
    post_id             integer,
    comment_id          integer,
    source_version      integer     NOT NULL,
    requested_by        integer     NOT NULL,
    status              text        NOT NULL DEFAULT 'queued',
    attempts            integer     NOT NULL DEFAULT 0,
    next_attempt_at     timestamptz NOT NULL DEFAULT now(),
    response_comment_id integer,
    last_error          text,
    created_at          timestamptz NOT NULL DEFAULT now(),
    updated_at          timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT pk_ai_mention_jobs PRIMARY KEY (id),
    CONSTRAINT chk_ai_job_one_source CHECK ((post_id IS NOT NULL) <> (comment_id IS NOT NULL)),
    CONSTRAINT chk_ai_job_status CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
    CONSTRAINT chk_ai_job_attempts CHECK (attempts >= 0),
    CONSTRAINT chk_ai_job_completed_has_reply CHECK (status <> 'completed' OR response_comment_id IS NOT NULL),
    CONSTRAINT fk_ai_jobs_post FOREIGN KEY (post_id) REFERENCES posts (id) ON DELETE CASCADE,
    CONSTRAINT fk_ai_jobs_comment FOREIGN KEY (comment_id) REFERENCES comments (id) ON DELETE CASCADE,
    CONSTRAINT fk_ai_jobs_requested_by FOREIGN KEY (requested_by) REFERENCES users (id) ON DELETE CASCADE,
    CONSTRAINT fk_ai_jobs_response FOREIGN KEY (response_comment_id) REFERENCES comments (id) ON DELETE SET NULL
);

CREATE UNIQUE INDEX one_ai_job_per_post_version
    ON ai_mention_jobs (post_id, source_version) WHERE post_id IS NOT NULL;
CREATE UNIQUE INDEX one_ai_job_per_comment_version
    ON ai_mention_jobs (comment_id, source_version) WHERE comment_id IS NOT NULL;
CREATE INDEX ai_jobs_ready ON ai_mention_jobs (status, next_attempt_at);
CREATE INDEX idx_ai_jobs_requested_by ON ai_mention_jobs (requested_by, created_at);
CREATE INDEX idx_ai_jobs_response ON ai_mention_jobs (response_comment_id);

-- Seed: the one GPT account. No password, so it can never log in; the email
-- uses the reserved .invalid domain so nobody can own or register it.
INSERT INTO users (name, email, password_hash, role, account_type)
SELECT 'GPT', 'gpt@ai.nivibox.invalid', NULL, 'user', 'ai'
WHERE NOT EXISTS (SELECT 1 FROM users WHERE account_type = 'ai');

COMMIT;
