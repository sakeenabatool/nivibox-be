-- Nivibox: 009_email_notifications.sql
-- Adds the per-user opt-out for notification emails (sent through Brevo).
--
--   email_notifications  true (default): the user is emailed about new
--                        comments, replies, likes, chat messages and shares.
--                        false: no notification emails at all.
--
-- Run ONCE, after 008. Undo with 009_email_notifications.down.sql.
-- Existing users get true through the column default (no UPDATE, so no
-- audit rows). Changing the setting is an UPDATE and is audited with the actor.

BEGIN;

ALTER TABLE users
    ADD COLUMN email_notifications boolean NOT NULL DEFAULT true;

COMMIT;
