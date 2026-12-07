-- Nivibox: 007_ai_moderation_and_roles.down.sql
-- Undoes 007_ai_moderation_and_roles.sql and returns the schema to exactly
-- its state after 006 (verified by comparing pg_dump --schema-only output).
--
-- DATA LOSS: drops users.role (every admin becomes an ordinary user again),
-- all moderation status/reason/review columns, all AI summaries, and the
-- moderation_results and moderation_decisions tables. Existing audit_logs
-- rows are kept as history, including entries for the dropped columns.
-- Take a backup first if any of that matters (pg_dump -Fc).
--
-- Wrapped in a transaction: if any statement fails, nothing is changed.
-- Dropping columns does not fire UPDATE triggers, so this creates no audit rows.

BEGIN;

-- 1. Restore the audit function from 006 (verbatim body), then drop the
--    helper it no longer uses. SECURITY DEFINER / INVOKER is set back to what
--    the database had before 007, as 007 recorded it in the function's
--    comment. Without that comment (007 applied before it recorded it), the
--    function stays SECURITY DEFINER, as docs/AUDIT_README.md documents.
CREATE OR REPLACE FUNCTION audit_row_update()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE

    excluded_keys CONSTANT text[] := ARRAY[
        'password', 'password_hash', 'token', 'token_hash', 'refresh_token',
        'access_token', 'reset_token', 'api_key', 'secret', 'updated_at'
    ];
    old_row    jsonb := to_jsonb(OLD) - excluded_keys;
    new_row    jsonb := to_jsonb(NEW) - excluded_keys;
    old_diff   jsonb;
    new_diff   jsonb;
    actor_text text  := nullif(btrim(current_setting('app.current_user_id', true)), '');
    actor      integer;
    pk_value   text;
BEGIN
    -- Key-by-key diff: only columns whose value IS DISTINCT FROM the old one.
    SELECT jsonb_object_agg(n.key, o.value), jsonb_object_agg(n.key, n.value)
    INTO old_diff, new_diff
    FROM jsonb_each(new_row) AS n
    JOIN jsonb_each(old_row) AS o USING (key)
    WHERE n.value IS DISTINCT FROM o.value;

    -- No-op update, or only secret/ignored columns changed: record nothing.
    IF new_diff IS NULL THEN
        RETURN NULL;
    END IF;

    -- Actor: a positive int4, otherwise NULL (unset, empty or malformed).
    IF actor_text ~ '^[0-9]{1,10}$' AND actor_text::bigint BETWEEN 1 AND 2147483647 THEN
        actor := actor_text::integer;
    END IF;

    -- record_id: the primary key of the row AFTER the update, as text.
    -- Composite keys are joined in key order with ':' (post_likes "12:7" =
    -- post_id 12, user_id 7). Read from the catalog, so every table works.
    SELECT string_agg(new_row ->> a.attname, ':' ORDER BY k.ord)
    INTO pk_value
    FROM pg_index i
    CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord)
    JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
    WHERE i.indrelid = TG_RELID AND i.indisprimary;

    IF pk_value IS NULL THEN
        RAISE EXCEPTION 'audit_row_update: table %.% has no primary key', TG_TABLE_SCHEMA, TG_TABLE_NAME;
    END IF;

    INSERT INTO audit_logs (table_name, record_id, old_value, new_value, changed_by)
    VALUES (TG_TABLE_NAME, pk_value, old_diff, new_diff, actor);

    RETURN NULL; -- AFTER trigger: the return value is ignored
END;
$$;

DO $$
BEGIN
    IF obj_description('audit_row_update()'::regprocedure, 'pg_proc') = 'nivibox:pre007:security_invoker' THEN
        ALTER FUNCTION audit_row_update() SECURITY INVOKER;
    ELSE
        ALTER FUNCTION audit_row_update() SECURITY DEFINER;
    END IF;
END
$$;
COMMENT ON FUNCTION audit_row_update() IS NULL;

DROP FUNCTION audit_redact_secrets(jsonb);

-- 2. Moderation history tables (their audit triggers and indexes go with them).
DROP TABLE moderation_decisions;
DROP TABLE moderation_results;

-- 3. Summaries: trigger and functions first, then the columns and their constraints.
DROP TRIGGER trg_posts_derive_summary_status ON posts;
DROP FUNCTION posts_derive_summary_status();

ALTER TABLE posts
    DROP CONSTRAINT chk_posts_summary_source_hash,
    DROP CONSTRAINT chk_posts_summary_consistent,
    DROP CONSTRAINT chk_posts_summary_length,
    DROP CONSTRAINT chk_posts_summary_status,
    DROP COLUMN summary_source_hash,
    DROP COLUMN summary_generated_at,
    DROP COLUMN summary_status,
    DROP COLUMN summary;

DROP FUNCTION post_content_hash(text, text);

-- 4. Moderation columns on posts and comments (indexes are dropped explicitly
--    for clarity; DROP COLUMN would remove them as well).
DROP INDEX idx_comments_reviewed_by;
DROP INDEX idx_posts_reviewed_by;
DROP INDEX idx_comments_moderation_queue;
DROP INDEX idx_posts_moderation_queue;

ALTER TABLE comments
    DROP CONSTRAINT fk_comments_reviewed_by,
    DROP CONSTRAINT chk_comments_reviewed_pair,
    DROP CONSTRAINT chk_comments_moderation_reason_length,
    DROP CONSTRAINT chk_comments_moderation_status,
    DROP COLUMN reviewed_at,
    DROP COLUMN reviewed_by,
    DROP COLUMN moderation_reason,
    DROP COLUMN moderation_status;

ALTER TABLE posts
    DROP CONSTRAINT fk_posts_reviewed_by,
    DROP CONSTRAINT chk_posts_reviewed_pair,
    DROP CONSTRAINT chk_posts_moderation_reason_length,
    DROP CONSTRAINT chk_posts_moderation_status,
    DROP COLUMN reviewed_at,
    DROP COLUMN reviewed_by,
    DROP COLUMN moderation_reason,
    DROP COLUMN moderation_status;

-- 5. Roles.
ALTER TABLE users
    DROP CONSTRAINT chk_users_role,
    DROP COLUMN role;

COMMIT;
