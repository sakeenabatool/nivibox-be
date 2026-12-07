-- Nivibox: 008_post_visibility.sql
-- Adds public/private posts.
--
--   public   everyone who is not blocked sees it once it is published
--   private  only its author sees it (feed, profile, post page, counts,
--            chat links); nobody else can like, comment on or share it.
--            Admins see private content only inside the moderation review
--            queue, marked as private.
--
-- Run ONCE, after 007. Undo with 008_post_visibility.down.sql.
-- Existing posts become 'public' through the column default (no UPDATE, so
-- no audit rows). Changing a post's visibility is an UPDATE and is audited
-- with the actor like any other edit.

BEGIN;

ALTER TABLE posts
    ADD COLUMN visibility text NOT NULL DEFAULT 'public',
    ADD CONSTRAINT chk_posts_visibility CHECK (visibility IN ('public', 'private'));

COMMIT;
