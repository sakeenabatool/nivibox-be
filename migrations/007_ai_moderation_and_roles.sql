-- Nivibox: 007_ai_moderation_and_roles.sql
-- Assignment 5 foundation: user roles, moderation status on posts and
-- comments, moderation results and admin decisions, and editable AI post
-- summaries with stale tracking.
--
-- Run ONCE, after 001-006. Undo with 007_ai_moderation_and_roles.down.sql.
-- Wrapped in a transaction: if any statement fails, nothing is changed.
--
-- Existing rows are NOT rewritten with UPDATE: every new column is added with
-- a default, which PostgreSQL applies to existing rows without firing the
-- audit trigger. So existing users become 'user' and existing posts and
-- comments become 'published' without creating thousands of audit rows.

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. Roles
-- ---------------------------------------------------------------------------
-- Registration never sets this column, so new accounts always get 'user'.
-- The only way to get 'admin' is the CLI (npm run seed:admin) or SQL.
ALTER TABLE users
    ADD COLUMN role text NOT NULL DEFAULT 'user',
    ADD CONSTRAINT chk_users_role CHECK (role IN ('user', 'admin'));

-- ---------------------------------------------------------------------------
-- 2. Moderation status on posts and comments
-- ---------------------------------------------------------------------------
-- Added with DEFAULT 'published' so every EXISTING row is published, then the
-- default is switched so every NEW row starts in 'pending_review'.
-- reviewed_by: the admin who made the last decision. It becomes NULL if that
-- admin's account is deleted; reviewed_at is kept as the evidence of a review.
ALTER TABLE posts
    ADD COLUMN moderation_status text NOT NULL DEFAULT 'published',
    ADD COLUMN moderation_reason text,
    ADD COLUMN reviewed_by       integer,
    ADD COLUMN reviewed_at       timestamptz,
    ADD CONSTRAINT chk_posts_moderation_status
        CHECK (moderation_status IN ('published', 'pending_review', 'rejected')),
    ADD CONSTRAINT chk_posts_moderation_reason_length
        CHECK (moderation_reason IS NULL OR char_length(moderation_reason) <= 1000),
    ADD CONSTRAINT chk_posts_reviewed_pair
        CHECK (reviewed_by IS NULL OR reviewed_at IS NOT NULL),
    ADD CONSTRAINT fk_posts_reviewed_by FOREIGN KEY (reviewed_by) REFERENCES users (id) ON DELETE SET NULL;

ALTER TABLE posts ALTER COLUMN moderation_status SET DEFAULT 'pending_review';

ALTER TABLE comments
    ADD COLUMN moderation_status text NOT NULL DEFAULT 'published',
    ADD COLUMN moderation_reason text,
    ADD COLUMN reviewed_by       integer,
    ADD COLUMN reviewed_at       timestamptz,
    ADD CONSTRAINT chk_comments_moderation_status
        CHECK (moderation_status IN ('published', 'pending_review', 'rejected')),
    ADD CONSTRAINT chk_comments_moderation_reason_length
        CHECK (moderation_reason IS NULL OR char_length(moderation_reason) <= 1000),
    ADD CONSTRAINT chk_comments_reviewed_pair
        CHECK (reviewed_by IS NULL OR reviewed_at IS NOT NULL),
    ADD CONSTRAINT fk_comments_reviewed_by FOREIGN KEY (reviewed_by) REFERENCES users (id) ON DELETE SET NULL;

ALTER TABLE comments ALTER COLUMN moderation_status SET DEFAULT 'pending_review';

-- Admin review queue: "items in status X, oldest/newest first".
CREATE INDEX idx_posts_moderation_queue    ON posts    (moderation_status, created_at);
CREATE INDEX idx_comments_moderation_queue ON comments (moderation_status, created_at);

-- FK lookups and ON DELETE SET NULL when an admin account is deleted.
CREATE INDEX idx_posts_reviewed_by    ON posts    (reviewed_by) WHERE reviewed_by IS NOT NULL;
CREATE INDEX idx_comments_reviewed_by ON comments (reviewed_by) WHERE reviewed_by IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 3. Automated moderation results (one row per OpenAI moderation call)
-- ---------------------------------------------------------------------------
-- Only the classifier's output is stored: no content text, no request
-- headers, no API key. Either a result (flagged + categories + scores) or an
-- error is recorded, never both. content_id has no FK because it points to
-- posts OR comments; results stay as moderation history after a delete.
CREATE TABLE moderation_results (
    id           bigint      GENERATED ALWAYS AS IDENTITY,
    content_type text        NOT NULL,
    content_id   integer     NOT NULL,
    flagged      boolean,
    categories   jsonb,
    scores       jsonb,
    model        text,
    error        text,
    created_at   timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT pk_moderation_results PRIMARY KEY (id),
    CONSTRAINT chk_moderation_results_content_type CHECK (content_type IN ('post', 'comment')),
    CONSTRAINT chk_moderation_results_content_id CHECK (content_id > 0),
    CONSTRAINT chk_moderation_results_outcome CHECK (
        (error IS NULL AND flagged IS NOT NULL
             AND jsonb_typeof(categories) = 'object' AND jsonb_typeof(scores) = 'object')
        OR
        (error IS NOT NULL AND flagged IS NULL AND categories IS NULL AND scores IS NULL)
    ),
    CONSTRAINT chk_moderation_results_model_length CHECK (model IS NULL OR char_length(model) <= 100),
    -- A short, sanitised message only. Last line of defence against a
    -- provider error that echoes a credential back.
    CONSTRAINT chk_moderation_results_error_safe CHECK (
        error IS NULL OR (
            char_length(error) BETWEEN 1 AND 500
            AND error !~ 'sk-[A-Za-z0-9_-]{16,}'
            AND error !~* 'bearer\s+[A-Za-z0-9._~+/=-]{16,}'
        )
    )
);

CREATE INDEX idx_moderation_results_content ON moderation_results (content_type, content_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- 4. Admin decisions (one row per decision, kept as history)
-- ---------------------------------------------------------------------------
-- The current state lives on posts/comments (moderation_status, reason,
-- reviewed_by, reviewed_at); this table keeps every decision ever made.
CREATE TABLE moderation_decisions (
    id           bigint      GENERATED ALWAYS AS IDENTITY,
    content_type text        NOT NULL,
    content_id   integer     NOT NULL,
    decision     text        NOT NULL,
    reason       text,
    reviewed_by  integer,
    reviewed_at  timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT pk_moderation_decisions PRIMARY KEY (id),
    CONSTRAINT chk_moderation_decisions_content_type CHECK (content_type IN ('post', 'comment')),
    CONSTRAINT chk_moderation_decisions_content_id CHECK (content_id > 0),
    CONSTRAINT chk_moderation_decisions_decision CHECK (decision IN ('approved', 'rejected')),
    -- A rejection must say why; any reason is at most 1000 characters.
    CONSTRAINT chk_moderation_decisions_reason CHECK (
        (reason IS NULL OR char_length(reason) <= 1000)
        AND (decision <> 'rejected' OR char_length(btrim(coalesce(reason, ''))) > 0)
    ),
    CONSTRAINT fk_moderation_decisions_reviewed_by FOREIGN KEY (reviewed_by) REFERENCES users (id) ON DELETE SET NULL
);

CREATE INDEX idx_moderation_decisions_content ON moderation_decisions (content_type, content_id, reviewed_at DESC);
CREATE INDEX idx_moderation_decisions_reviewed_by ON moderation_decisions (reviewed_by) WHERE reviewed_by IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 5. Editable AI summaries with stale tracking
-- ---------------------------------------------------------------------------
-- The hash of a post's content: SHA-256 (hex) of the JSON array [title, body].
-- The JSON encoding keeps the two fields apart, so ("ab", "c") and ("a", "bc")
-- hash differently. The backend calls this function instead of hashing in
-- JavaScript, so there is only one definition.
CREATE FUNCTION post_content_hash(p_title text, p_body text)
RETURNS text
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = pg_catalog
AS $$
    SELECT encode(sha256(convert_to(jsonb_build_array(p_title, p_body)::text, 'UTF8')), 'hex')
$$;

-- summary_status:
--   'none'        no summary
--   'draft_saved' a summary is saved and matches the current title + body
--   'outdated'    a summary is saved but the title or body changed since
-- summary_source_hash = post_content_hash(title, body) of the content the
-- summary describes. summary_generated_at = when the AI last generated it.
ALTER TABLE posts
    ADD COLUMN summary              text,
    ADD COLUMN summary_status       text NOT NULL DEFAULT 'none',
    ADD COLUMN summary_generated_at timestamptz,
    ADD COLUMN summary_source_hash  char(64),
    ADD CONSTRAINT chk_posts_summary_status
        CHECK (summary_status IN ('none', 'draft_saved', 'outdated')),
    ADD CONSTRAINT chk_posts_summary_length
        CHECK (summary IS NULL OR char_length(btrim(summary)) BETWEEN 1 AND 2000),
    ADD CONSTRAINT chk_posts_summary_consistent CHECK (
        (summary IS NULL AND summary_status = 'none' AND summary_source_hash IS NULL AND summary_generated_at IS NULL)
        OR
        (summary IS NOT NULL AND summary_status <> 'none' AND summary_source_hash IS NOT NULL)
    ),
    ADD CONSTRAINT chk_posts_summary_source_hash
        CHECK (summary_source_hash IS NULL OR summary_source_hash ~ '^[0-9a-f]{64}$');

-- summary_status is derived, never trusted from the application: whenever a
-- post is inserted or updated, it is recomputed from the hash. Editing the
-- title or body marks a summary 'outdated'; reverting the edit makes it
-- 'draft_saved' again. Runs BEFORE the row is written, so the AFTER audit
-- trigger records the status change in the same audit entry as the edit.
CREATE FUNCTION posts_derive_summary_status()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
    IF NEW.summary IS NULL THEN
        NEW.summary_status := 'none';
    ELSIF NEW.summary_source_hash IS NOT DISTINCT FROM post_content_hash(NEW.title, NEW.body) THEN
        NEW.summary_status := 'draft_saved';
    ELSE
        NEW.summary_status := 'outdated';
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_posts_derive_summary_status
    BEFORE INSERT OR UPDATE ON posts
    FOR EACH ROW
    EXECUTE FUNCTION posts_derive_summary_status();

-- ---------------------------------------------------------------------------
-- 6. Audit trail
-- ---------------------------------------------------------------------------
-- audit_row_update() (006) diffs to_jsonb(OLD) and to_jsonb(NEW), so the new
-- columns on users, posts and comments are audited automatically, with the
-- actor from withUser(). It is replaced here to harden secret handling:
--   - column names are excluded by exact name (as before) AND by pattern
--     (anything containing password, token, secret, api_key/apikey,
--     credential or private_key), so a future column such as
--     "openai_api_key" can never be copied into audit_logs;
--   - string values that look like an API key ("sk-...") or a bearer token
--     are replaced by "[REDACTED]" before the row is written.
-- Everything else (diffing, actor, record_id) is unchanged. It is SECURITY
-- DEFINER as documented in docs/AUDIT_README.md. 006_audit_logs.sql omits
-- that, so a database may have either setting before this migration: it is
-- recorded in the function's comment ('nivibox:pre007:security_definer' or
-- 'nivibox:pre007:security_invoker') and the down script restores exactly it.
DO $$
BEGIN
    EXECUTE format('COMMENT ON FUNCTION audit_row_update() IS %L',
        CASE WHEN (SELECT prosecdef FROM pg_proc WHERE oid = 'audit_row_update()'::regprocedure)
             THEN 'nivibox:pre007:security_definer'
             ELSE 'nivibox:pre007:security_invoker' END);
END
$$;

-- Replaces API-key-looking ("sk-" + 16 or more key characters) and
-- bearer-token-looking substrings in any JSON string with "[REDACTED]".
-- A match must start the string or follow a non-key character; inside JSON
-- text a line break is the escape "\n", so a backslash escape also counts as
-- a start (otherwise "\nsk-..." would hide behind the letter n). The patterns
-- never match a quote or a backslash, so the JSON text stays valid.
CREATE FUNCTION audit_redact_secrets(doc jsonb)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = pg_catalog
AS $$
    SELECT regexp_replace(
               regexp_replace(
                   doc::text,
                   '(^|[^A-Za-z0-9_-]|\\[nrtbf])sk-[A-Za-z0-9_-]{16,}', '\1[REDACTED]', 'g'),
               '(^|[^A-Za-z0-9_-]|\\[nrtbf])[Bb]earer [A-Za-z0-9._~+/=-]{16,}', '\1[REDACTED]', 'g'
           )::jsonb
$$;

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
    secret_key_pattern CONSTANT text := '(password|passwd|token|secret|api_?key|credential|private_?key)';
    old_row    jsonb;
    new_row    jsonb;
    old_diff   jsonb;
    new_diff   jsonb;
    actor_text text  := nullif(btrim(current_setting('app.current_user_id', true)), '');
    actor      integer;
    pk_value   text;
BEGIN
    SELECT jsonb_object_agg(key, value) INTO old_row
    FROM jsonb_each(to_jsonb(OLD))
    WHERE key <> ALL (excluded_keys) AND key !~* secret_key_pattern;

    SELECT jsonb_object_agg(key, value) INTO new_row
    FROM jsonb_each(to_jsonb(NEW))
    WHERE key <> ALL (excluded_keys) AND key !~* secret_key_pattern;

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

    -- Redact credential-looking values inside any string.
    old_diff := audit_redact_secrets(old_diff);
    new_diff := audit_redact_secrets(new_diff);

    -- Actor: a positive int4, otherwise NULL (unset, empty or malformed).
    IF actor_text ~ '^[0-9]{1,10}$' AND actor_text::bigint BETWEEN 1 AND 2147483647 THEN
        actor := actor_text::integer;
    END IF;

    -- record_id: the primary key of the row AFTER the update, as text, read
    -- from the full row (a key column is never filtered out). Composite keys
    -- are joined in key order with ':'.
    SELECT string_agg(to_jsonb(NEW) ->> a.attname, ':' ORDER BY k.ord)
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

-- The two new tables are audited like every other table. Rows are only ever
-- inserted, so in practice an entry appears only when ON DELETE SET NULL
-- clears reviewed_by, or if someone edits a row by hand.
CREATE TRIGGER trg_audit_moderation_results_update
    AFTER UPDATE ON moderation_results
    FOR EACH ROW
    WHEN (OLD IS DISTINCT FROM NEW)
    EXECUTE FUNCTION audit_row_update();

CREATE TRIGGER trg_audit_moderation_decisions_update
    AFTER UPDATE ON moderation_decisions
    FOR EACH ROW
    WHEN (OLD IS DISTINCT FROM NEW)
    EXECUTE FUNCTION audit_row_update();

COMMIT;
