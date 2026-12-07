-- Nivibox: 009_email_notifications.down.sql
-- Undoes 009_email_notifications.sql. Every user's email preference is lost.

BEGIN;

ALTER TABLE users
    DROP COLUMN email_notifications;

COMMIT;
