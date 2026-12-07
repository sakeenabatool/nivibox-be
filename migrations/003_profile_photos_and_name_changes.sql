-- Nivibox: 003_profile_photos_and_name_changes.sql
-- Adds profile photos and the name-change cooldown.
--
-- Run ONCE, after 001 and 002, on a fresh database OR on the existing
-- development database: it only CREATES two new tables and one index; no
-- existing table, column or row is changed. Wrapped in a transaction: if any
-- statement fails, nothing is created.

BEGIN;

-- One profile photo per user (the primary key is the user). Only the file's
-- reference and metadata are stored here; the image itself is a file on disk
-- (backend/uploads/avatars/<storage_key>, see README.md).
-- Replacing a photo updates this row in place and the old file is deleted.
CREATE TABLE user_profile_photos (
    user_id     integer      NOT NULL,
    storage_key varchar(64)  NOT NULL,
    mime_type   varchar(20)  NOT NULL,
    size_bytes  integer      NOT NULL,
    uploaded_at timestamptz  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT pk_user_profile_photos PRIMARY KEY (user_id),
    CONSTRAINT uq_user_profile_photos_storage_key UNIQUE (storage_key),
    -- Server-generated names only: a UUID plus a whitelisted extension. This
    -- also rules out path separators and "..", so a key can never point
    -- outside the upload folder.
    CONSTRAINT chk_profile_photo_storage_key
        CHECK (storage_key ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp)$'),
    CONSTRAINT chk_profile_photo_mime_type
        CHECK (mime_type IN ('image/jpeg', 'image/png', 'image/webp')),
    CONSTRAINT chk_profile_photo_size
        CHECK (size_bytes > 0 AND size_bytes <= 2097152),          -- 2 MB
    CONSTRAINT fk_profile_photos_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);

-- Every successful display-name change. The registration name is NOT a change,
-- so a new account has no rows here. The newest changed_at is the stored
-- timestamp the backend uses to enforce the 144-hour cooldown. Failed or
-- invalid attempts never insert a row, so they cannot restart the cooldown.
CREATE TABLE user_name_changes (
    id         integer      GENERATED ALWAYS AS IDENTITY,
    user_id    integer      NOT NULL,
    old_name   varchar(100) NOT NULL,
    new_name   varchar(100) NOT NULL,
    changed_at timestamptz  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT pk_user_name_changes PRIMARY KEY (id),
    CONSTRAINT chk_name_change_differs CHECK (old_name <> new_name),
    CONSTRAINT fk_name_changes_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);

-- "When did this user last change their name?" (newest first).
CREATE INDEX idx_user_name_changes_user_changed ON user_name_changes (user_id, changed_at DESC);

COMMIT;
