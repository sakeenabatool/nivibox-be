-- Nivibox: 001_create_tables.sql
-- Creates every table the application uses, with primary keys, foreign keys,
-- unique constraints and CHECK constraints.
--
-- Run ONCE on a NEW, EMPTY database (see README.md). It is wrapped in a
-- transaction: if any statement fails, nothing is created.
-- Names match the development database exactly, so the backend's error
-- mapping (e.g. users_email_key -> EMAIL_TAKEN) works the same way.

BEGIN;

-- Accounts. password_hash is a bcrypt hash; it is nullable only because the
-- original sample rows were created before authentication existed.
CREATE TABLE users (
    id            integer GENERATED ALWAYS AS IDENTITY,
    name          varchar(100) NOT NULL,
    email         varchar(255) NOT NULL,
    created_at    timestamptz  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    password_hash text,
    CONSTRAINT users_pkey      PRIMARY KEY (id),
    CONSTRAINT users_email_key UNIQUE (email)
);

-- Login sessions. Only the SHA-256 hash of the cookie token is stored.
CREATE TABLE sessions (
    id         integer GENERATED ALWAYS AS IDENTITY,
    user_id    integer     NOT NULL,
    token_hash char(64)    NOT NULL,
    expires_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT sessions_pkey           PRIMARY KEY (id),
    CONSTRAINT sessions_token_hash_key UNIQUE (token_hash),
    CONSTRAINT fk_sessions_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);

CREATE TABLE posts (
    id         integer GENERATED ALWAYS AS IDENTITY,
    user_id    integer      NOT NULL,
    title      varchar(255) NOT NULL,
    body       text         NOT NULL,
    created_at timestamptz  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT posts_pkey    PRIMARY KEY (id),
    CONSTRAINT fk_posts_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);

-- Comments and replies in one table. A reply has parent_comment_id set.
-- uq_comments_id_post + fk_comments_parent_same_post guarantee that a reply
-- belongs to the SAME post as its parent; the database rejects anything else.
CREATE TABLE comments (
    id                integer GENERATED ALWAYS AS IDENTITY,
    post_id           integer     NOT NULL,
    user_id           integer     NOT NULL,
    body              text        NOT NULL,
    created_at        timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    parent_comment_id integer,
    CONSTRAINT comments_pkey       PRIMARY KEY (id),
    CONSTRAINT uq_comments_id_post UNIQUE (id, post_id),
    CONSTRAINT chk_comment_not_own_parent CHECK (parent_comment_id IS NULL OR parent_comment_id <> id),
    CONSTRAINT fk_comments_post FOREIGN KEY (post_id) REFERENCES posts (id) ON DELETE CASCADE,
    CONSTRAINT fk_comments_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
    CONSTRAINT fk_comments_parent_same_post FOREIGN KEY (parent_comment_id, post_id)
        REFERENCES comments (id, post_id) ON DELETE CASCADE
);

-- One-to-one conversations. The pair is stored ordered (smaller id first), so
-- uq_chat_participants makes "one chat per pair of users" a database rule.
CREATE TABLE chats (
    id                 integer GENERATED ALWAYS AS IDENTITY,
    participant_one_id integer     NOT NULL,
    participant_two_id integer     NOT NULL,
    created_at         timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT chats_pkey PRIMARY KEY (id),
    CONSTRAINT uq_chat_participants UNIQUE (participant_one_id, participant_two_id),
    CONSTRAINT chk_chat_different_participants CHECK (participant_one_id < participant_two_id),
    CONSTRAINT fk_chats_participant_one FOREIGN KEY (participant_one_id) REFERENCES users (id) ON DELETE CASCADE,
    CONSTRAINT fk_chats_participant_two FOREIGN KEY (participant_two_id) REFERENCES users (id) ON DELETE CASCADE
);

CREATE TABLE messages (
    id         integer GENERATED ALWAYS AS IDENTITY,
    chat_id    integer     NOT NULL,
    sender_id  integer     NOT NULL,
    body       text        NOT NULL,
    created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT messages_pkey PRIMARY KEY (id),
    CONSTRAINT chk_message_body_not_empty CHECK (length(trim(body)) > 0),
    CONSTRAINT fk_messages_chat   FOREIGN KEY (chat_id)   REFERENCES chats (id) ON DELETE CASCADE,
    CONSTRAINT fk_messages_sender FOREIGN KEY (sender_id) REFERENCES users (id) ON DELETE CASCADE
);

-- Directional blocks: blocker_id has blocked blocked_id. The composite primary
-- key prevents duplicate blocks.
CREATE TABLE blocked_users (
    blocker_id integer     NOT NULL,
    blocked_id integer     NOT NULL,
    created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT pk_blocked_users PRIMARY KEY (blocker_id, blocked_id),
    CONSTRAINT chk_cannot_block_self CHECK (blocker_id <> blocked_id),
    CONSTRAINT fk_blocker FOREIGN KEY (blocker_id) REFERENCES users (id) ON DELETE CASCADE,
    CONSTRAINT fk_blocked FOREIGN KEY (blocked_id) REFERENCES users (id) ON DELETE CASCADE
);

COMMIT;
