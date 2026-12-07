-- Nivibox: 010_gpt_mentions.down.sql
-- Undoes 010_gpt_mentions.sql. DATA LOSS: every GPT job, mention and GPT
-- reply is removed, and the GPT account is deleted.

BEGIN;

DROP TABLE ai_mention_jobs;
DROP TABLE comment_mentions;
DROP TABLE post_mentions;

DELETE FROM users WHERE account_type = 'ai';   -- cascades to GPT's comments

ALTER TABLE comments
    DROP CONSTRAINT chk_comments_content_version,
    DROP COLUMN content_version;

ALTER TABLE posts
    DROP CONSTRAINT chk_posts_content_version,
    DROP COLUMN gpt_consent,
    DROP COLUMN content_version;

DROP TRIGGER sessions_for_humans_only ON sessions;
DROP FUNCTION reject_ai_sessions();
DROP INDEX one_ai_account;

ALTER TABLE users
    DROP CONSTRAINT chk_ai_users_are_not_admins,
    DROP CONSTRAINT chk_ai_users_have_no_password,
    DROP CONSTRAINT chk_users_account_type,
    DROP COLUMN account_type;

COMMIT;
