-- Nivibox: 008_post_visibility.down.sql
-- Undoes 008_post_visibility.sql. DATA LOSS: every post becomes public again
-- (the column is dropped). Audit rows that mention visibility are kept.

BEGIN;

ALTER TABLE posts
    DROP CONSTRAINT chk_posts_visibility,
    DROP COLUMN visibility;

COMMIT;
