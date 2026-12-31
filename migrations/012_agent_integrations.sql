-- Nivibox: 012_agent_integrations.sql   (Assignment 10: local ChatGPT / Claude / Antigravity connections)
--
--   integration_pairing_codes     one-time codes created by a signed-in browser
--                                 page for ONE provider and typed into the local
--                                 installer. Only the SHA-256 is stored; a code
--                                 lives a few minutes and is consumed once.
--   integration_connections       the limited credential an agent uses instead of
--                                 the session cookie. Only the token's SHA-256 is
--                                 stored. Bound to the browser session that made
--                                 the code: logging out deletes the session, and
--                                 ON DELETE CASCADE removes the connection.
--   integration_delete_approvals  a pending "delete this post" request. The agent
--                                 can create it, but only the same browser session
--                                 can approve it. It is consumed in the
--                                 transaction that deletes the post.
--
-- users.id, sessions.id and posts.id are INTEGER here, and token hashes are
-- CHAR(64) like sessions.token_hash.
--
-- Run ONCE, after 011. Undo with 012_agent_integrations.down.sql.

BEGIN;

CREATE TABLE integration_pairing_codes (
    id          bigint      GENERATED ALWAYS AS IDENTITY,
    user_id     integer     NOT NULL,
    session_id  integer     NOT NULL,
    provider    text        NOT NULL,
    code_hash   char(64)    NOT NULL,
    expires_at  timestamptz NOT NULL,
    consumed_at timestamptz,
    created_at  timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT pk_integration_pairing_codes PRIMARY KEY (id),
    CONSTRAINT uq_integration_pairing_code_hash UNIQUE (code_hash),
    CONSTRAINT fk_integration_pairing_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
    CONSTRAINT fk_integration_pairing_session FOREIGN KEY (session_id) REFERENCES sessions (id) ON DELETE CASCADE,
    CONSTRAINT chk_integration_pairing_provider CHECK (provider IN ('chatgpt', 'claude', 'antigravity'))
);
CREATE INDEX idx_pairing_codes_active ON integration_pairing_codes (expires_at) WHERE consumed_at IS NULL;
CREATE INDEX idx_pairing_codes_session ON integration_pairing_codes (session_id, provider);

CREATE TABLE integration_connections (
    id           bigint      GENERATED ALWAYS AS IDENTITY,
    user_id      integer     NOT NULL,
    session_id   integer     NOT NULL,
    provider     text        NOT NULL,
    token_hash   char(64)    NOT NULL,
    scopes       text[]      NOT NULL DEFAULT ARRAY['post:read', 'post:write', 'comment:write'],
    expires_at   timestamptz NOT NULL,
    revoked_at   timestamptz,
    last_used_at timestamptz,
    created_at   timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT pk_integration_connections PRIMARY KEY (id),
    CONSTRAINT uq_integration_connection_token UNIQUE (token_hash),
    CONSTRAINT fk_integration_connection_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
    CONSTRAINT fk_integration_connection_session FOREIGN KEY (session_id) REFERENCES sessions (id) ON DELETE CASCADE,
    CONSTRAINT chk_integration_connection_provider CHECK (provider IN ('chatgpt', 'claude', 'antigravity')),
    CONSTRAINT chk_integration_connection_scopes CHECK (
        cardinality(scopes) > 0 AND scopes <@ ARRAY['post:read', 'post:write', 'comment:write'])
);
CREATE INDEX idx_integration_connections_user_provider
    ON integration_connections (user_id, provider, created_at DESC);
CREATE INDEX idx_integration_connections_active_session
    ON integration_connections (session_id, expires_at) WHERE revoked_at IS NULL;

CREATE TABLE integration_delete_approvals (
    id            bigint      GENERATED ALWAYS AS IDENTITY,
    connection_id bigint      NOT NULL,
    session_id    integer     NOT NULL,
    post_id       integer     NOT NULL,
    expires_at    timestamptz NOT NULL,
    approved_at   timestamptz,
    consumed_at   timestamptz,
    created_at    timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT pk_integration_delete_approvals PRIMARY KEY (id),
    CONSTRAINT fk_integration_approval_connection FOREIGN KEY (connection_id)
        REFERENCES integration_connections (id) ON DELETE CASCADE,
    CONSTRAINT fk_integration_approval_session FOREIGN KEY (session_id) REFERENCES sessions (id) ON DELETE CASCADE,
    CONSTRAINT fk_integration_approval_post FOREIGN KEY (post_id) REFERENCES posts (id) ON DELETE CASCADE,
    CONSTRAINT chk_integration_approval_order CHECK (consumed_at IS NULL OR approved_at IS NOT NULL)
);
CREATE INDEX idx_integration_approvals_connection ON integration_delete_approvals (connection_id, post_id);
CREATE INDEX idx_integration_approvals_session ON integration_delete_approvals (session_id);
CREATE INDEX idx_integration_approvals_post ON integration_delete_approvals (post_id);

COMMIT;
