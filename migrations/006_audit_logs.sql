

BEGIN;

CREATE TABLE IF NOT EXISTS audit_logs (
    id          bigint      GENERATED ALWAYS AS IDENTITY,
    table_name  text        NOT NULL,
    record_id   text        NOT NULL,
    old_value   jsonb       NOT NULL,
    new_value   jsonb       NOT NULL,
    changed_by  integer     NULL,
    changed_on  timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT pk_audit_logs PRIMARY KEY (id),
    CONSTRAINT fk_audit_logs_changed_by FOREIGN KEY (changed_by) REFERENCES users (id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_record ON audit_logs (table_name, record_id, changed_on DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_changed_by ON audit_logs (changed_by);

-- Generic AFTER UPDATE FOR EACH ROW trigger function.
CREATE FUNCTION audit_row_update()
RETURNS trigger
LANGUAGE plpgsql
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
DECLARE
    t text;
BEGIN
    FOREACH t IN ARRAY ARRAY[
        'users', 'posts', 'comments', 'chats', 'messages', 'post_categories',
        'post_likes', 'post_shares', 'blocked_users', 'user_profile_photos'
    ] LOOP
        EXECUTE format(
            'CREATE OR REPLACE TRIGGER trg_audit_%1$s_update
                 AFTER UPDATE ON %1$I
                 FOR EACH ROW
                 WHEN (OLD IS DISTINCT FROM NEW)
                 EXECUTE FUNCTION audit_row_update()',
            t
        );
    END LOOP;
END;
$$;

COMMIT;
