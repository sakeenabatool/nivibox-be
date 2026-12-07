BEGIN;

CREATE TABLE post_categories (
    name VARCHAR(30) PRIMARY KEY
);

INSERT INTO post_categories (name) VALUES
    ('General'),
    ('Technology'),
    ('Sports'),
    ('Music'),
    ('Movies & TV'),
    ('Food'),
    ('Travel'),
    ('Education'),
    ('Health & Fitness'),
    ('Gaming');

ALTER TABLE posts
    ADD COLUMN category VARCHAR(30) NOT NULL DEFAULT 'General'
    REFERENCES post_categories (name);

CREATE INDEX idx_posts_category ON posts (category);

COMMIT;
